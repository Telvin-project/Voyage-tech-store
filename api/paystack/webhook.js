const crypto = require('crypto');

const MAX_BODY_BYTES = 1024 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 300;

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Webhook payload is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeEqualHex(expected, supplied) {
  if (!/^[a-f0-9]{128}$/i.test(String(supplied || ''))) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(supplied, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyWebhookSignature(rawBody, headers) {
  const signingSecret = String(process.env.PAYSTACK_WEBHOOK_SECRET || '').trim();
  const modernHeader = String(headers['paystack-signature'] || '').trim();

  // Current Paystack signing-secret format: HMAC-SHA512(timestamp + "." + rawBody).
  if (modernHeader && signingSecret) {
    let timestamp = '';
    const signatures = [];
    for (const part of modernHeader.split(',')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (key === 't') timestamp = value;
      if (key === 'v1') {
        const colon = value.indexOf(':');
        if (colon >= 0) signatures.push(value.slice(colon + 1));
      }
    }
    const seconds = Number(timestamp);
    if (!Number.isInteger(seconds) || Math.abs(Math.floor(Date.now() / 1000) - seconds) > SIGNATURE_TOLERANCE_SECONDS) return false;
    const expected = crypto.createHmac('sha512', signingSecret).update(String(seconds) + '.' ).update(rawBody).digest('hex');
    return signatures.some(signature => safeEqualHex(expected, signature));
  }

  // Backward-compatible Paystack signature used with the API secret key.
  const legacyHeader = String(headers['x-paystack-signature'] || '').trim();
  const apiSecret = String(process.env.PAYSTACK_SECRET_KEY || '').trim();
  if (!legacyHeader || !apiSecret) return false;
  const expected = crypto.createHmac('sha512', apiSecret).update(rawBody).digest('hex');
  return safeEqualHex(expected, legacyHeader);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ received: false, error: 'Method not allowed.' });
  }

  try {
    if (!process.env.PAYSTACK_SECRET_KEY) return res.status(500).json({ received: false, error: 'Paystack secret key is not configured.' });
    const rawBody = await readRawBody(req);
    if (!verifyWebhookSignature(rawBody, req.headers || {})) {
      return res.status(401).json({ received: false, error: 'Invalid or expired Paystack webhook signature.' });
    }

    let event;
    try { event = JSON.parse(rawBody.toString('utf8')); }
    catch { return res.status(400).json({ received: false, error: 'Invalid JSON webhook payload.' }); }

    if (event.event !== 'charge.success' || !event.data?.reference) {
      return res.status(200).json({ received: true, ignored: true });
    }

    // Reuse the same server-side Paystack verification and idempotent Firestore transaction
    // used by the browser callback. Never trust the webhook payload alone to fulfil an order.
    const verify = require('./verify');
    let statusCode = 500;
    let resultBody = {};
    const fakeRes = {
      setHeader() {},
      status(code) { statusCode = code; return this; },
      json(body) { resultBody = body; return this; }
    };
    await verify({ method: 'POST', body: { reference: String(event.data.reference) }, headers: {} }, fakeRes);

    if (statusCode >= 200 && statusCode < 300 && resultBody.verified === true) {
      return res.status(200).json({ received: true, processed: true, type: resultBody.type, reference: resultBody.reference });
    }
    console.error('Paystack webhook processing deferred:', statusCode, resultBody.error || 'Verification did not complete.');
    return res.status(500).json({ received: false, retry: true, error: resultBody.error || 'Payment processing did not complete.' });
  } catch (error) {
    console.error('Paystack webhook failed:', error);
    return res.status(error.status || 500).json({ received: false, error: error.message || 'Webhook processing failed.' });
  }
};

// Preserve the exact request bytes for cryptographic signature verification.
module.exports.config = { api: { bodyParser: false } };
