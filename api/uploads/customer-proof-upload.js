const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const FIREBASE_WEB_API_KEY = 'AIzaSyCx62LqwvuS6otNEqxSHyla01H8m2UQ9ns';
function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}
function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(name + ' is not configured in Vercel.');
  return value;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'PUT') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const authorization = String(req.headers.authorization || '');
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!token) return send(res, 401, { error: 'Sign in is required to upload a receipt.' });

    const identity = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
      signal: AbortSignal.timeout(12000)
    });
    const identityData = await identity.json().catch(() => ({}));
    const user = identityData.users && identityData.users[0];
    if (!identity.ok || !user || !user.localId) {
      return send(res, 401, { error: 'Your sign-in session is invalid or expired. Please sign in again.' });
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
    if (!allowed.includes(contentType)) return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, GIF or PDF receipt.' });
    const declaredSize = Number(req.headers['content-length'] || 0);
    if (declaredSize > 3 * 1024 * 1024) return send(res, 413, { error: 'Your receipt must be 3 MB or smaller.' });

    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 3 * 1024 * 1024) return send(res, 413, { error: 'Your receipt must be 3 MB or smaller.' });
      chunks.push(chunk);
    }
    if (!total) return send(res, 400, { error: 'The receipt file is empty. Please select it again.' });

    const rawName = String(req.headers['x-file-name'] || 'payment-receipt');
    let fileName = 'payment-receipt';
    try { fileName = decodeURIComponent(rawName); } catch {}
    fileName = fileName.split('/').pop().split(String.fromCharCode(92)).pop()
      .replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'payment-receipt';

    const accountId = required('R2_ACCOUNT_ID');
    const bucket = required('R2_BUCKET_NAME');
    const accessKeyId = required('R2_ACCESS_KEY_ID');
    const secretAccessKey = required('R2_SECRET_ACCESS_KEY');
    const publicBaseUrl = required('R2_PUBLIC_BASE_URL').replace(/\\/+$/, '');
    const key = 'product-images/payment-proofs/' + user.localId + '/' + randomUUID() + '-' + fileName;
    const client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey }
    });
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: Buffer.concat(chunks),
      ContentType: contentType
    }));
    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { ok: true, publicUrl, key });
  } catch (error) {
    console.error('Customer receipt upload failed:', {
      name: error.name, code: error.Code || error.code || '',
      status: error.$metadata && error.$metadata.httpStatusCode || error.statusCode || 0,
      message: error.message, requestId: error.$metadata && error.$metadata.requestId
    });
    return send(res, 500, { error: error.message || 'Could not upload the receipt to Cloudflare R2.' });
  }
};

module.exports.config = { api: { bodyParser: false } };
