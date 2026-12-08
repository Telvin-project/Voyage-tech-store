const crypto = require('crypto');

const MAX_BODY_BYTES = 1024 * 1024;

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

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ received: false, error: 'Method not allowed.' });
  }

  try {
    const secretKey = String(process.env.PAYSTACK_SECRET_KEY || '').trim();
    if (!secretKey) return res.status(500).json({ received: false, error: 'Paystack secret key is not configured.' });

    const rawBody = await readRawBody(req);
    const signature = String(req.headers['x-paystack-signature'] || '').trim();
    const expected = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');
    const suppliedBuffer = Buffer.from(signature, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
      return res.status(401).json({ received: false, error: 'Invalid Paystack webhook signature.' });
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

// Disable automatic body parsing so the signature is checked against the exact raw request bytes.
module.exports.config = { api: { bodyParser: false } };
