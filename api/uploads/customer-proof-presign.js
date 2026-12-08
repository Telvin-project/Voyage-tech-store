const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { requireUser, send } = require('../../lib/firebaseAdmin');

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const { user } = await requireUser(req);
    const body = req.body || {};
    const fileName = String(body.fileName || 'payment-receipt').split(/[\\/]/).pop()
      .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'payment-receipt';
    const contentType = String(body.contentType || '').toLowerCase();
    const size = Number(body.size || 0);
    if (!/^image\\/(jpeg|png|webp|gif)$/.test(contentType) && contentType !== 'application/pdf') {
      return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, GIF or PDF receipt.' });
    }
    if (!Number.isFinite(size) || size <= 0 || size > 10 * 1024 * 1024) {
      return send(res, 400, { error: 'Your receipt must be 10 MB or smaller.' });
    }
    const accountId = required('R2_ACCOUNT_ID');
    const bucket = required('R2_BUCKET_NAME');
    const accessKeyId = required('R2_ACCESS_KEY_ID');
    const secretAccessKey = required('R2_SECRET_ACCESS_KEY');
    const publicBaseUrl = required('R2_PUBLIC_BASE_URL').replace(/\\/+$/, '');
    const ext = contentType === 'application/pdf' ? 'pdf' : (contentType.split('/')[1] || 'jpg');
    const key = 'customer-payment-proofs/' + user.uid + '/' + randomUUID() + '.' + ext;
    const client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey }
    });
    const uploadUrl = await getSignedUrl(client, new PutObjectCommand({
      Bucket: bucket, Key: key, ContentType: contentType
    }), { expiresIn: 300 });
    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { uploadUrl, publicUrl, contentType, key });
  } catch (error) {
    console.error('Customer receipt upload signing failed:', error);
    return send(res, error.status || 500, { error: error.message || 'Could not prepare receipt upload.' });
  }
};
