const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { requireUser, requireAdmin, getAdminServices, send } = require('../../lib/firebaseAdmin');

function env(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}
function isCloudinaryUrl(value) {
  try { const u = new URL(value); return u.hostname === 'res.cloudinary.com'; }
  catch { return false; }
}
function makeClient() {
  const accountId = env('R2_ACCOUNT_ID');
  return new S3Client({
    region: 'auto',
    endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
    credentials: { accessKeyId: env('R2_ACCESS_KEY_ID'), secretAccessKey: env('R2_SECRET_ACCESS_KEY') }
  });
}
function publicUrl(key) {
  return env('R2_PUBLIC_BASE_URL').replace(/\\/+$/, '') + '/' + key.split('/').map(encodeURIComponent).join('/');
}
async function transferImage(client, bucket, productId, sourceUrl) {
  const response = await fetch(sourceUrl, { redirect: 'follow', signal: AbortSignal.timeout(25000) });
  if (!response.ok) throw new Error('Cloudinary returned HTTP ' + response.status);
  const type = String(response.headers.get('content-type') || '').split(';')[0].toLowerCase();
  if (!type.startsWith('image/')) throw new Error('Source URL did not return an image (content-type: ' + type + ')');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > 12 * 1024 * 1024) throw new Error('Image exceeds the 12 MB migration safety limit.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error('Image is empty or exceeds the 12 MB migration safety limit.');
  const ext = type === 'image/jpeg' ? 'jpg' : type.split('/')[1].replace(/[^a-z0-9]/g, '') || 'img';
  const key = 'product-images/' + productId + '/' + require('crypto').randomUUID() + '.' + ext;
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: type, CacheControl: 'public, max-age=31536000, immutable' }));
  return publicUrl(key);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const { user } = await requireUser(req);
    requireAdmin(user);
    const body = req.body || {};
    const limit = Math.max(1, Math.min(1, Math.floor(Number(body.limit) || 1)));
    const cursor = String(body.cursor || '');
    const { db } = getAdminServices();
    const bucket = env('R2_BUCKET_NAME');
    const client = makeClient();
    let query = db.collection('products').orderBy('__name__').limit(limit);
    if (cursor) { const cursorDoc = await db.collection('products').doc(cursor).get(); if (cursorDoc.exists) query = query.startAfter(cursorDoc); }
    const snapshot = await query.get();
    const results = [];
    let migrated = 0, skipped = 0, failed = 0;

    for (const document of snapshot.docs) {
      const product = document.data();
      const originalImages = Array.isArray(product.images) ? product.images : [];
      const candidates = [...new Set([product.img, ...originalImages].filter(isCloudinaryUrl))];
      const replacements = new Map();
      for (const sourceUrl of candidates) {
        try {
          const targetUrl = await transferImage(client, bucket, document.id, sourceUrl);
          replacements.set(sourceUrl, targetUrl);
          migrated++;
        } catch (error) {
          failed++;
          results.push({ productId: document.id, sourceUrl, status: 'failed', reason: error.message });
        }
      }
      if (replacements.size) {
        const patch = {};
        if (typeof product.img === 'string' && replacements.has(product.img)) patch.img = replacements.get(product.img);
        if (Array.isArray(product.images)) patch.images = product.images.map(url => replacements.get(url) || url);
        await document.ref.update(patch);
      }
      const productMigrated = replacements.size;
      const productSkipped = [product.img, ...originalImages].filter(url => typeof url === 'string' && url && !isCloudinaryUrl(url)).length;
      skipped += productSkipped;
      results.push({ productId: document.id, name: String(product.name || ''), status: failed && !productMigrated ? 'needs-attention' : 'processed', migrated: productMigrated, skipped: productSkipped });
    }
    const last = snapshot.docs[snapshot.docs.length - 1];
    return send(res, 200, {
      ok: true, processedProducts: snapshot.size, migratedImages: migrated, skippedImages: skipped, failedImages: failed,
      nextCursor: snapshot.size === limit ? last.id : null,
      done: snapshot.size < limit,
      results
    });
  } catch (error) {
    console.error('Cloudinary to R2 migration failed:', error);
    return send(res, error.status || 500, { error: error.message || 'Migration batch failed.' });
  }
};
