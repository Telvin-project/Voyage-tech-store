const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { requireAdminIdToken, send } = require('../../lib/firebaseClientRest');

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured.');
  return value;
}
function makeClient() {
  let endpoint = String(process.env.R2_ENDPOINT || ('https://' + required('R2_ACCOUNT_ID') + '.r2.cloudflarestorage.com')).trim();
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  return new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId: required('R2_ACCESS_KEY_ID'),
      secretAccessKey: required('R2_SECRET_ACCESS_KEY')
    }
  });
}
function cleanFileName(value) {
  return String(value || 'product-image').split(/[\\/]/).pop()
    .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'product-image';
}
function publicUrl(key) {
  let base = String(process.env.R2_PUBLIC_URL || process.env.R2_PUBLIC_BASE_URL || '').trim();
  if (!base) throw new Error('R2_PUBLIC_URL (or R2_PUBLIC_BASE_URL) is not configured.');
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base + '/' + key.split('/').map(encodeURIComponent).join('/');
}

module.exports = async function handler(req, res) {
  try {
    const { user } = await requireAdminIdToken(req);
    const bucket = required('R2_BUCKET_NAME');
    const client = makeClient();

    // Preferred path: server-side streaming upload. This reuses the existing,
    // already-established API route and avoids browser-to-R2 CORS failures.
    if (req.method === 'PUT') {
      const productId = String(req.headers['x-product-id'] || '')
        .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
      if (!productId) return send(res, 400, { error: 'A valid product ID is required.' });
      const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(contentType)) {
        return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, AVIF or GIF image.' });
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 4 * 1024 * 1024) return send(res, 413, { error: 'Each product image must be 4 MB or smaller.' });
        chunks.push(chunk);
      }
      if (!total) return send(res, 400, { error: 'The selected image is empty.' });
      const fileName = cleanFileName(req.headers['x-file-name']);
      const key = 'product-images/' + productId + '/' + randomUUID() + '-' + fileName;
      await client.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: Buffer.concat(chunks),
        ContentType: contentType,
        Metadata: { uploadedby: user.localId || user.email || 'admin', productid: productId }
      }));
      return send(res, 200, { ok: true, publicUrl: publicUrl(key), key });
    }

    // Keep the previous presign contract for any existing callers.
    if (req.method === 'POST') {
      let body = req.body || {}; if (!Object.keys(body).length) { const chunks=[]; for await (const chunk of req) chunks.push(chunk); try { body=JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body={}; } }
      const fileName = cleanFileName(body.fileName);
      const contentType = String(body.contentType || '').toLowerCase();
      const size = Number(body.size || 0);
      const productId = String(body.productId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
      if (!productId) return send(res, 400, { error: 'A valid product ID is required.' });
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(contentType)) return send(res, 400, { error: 'Only JPG, PNG, WEBP, GIF, or AVIF images are allowed.' });
      if (!Number.isFinite(size) || size <= 0 || size > 8 * 1024 * 1024) return send(res, 400, { error: 'Each image must be 8 MB or smaller.' });
      const key = 'product-images/' + productId + '/' + randomUUID() + '-' + fileName;
      const uploadUrl = await getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn: 300 });
      return send(res, 200, { uploadUrl, publicUrl: publicUrl(key), key });
    }
    return send(res, 405, { error: 'Method not allowed.' });
  } catch (error) {
    const status = Number(error.status || (error.$metadata && error.$metadata.httpStatusCode)) || 500;
    const code = error.Code || error.code || error.name || 'UPLOAD_ERROR';
    console.error('Voyage Tech R2 upload failed:', { code, status, message: error.message, requestId: error.$metadata && error.$metadata.requestId });
    return send(res, status, { error: error.message || 'Cloudflare R2 upload failed.', code });
  }
};

module.exports.config = { api: { bodyParser: false } };
