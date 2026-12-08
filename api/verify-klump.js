module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, verified: false, error: 'Use POST to verify a transaction.' });
  }
  const secretKey = process.env.KLUMP_SECRET_KEY;
  if (!secretKey) return res.status(500).json({ success: false, verified: false, error: 'Klump secret key is not configured in Vercel.' });

  const reference = String(req.body?.reference || '').trim();
  const expectedAmount = Number(req.body?.expectedAmount);
  const merchantReference = String(req.body?.merchantReference || '').trim();
  if (!reference || reference.length > 200 || !/^[a-zA-Z0-9_-]+$/.test(reference)) {
    return res.status(400).json({ success: false, verified: false, error: 'A valid Klump transaction ID is required.' });
  }
  if (!Number.isFinite(expectedAmount) || expectedAmount <= 0 || !merchantReference) {
    return res.status(400).json({ success: false, verified: false, error: 'Expected order amount and merchant reference are required.' });
  }

  try {
    const response = await fetch('https://api.useklump.com/v1/transactions/' + encodeURIComponent(reference) + '/verify', {
      method: 'GET',
      headers: { 'Content-Type': 'application/json', 'klump-secret-key': secretKey }
    });
    const result = await response.json().catch(() => ({}));
    const transaction = result.data || result.transaction || result;
    const status = String(transaction.status || transaction.transaction_status || '').toLowerCase();
    const amount = Number(transaction.amount ?? transaction.total_amount);
    const currency = String(transaction.currency || '').toUpperCase();
    const returnedMerchantRef = String(transaction.merchant_reference || transaction.reference || transaction.meta_data?.order_reference || '').trim();
    const statusVerified = ['success', 'successful', 'paid', 'completed'].includes(status);
    const amountVerified = Number.isFinite(amount) && Math.abs(amount - expectedAmount) < 1;
    const currencyVerified = currency === 'NGN';
    const referenceVerified = returnedMerchantRef === merchantReference;
    const liveVerified = transaction.is_live === true;
    const verified = response.ok && result.status === true && statusVerified && amountVerified && currencyVerified && referenceVerified && liveVerified;

    return res.status(response.ok ? 200 : response.status).json({
      success: response.ok,
      verified,
      error: verified ? undefined : 'Klump has not confirmed a matching successful LIVE NGN transaction for this order. No order was marked paid.',
      verification: result
    });
  } catch (error) {
    console.error('Klump verification failed:', error.message);
    return res.status(502).json({ success: false, verified: false, error: 'Could not reach Klump. Please try again.' });
  }
};
