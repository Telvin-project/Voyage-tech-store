const { randomUUID } = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const FIREBASE_WEB_API_KEY = 'AIzaSyCx62LqwvuS6otNEqxSHyla01H8m2UQ9ns';

function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return send(res, 401, { error: 'Sign in is required to upload a receipt.' });

    const identity = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(12000)
    });
    const identityData = await identity.json().catch(() => ({}));
    const user = identityData.users && identityData.users[0];
    if (!identity.ok || !user || !user.localId) return send(res, 401, { error: 'Your sign-in session is invalid or expired. Please sign in again.' });

    const body = req.body || {};
    const contentType = String(body.contentType || '').toLowerCase();
    const allowedImage = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(contentType);
    if (!allowedImage && contentType !== 'application/pdf') return send(res, 400, { error: 'Upload a JPG, PNG, WEBP, GIF or PDF receipt.' });
    const encoded = String(body.fileData || '');
    if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return send(res, 400, { error: 'The receipt file data is missing or invalid.' });
    const file = Buffer.from(encoded, 'base64');
    if (!file.length || file.length > 3 * 1024 * 1024) return send(res, 413, { error: 'Please use a receipt file no larger than 3 MB.' });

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
    const originalName = String(body.fileName || 'payment-receipt').split('/').pop().split(String.fromCharCode(92)).pop();
    const ext = contentType === 'application/pdf' ? 'pdf' : contentType.split('/')[1];
    const key = 'product-images/payment-proofs/' + user.localId + '/' + randomUUID() + '.' + ext;
    const client = new S3Client({
      region: 'auto',
      endpoint: 'https://' + accountId + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey }
    });
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: file, ContentType: contentType,
      Metadata: { originalname: originalName.slice(0, 100) }
    }));
    const publicUrl = publicBaseUrl + '/' + key.split('/').map(encodeURIComponent).join('/');
    return send(res, 200, { ok: true, publicUrl, key });
  } catch (error) {
    const code = String(error.Code || error.code || error.name || '');
    const status = Number(error.$metadata && error.$metadata.httpStatusCode || error.statusCode || 0);
    console.error('Customer receipt upload failed:', {
      name: error.name, code, status, message: error.message,
      requestId: error.$metadata && error.$metadata.requestId,
      bucketConfigured: Boolean(process.env.R2_BUCKET_NAME),
      accountConfigured: Boolean(process.env.R2_ACCOUNT_ID)
    });
    if (code === 'AccessDenied' || status === 403 || /access denied/i.test(String(error.message || ''))) {
      return send(res, 403, { error: 'Cloudflare R2 denied the receipt write. The R2 API token must have Object Read & Write permission for this bucket and must allow the product-images/ path. Check that R2_BUCKET_NAME matches the bucket used by product uploads.' });
    }
    return send(res, status >= 400 && status < 600 ? status : 500, { error: error.message || 'Could not upload the receipt to Cloudflare R2.' });
  }
}

handler.config = { api: { bodyParser: { sizeLimit: '5mb' } } };
module.exports = handler;
