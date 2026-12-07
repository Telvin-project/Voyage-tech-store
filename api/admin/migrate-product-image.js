const crypto = require('crypto');
const { S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { requireAdminIdToken, send } = require('../../lib/firebaseClientRest');

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

function safeSourceUrl(raw) {
  const url = new URL(String(raw || ''));
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new Error('Image source must be a public HTTPS URL.');
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host === '169.254.169.254' ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
    throw new Error('Private or local image hosts are not allowed.');
  }
  if (host.endsWith('.r2.dev') || host.endsWith('.r2.cloudflarestorage.com')) {
    throw new Error('This image is already hosted in R2.');
  }
  return url;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    await requireAdminIdToken(req);
    const body = req.body || {};
    const productId = String(body.productId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
    if (!productId) return send(res, 400, { error: 'A valid product ID is required.' });
    const source = safeSourceUrl(body.sourceUrl);
    const accountId = required('R2_ACCOUNT_ID');
    const bucket = required('R2_BUCKET_NAME');
    const publicBase = required('R2_PUBLIC_BASE_URL').replace(/\/+$/, '');
    const client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: {
        accessKeyId: required('R2_ACCESS_KEY_ID'),
        secretAccessKey: required('R2_SECRET_ACCESS_KEY')
      }
    });

    // Stable key: retries for the same product/source reuse the same object.
    const digest = crypto.createHash('sha256').update(productId + '\n' + source.href).digest('hex');
    let response = await fetch(source.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
      headers: { 'User-Agent': 'VoyageTech-R2-Image-Migration/1.0' }
    });
    if (!response.ok) { const cldError = String(response.headers.get('x-cld-error') || '').slice(0, 500); const finalHost = (() => { try { return new URL(response.url || source.href).hostname; } catch { return source.hostname; } })(); throw new Error('Source image returned HTTP ' + response.status + ' from ' + finalHost + (cldError ? ' — Cloudinary detail: ' + cldError : ' — no X-Cld-Error header was provided.') + ' The original source has not been copied.'); }
    const contentType = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!/^image\/(jpeg|png|webp|gif|avif|bmp|tiff)$/.test(contentType)) {
      try { await response.body?.cancel(); } catch {}
      throw new Error('Source did not return a supported image (content-type: ' + (contentType || 'missing') + ').');
    }
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > 15 * 1024 * 1024) {
      try { await response.body?.cancel(); } catch {}
      throw new Error('Image exceeds the 15 MB migration limit.');
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error('Image is empty or exceeds the 15 MB migration limit.');

    const ext = contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1].replace(/[^a-z0-9]/g, '');
    const key = 'product-images/' + productId + '/' + digest + '.' + (ext || 'img');
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: bytes,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable'
    }));
    const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (Number(head.ContentLength || 0) !== bytes.length) throw new Error('R2 object verification failed.');

    const publicUrl = publicBase + '/' + key.split('/').map(encodeURIComponent).join('/');
    const publicResponse = await fetch(publicUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(12000) });
    const publicType = String(publicResponse.headers.get('content-type') || '').split(';')[0].toLowerCase();
    const publiclyReadable = publicResponse.ok && publicType.startsWith('image/');
    try { await publicResponse.body?.cancel(); } catch {}
    if (!publiclyReadable) throw new Error('Image uploaded to R2 but the public URL is not readable. Enable public access or use a public custom domain.');

    return send(res, 200, { ok: true, productId, publicUrl, bytes: bytes.length, contentType });
  } catch (error) {
    console.error('Product image migration upload failed:', error);
    return send(res, error.status || 500, { error: error.message || 'Could not migrate this product image.' });
  }
};
