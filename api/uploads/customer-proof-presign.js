const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const apiKey = String(req.body && req.body.firebaseApiKey || '').trim();
    if (!token || !apiKey) return send(res, 401, { error: 'Sign in is required to upload a receipt.' });

    // Verify the Firebase ID token with Firebase Authentication itself.
    // This uses the existing public Firebase web API key, not a service-account credential.
    const identity = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(apiKey), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token })
    });
    const identityData = await identity.json().catch(() => ({}));
    const user = identityData.users && identityData.users[0];
    if (!identity.ok || !user || !user.localId) {
      return send(res, 401, { error: 'Your sign-in session is invalid or expired. Please sign in again.' });
    }

    const body = req.body || {};
    const rawName = String(body.fileName || 'payment-receipt');
    const fileName = rawName.split('/').pop().split(String.fromCharCode(92)).pop()
      .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'payment-receipt';
    const contentType = String(body.contentType || '').toLowerCase();
    const size = Number(body.size || 0);
    const allowedImage = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(contentType);
    if (!allowedImage && contentType !== 'application/pdf') {
      return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, GIF or PDF receipt.' });
    }
    if (!Number.isFinite(size) || size <= 0 || size > 10 * 1024 * 1024) {
      return send(res, 400, { error: 'Your receipt must be 10 MB or smaller.' });
    }

    const required = name => {
      const value = String(process.env[name] || '').trim();
      if (!value) throw new Error(name + ' is not configured in Vercel.');
      return value;
    };
    const accountId = required('R2_ACCOUNT_ID');
    const bucket = required('R2_BUCKET_NAME');
    const accessKeyId = required('R2_ACCESS_KEY_ID');
    const secretAccessKey = required('R2_SECRET_ACCESS_KEY');
    const publicBaseUrl = required('R2_PUBLIC_BASE_URL').replace(/\/+$/, '');
    const ext = contentType === 'application/pdf' ? 'pdf' : contentType.split('/')[1];
    const key = 'customer-payment-proofs/' + user.localId + '/' + randomUUID() + '.' + ext;
    const client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey }
    });
    const uploadUrl = await getSignedUrl(client, new PutObjectCommand({
      Bucket: bucket, Key: key, ContentType: contentType
    }), { expiresIn: 300 });
    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { uploadUrl, publicUrl, contentType, key, fileName });
  } catch (error) {
    console.error('Customer receipt upload signing failed:', error);
    return send(res, 500, { error: error.message || 'Could not prepare receipt upload.' });
  }
};
