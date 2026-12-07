const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { requireUser, requireAdmin, send } = require('../../lib/firebaseAdmin');

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const { user } = await requireUser(req);
    requireAdmin(user);

    const body = req.body || {};
    const fileName = String(body.fileName || 'product-image').split(/[\\/]/).pop()
      .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'product-image';
    const contentType = String(body.contentType || '').toLowerCase();
    const size = Number(body.size || 0);
    const productId = String(body.productId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
    if (!productId) return send(res, 400, { error: 'A valid product ID is required.' });
    if (!/^image\\/(jpeg|png|webp|gif|avif)$/.test(contentType)) {
      return send(res, 400, { error: 'Only JPG, PNG, WEBP, GIF, or AVIF images are allowed.' });
    }
    if (!Number.isFinite(size) || size <= 0 || size > 8 * 1024 * 1024) {
      return send(res, 400, { error: 'Each image must be 8 MB or smaller.' });
    }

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
    const uploadUrl = await getSignedUrl(client, new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType
    }), { expiresIn: 300 });

    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { uploadUrl, publicUrl, key });
  } catch (error) {
    console.error('R2 product upload signing failed:', error);
    return send(res, error.status || 500, { error: error.message || 'Could not prepare the R2 upload.' });
  }
};
