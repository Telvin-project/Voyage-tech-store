const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { requireAdminIdToken, send } = require('../../lib/firebaseClientRest');

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const { user } = await requireAdminIdToken(req);
    const productId = String(req.headers['x-product-id'] || '')
      .replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
    if (!productId) return send(res, 400, { error: 'A valid product ID is required.' });

    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'].includes(contentType)) {
      return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, AVIF or GIF image.' });
    }

    const declaredSize = Number(req.headers['content-length'] || 0);
    if (declaredSize > 4 * 1024 * 1024) return send(res, 413, { error: 'Each product image must be 4 MB or smaller.' });

    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 4 * 1024 * 1024) return send(res, 413, { error: 'Each product image must be 4 MB or smaller.' });
      chunks.push(chunk);
    }
    if (!total) return send(res, 400, { error: 'The selected image is empty. Please select it again.' });

    const rawName = String(req.headers['x-file-name'] || 'product-image');
    let fileName = 'product-image';
    try { fileName = decodeURIComponent(rawName); } catch {}
    fileName = fileName.split('/').pop().split(String.fromCharCode(92)).pop()
      .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'product-image';

    const accountId = required('R2_ACCOUNT_ID');
    const bucket = required('R2_BUCKET_NAME');
    const accessKeyId = required('R2_ACCESS_KEY_ID');
    const secretAccessKey = required('R2_SECRET_ACCESS_KEY');
    const publicBaseUrl = required('R2_PUBLIC_BASE_URL').replace(/\\/+$/, '');
    const key = 'product-images/' + productId + '/' + randomUUID() + '-' + fileName;
    const client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey }
    });
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: Buffer.concat(chunks),
      ContentType: contentType,
      Metadata: { uploadedby: user.localId, productid: productId }
    }));
    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { ok: true, publicUrl, key });
  } catch (error) {
    console.error('Voyage Tech product image R2 upload failed:', {
      name: error.name, code: error.Code || error.code || '',
      status: error.$metadata && error.$metadata.httpStatusCode || error.statusCode || 0,
      message: error.message, requestId: error.$metadata && error.$metadata.requestId
    });
    return send(res, error.status || 500, { error: error.message || 'Cloudflare R2 product image upload failed.' });
  }
};

module.exports.config = { api: { bodyParser: false } };
