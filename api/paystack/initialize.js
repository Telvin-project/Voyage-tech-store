const { randomUUID } = require('crypto');
const { requireUser, send } = require('../../lib/firebaseAdmin');

const DELIVERY_FEES = {
  Lagos: 5000, Ibadan: 7000, Abuja: 12000,
  Southeast: 17000, North: 18000, Southwest: 10000
};
const clean = value => String(value || '').trim();
const makeRef = prefix => prefix + '-' + randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase();

async function getVerifiedItems(db, input) {
  if (!Array.isArray(input) || !input.length || input.length > 30) {
    throw Object.assign(new Error('Your cart is empty or contains too many items.'), { status: 400 });
  }
  const items = input.map(item => ({
    id: clean(item.id), variantId: clean(item.variantId) || null,
    specification: clean(item.specification), name: clean(item.name),
    quantity: Math.floor(Number(item.quantity)), unitPrice: Number(item.unitPrice)
  }));
  if (items.some(item => !item.id || !Number.isInteger(item.quantity) || item.quantity < 1 || !Number.isFinite(item.unitPrice) || item.unitPrice <= 0)) {
    throw Object.assign(new Error('One or more cart items are invalid. Refresh your cart and try again.'), { status: 400 });
  }
  const refs = [...new Map(items.map(item => [item.id, db.collection('products').doc(item.id)])).values()];
  const snapshots = await Promise.all(refs.map(ref => ref.get()));
  const products = new Map(snapshots.map(snap => [snap.id, snap]));
  let subtotal = 0;
  for (const item of items) {
    const snap = products.get(item.id);
    if (!snap || !snap.exists) throw Object.assign(new Error('A product in your cart is no longer available.'), { status: 409 });
    const product = snap.data();
    const variant = item.variantId && Array.isArray(product.variants) ? product.variants.find(v => String(v.id) === item.variantId) : null;
    if (item.variantId && !variant) throw Object.assign(new Error('A selected product option is no longer available.'), { status: 409 });
    const base = Number(variant?.base ?? product.base ?? 0);
    const sale = variant?.salePrice ?? product.salePrice;
    const actual = sale != null && Number(sale) > 0 && Number(sale) < base ? Number(sale) : base;
    if (!Number.isFinite(actual) || actual <= 0 || Math.abs(actual - item.unitPrice) > 1) {
      throw Object.assign(new Error('The price of ' + (product.name || item.name) + ' has changed. Refresh your cart.'), { status: 409 });
    }
    if (product.stockQuantity !== undefined && product.stockQuantity !== null && Number(product.stockQuantity) < item.quantity) {
      throw Object.assign(new Error((product.name || item.name) + ' does not have enough stock.'), { status: 409 });
    }
    item.name = clean(product.name || item.name);
    subtotal += actual * item.quantity;
  }
  return { items, subtotal };
}

