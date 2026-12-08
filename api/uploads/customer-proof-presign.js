const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const FIREBASE_WEB_API_KEY = 'AIzaSyCx62LqwvuS6otNEqxSHyla01H8m2UQ9ns';
function send(res, status, body) { res.setHeader('Cache-Control', 'no-store'); return res.status(status).json(body); }
function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return send(res, 401, { error: 'Sign in is required to upload a receipt.' });
    const identity = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(12000)
    });
    const identityData = await identity.json().catch(() => ({}));
    const user = identityData.users && identityData.users[0];
    if (!identity.ok || !user || !user.localId) return send(res, 401, { error: 'Your sign-in session is invalid or expired. Please sign in again.' });

    const body = req.body || {};
    const fileName = String(body.fileName || 'payment-receipt').split('/').pop().split(String.fromCharCode(92)).pop()
      .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'payment-receipt';
    const contentType = String(body.contentType || '').toLowerCase();
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
    const size = Number(body.size || 0);
    if (!allowed.includes(contentType)) return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, GIF or PDF receipt.' });
    if (!Number.isFinite(size) || size <= 0 || size > 3 * 1024 * 1024) return send(res, 400, { error: 'Your receipt must be 3 MB or smaller.' });

    const accountId = required('R2_ACCOUNT_ID');
    const bucket = required('R2_BUCKET_NAME');
    const accessKeyId = required('R2_ACCESS_KEY_ID');
    const secretAccessKey = required('R2_SECRET_ACCESS_KEY');
    const publicBaseUrl = required('R2_PUBLIC_BASE_URL').replace(/\/+$/, '');
    const ext = contentType === 'application/pdf' ? 'pdf' : contentType.split('/')[1];
    const key = 'product-images/payment-proofs/' + user.localId + '/' + randomUUID() + '-' + fileName;
    const client = new S3Client({ region: 'auto', endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey } });
    const uploadUrl = await getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn: 300 });
    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { uploadUrl, publicUrl, key, contentType });
  } catch (error) {
    const code = String(error.Code || error.code || error.name || '');
    const status = Number(error.$metadata && error.$metadata.httpStatusCode || error.statusCode || 0);
    console.error('Customer receipt signing failed:', { name: error.name, code, status, message: error.message,
      requestId: error.$metadata && error.$metadata.requestId });
    return send(res, error.status || 500, { error: error.message || 'Could not prepare the Cloudflare R2 receipt upload.' });
  }
};
