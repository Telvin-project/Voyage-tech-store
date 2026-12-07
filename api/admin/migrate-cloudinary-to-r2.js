const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const {
  requireAdminIdToken, firestoreRequest, firestoreString, send
} = require('../../lib/firebaseClientRest');

function env(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

function isAlreadyR2Url(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      (url.hostname.endsWith('.r2.dev') ||
       url.hostname.endsWith('.r2.cloudflarestorage.com'));
  } catch {
    return false;
  }
}

// Product images may be hosted on Firebase Storage, Cloudinary, supplier CDNs,
// or another public HTTPS image host. Do not restrict migration to Cloudinary.
function isMigratableImageUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') ||
        host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (isAlreadyR2Url(value)) return false;
    return true;
  } catch {
    return false;
  }
}

function makeClient() {
  const accountId = env('R2_ACCOUNT_ID');
  return new S3Client({
    region: 'auto',
    endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
    credentials: {
      accessKeyId: env('R2_ACCESS_KEY_ID'),
      secretAccessKey: env('R2_SECRET_ACCESS_KEY')
    }
  });
}

function publicUrl(key) {
  return env('R2_PUBLIC_BASE_URL').replace(/\/+$/, '') + '/' +
    key.split('/').map(encodeURIComponent).join('/');
}

async function transferImage(client, bucket, productId, sourceUrl) {
  const response = await fetch(sourceUrl, {
    redirect: 'follow',
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error('Cloudinary returned HTTP ' + response.status + '.');
  const type = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (!type.startsWith('image/')) {
    throw new Error('Source URL did not return an image (content-type: ' + type + ').');
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > 12 * 1024 * 1024) throw new Error('Image exceeds the 12 MB migration safety limit.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 12 * 1024 * 1024) {
    throw new Error('Image is empty or exceeds the 12 MB migration safety limit.');
  }

  const extension = type === 'image/jpeg'
    ? 'jpg'
    : (type.split('/')[1].replace(/[^a-z0-9]/g, '') || 'img');
  const key = 'product-images/' + productId + '/' + randomUUID() + '.' + extension;
  await client.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: bytes,
    ContentType: type,
    CacheControl: 'public, max-age=31536000, immutable'
  }));

  // Confirm the exact object exists before its URL is written to this product.
  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  if (Number(head.ContentLength || 0) !== bytes.length) {
    throw new Error('R2 upload verification failed: object size does not match.');
  }
  const url = publicUrl(key);
  const publicCheck = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(12000) });
  const publicType = String(publicCheck.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (!publicCheck.ok || !publicType.startsWith('image/')) {
    try { await publicCheck.body?.cancel(); } catch {}
    throw new Error('R2 object uploaded, but its public URL is not readable (HTTP ' + publicCheck.status + '). Enable public access for the bucket or attach a public custom domain before migration.');
  }
  try { await publicCheck.body?.cancel(); } catch {}
  return url;
}

function productIdFromDocumentName(name) {
  return String(name || '').split('/').pop();
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const { token } = await requireAdminIdToken(req);
    const body = req.body || {};
    const pageToken = String(body.cursor || '');
    const bucket = env('R2_BUCKET_NAME');
    const client = makeClient();

    const params = new URLSearchParams({ pageSize: '1', orderBy: 'name' });
    if (pageToken) params.set('pageToken', pageToken);
    const listing = await firestoreRequest('products?' + params.toString(), token);
    const documents = Array.isArray(listing.documents) ? listing.documents : [];
    if (!documents.length) {
      return send(res, 200, {
        ok: true, processedProducts: 0, migratedImages: 0,
        skippedImages: 0, failedImages: 0, nextCursor: null, done: true, results: []
      });
    }

    const document = documents[0];
    const productId = productIdFromDocumentName(document.name);
    const fields = document.fields || {};
    const productName = firestoreString(fields.name);
    const originalImg = firestoreString(fields.img);
    const originalImageValues = Array.isArray(fields.images?.arrayValue?.values)
      ? fields.images.arrayValue.values
      : [];
    const originalImages = originalImageValues.map(firestoreString);
    const sourceUrls = [...new Set([originalImg, ...originalImages].filter(isMigratableImageUrl))];
    const replacements = new Map();
    const failures = [];

    for (const sourceUrl of sourceUrls) {
      try {
        const targetUrl = await transferImage(client, bucket, productId, sourceUrl);
        replacements.set(sourceUrl, targetUrl);
      } catch (error) {
        failures.push({ sourceUrl, reason: error.message || 'Image transfer failed.' });
      }
    }

    // Keep the image fields in their original positions and update only this product document.
    const patchFields = {};
    const finalImageValues = originalImageValues.map(value => {
      const source = firestoreString(value);
      return source && replacements.has(source)
        ? { stringValue: replacements.get(source) }
        : value;
    });
    if (originalImg && replacements.has(originalImg)) {
      patchFields.img = { stringValue: replacements.get(originalImg) };
    } else if (!originalImg && finalImageValues.length) {
      // The storefront's product cards use img; backfill it from the first gallery image.
      const firstGalleryImage = firestoreString(finalImageValues.find(value => firestoreString(value)));
      if (firstGalleryImage) patchFields.img = { stringValue: firstGalleryImage };
    }
    if (originalImageValues.length && replacements.size) {
      patchFields.images = { arrayValue: { values: finalImageValues } };
    }

    if (Object.keys(patchFields).length) {
      const patchParams = new URLSearchParams();
      Object.keys(patchFields).forEach(field => patchParams.append('updateMask.fieldPaths', field));
      await firestoreRequest(
        'products/' + encodeURIComponent(productId) + '?' + patchParams.toString(),
        token,
        { method: 'PATCH', body: JSON.stringify({ fields: patchFields }) }
      );
    }

    const skipped = [originalImg, ...originalImages]
      .filter(value => typeof value === 'string' && value && isAlreadyR2Url(value)).length;
    const nextCursor = listing.nextPageToken || null;
    return send(res, 200, {
      ok: true,
      processedProducts: 1,
      migratedImages: replacements.size,
      skippedImages: skipped,
      failedImages: failures.length,
      nextCursor,
      done: !nextCursor,
      results: [{
        productId,
        name: productName,
        status: failures.length ? 'needs-attention' : 'processed',
        migrated: replacements.size,
        skipped,
        failures
      }]
    });
  } catch (error) {
    console.error('Cloudinary to R2 migration failed:', error);
    return send(res, error.status || 500, { error: error.message || 'Migration batch failed.' });
  }
};