async function getDiscount(db, couponCode, subtotal) {
  if (!couponCode) return { discount: 0, couponCode: '' };
  const snap = await db.collection('coupons').doc(couponCode).get();
  if (!snap.exists) throw Object.assign(new Error('The coupon code is no longer available.'), { status: 400 });
  const coupon = snap.data();
  const expiry = coupon.expiresAt?.toDate ? coupon.expiresAt.toDate().getTime() : coupon.expiresAt ? new Date(coupon.expiresAt).getTime() : 0;
  if (coupon.active !== true || (expiry && expiry < Date.now()) ||
      (Number(coupon.maxUses || 0) > 0 && Number(coupon.usedCount || 0) >= Number(coupon.maxUses)) ||
      subtotal < Number(coupon.minOrder || 0)) {
    throw Object.assign(new Error('The coupon is inactive, expired, below its minimum order, or has reached its usage limit.'), { status: 400 });
  }
  const value = Number(coupon.value ?? coupon.amount ?? 0);
  const discount = coupon.type === 'fixed'
    ? Math.min(subtotal, Math.max(0, value))
    : Math.min(subtotal, Math.round(subtotal * Math.max(0, Math.min(100, value)) / 100));
  return { discount, couponCode };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const secretKey = clean(process.env.PAYSTACK_SECRET_KEY);
    if (!secretKey) return send(res, 500, { error: 'PAYSTACK_SECRET_KEY is not configured in Vercel.' });
    const { user, db, FieldValue } = await requireUser(req);
    const body = req.body || {};
    const type = clean(body.type);
    if (!['order', 'save_deposit', 'save_installment'].includes(type)) {
      return send(res, 400, { error: 'Invalid Paystack payment type.' });
    }

    let amount = 0, intent = { uid: user.uid, email: clean(body.email || user.email), type, status: 'initializing', currency: 'NGN', createdAt: FieldValue.serverTimestamp() };
    if (!intent.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(intent.email)) {
      return send(res, 400, { error: 'Enter a valid email address for your Paystack payment.' });
    }

    if (type === 'save_installment') {
      const planId = clean(body.planId);
      if (!planId) return send(res, 400, { error: 'Save to Buy plan reference is required.' });
      const planSnap = await db.collection('savePlans').doc(planId).get();
      if (!planSnap.exists || planSnap.data().uid !== user.uid) return send(res, 404, { error: 'Save to Buy plan not found.' });
      const plan = planSnap.data();
      const balance = Math.max(0, Number(plan.balance ?? (Number(plan.total || 0) - Number(plan.paid || 0))));
      if (balance <= 0 || String(plan.status || '').toLowerCase() === 'cancelled') {
        return send(res, 409, { error: 'This Save to Buy plan has no outstanding balance.' });
      }
      amount = Math.min(balance, Math.max(1, Number(plan.installmentAmount || Math.ceil(balance / Math.max(1, Number(plan.remainingInstallments || 1))))));
      intent.planId = planId;
      intent.planReference = clean(plan.reference || planId);
      intent.amountNaira = amount;
      intent.customerName = clean(plan.customerName || user.name || '');
    } else {
      const verified = await getVerifiedItems(db, body.items);
      const { discount, couponCode } = await getDiscount(db, clean(body.couponCode).toUpperCase(), verified.subtotal);
      const fulfillment = body.fulfillment === 'delivery' ? 'Delivery' : 'Shop pickup';
      const region = clean(body.delivery?.region);
      const deliveryFee = fulfillment === 'Delivery' ? DELIVERY_FEES[region] : 0;
      if (fulfillment === 'Delivery' && !deliveryFee) return send(res, 400, { error: 'Select a valid delivery region.' });
      amount = verified.subtotal - discount + deliveryFee;
      if (!Number.isFinite(amount) || amount <= 0) return send(res, 400, { error: 'The payment amount is invalid.' });
      const reference = makeRef(type === 'order' ? 'VT' : 'SB');
      intent.reference = reference;
      intent.items = verified.items;
      intent.subtotal = verified.subtotal;
      intent.discount = discount;
      intent.couponCode = couponCode;
      intent.deliveryFee = deliveryFee;
      intent.total = amount;
      intent.fulfillment = fulfillment;
      intent.delivery = body.delivery && typeof body.delivery === 'object' ? body.delivery : {};
      intent.customerName = clean(body.customerName);
      intent.customerPhone = clean(body.customerPhone);
      intent.customerEmail = intent.email;
      intent.productNames = verified.items.map(item => item.name + ' × ' + item.quantity).join(', ');
      if (type === 'save_deposit') {
        const duration = Number(body.duration || 3);
        const frequency = body.frequency === 'monthly' ? 'monthly' : 'weekly';
        if (![1,2,3,4,6,9,12].includes(duration)) return send(res, 400, { error: 'Choose a valid Save to Buy duration.' });
        amount = Math.ceil(intent.total * 0.3);
        intent.amountNaira = amount;
        intent.planReference = reference;
        intent.duration = duration;
        intent.frequency = frequency;
        const periods = frequency === 'weekly' ? Math.max(1, Math.round(duration * 4.345)) : duration;
        intent.remainingInstallments = Math.max(1, periods - 1);
        intent.installmentAmount = Math.ceil((intent.total - amount) / intent.remainingInstallments);
      } else {
        intent.amountNaira = amount;
        intent.affiliateCode = clean(body.affiliateCode).toUpperCase();
        if (intent.affiliateCode) {
          const affiliate = await db.collection('affiliateCodes').doc(intent.affiliateCode).get();
          intent.affiliateUid = affiliate.exists && affiliate.data().status === 'active' ? affiliate.data().uid || null : null;
          if (!intent.affiliateUid || intent.affiliateUid === user.uid) intent.affiliateCode = '';
        }
      }
    }

    const reference = makeRef('PS');
    intent.paystackReference = reference;
    intent.amountKobo = Math.round(amount * 100);
    intent.email = intent.email.toLowerCase();
    const intentRef = db.collection('paymentIntents').doc(reference);
    await intentRef.create(intent);

    const baseUrl = 'https://voyagetech.com.ng';
    const flow = type === 'order' ? 'order' : 'save';
    const paystackResponse = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: intent.email,
        amount: intent.amountKobo,
        currency: 'NGN',
        reference,
        callback_url: baseUrl + '/?paystack=callback&flow=' + flow,
        metadata: { payment_type: type, payment_reference: reference, customer_uid: user.uid }
      }),
      signal: AbortSignal.timeout(20000)
    });
    const result = await paystackResponse.json().catch(() => ({}));
    if (!paystackResponse.ok || result.status !== true || !result.data?.authorization_url) {
      await intentRef.set({ status: 'initialization_failed', gatewayMessage: result.message || 'Paystack could not initialize this payment.' }, { merge: true });
      return send(res, 502, { error: result.message || 'Paystack could not start checkout. Please try again.' });
    }
    await intentRef.set({ status: 'pending', authorizationUrl: result.data.authorization_url, accessCode: result.data.access_code || '' }, { merge: true });
    return send(res, 200, { ok: true, authorizationUrl: result.data.authorization_url, reference });
  } catch (error) {
    console.error('Paystack initialization failed:', error);
    return send(res, error.status || 500, { error: error.message || 'Could not initialize Paystack checkout.' });
  }
};
