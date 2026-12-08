const { requireUser, send, createCommission } = require('../../lib/firebaseAdmin');

const clean = value => String(value || '').trim();
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  try {
    const secretKey = clean(process.env.PAYSTACK_SECRET_KEY);
    if (!secretKey) return send(res, 500, { error: 'PAYSTACK_SECRET_KEY is not configured in Vercel.' });
    const reference = clean(req.body?.reference);
    if (!reference || !/^[A-Za-z0-9._=-]{6,100}$/.test(reference)) {
      return send(res, 400, { error: 'A valid Paystack transaction reference is required.' });
    }

    // Verify with Paystack before trusting the browser callback.
    const gatewayResponse = await fetch('https://api.paystack.co/transaction/verify/' + encodeURIComponent(reference), {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + secretKey },
      signal: AbortSignal.timeout(20000)
    });
    const gateway = await gatewayResponse.json().catch(() => ({}));
    const transaction = gateway.data || {};
    if (!gatewayResponse.ok || gateway.status !== true || transaction.status !== 'success' ||
        transaction.reference !== reference || transaction.currency !== 'NGN') {
      return send(res, 402, { ok: false, verified: false, error: 'Paystack has not confirmed a successful NGN payment for this reference.' });
    }
    if (transaction.domain && transaction.domain !== 'live') {
      return send(res, 402, { ok: false, verified: false, error: 'This transaction was not processed in Paystack LIVE mode.' });
    }

    // The customer callback is public, but only a matching server-created payment intent can be fulfilled.
    const { db, FieldValue } = await requireUser({
      headers: { authorization: 'Bearer ' + clean(req.headers.authorization) }
    }).catch(() => {
      // Payment callbacks may return after the customer's auth session expires.
      // The Firebase Admin services are initialized through the existing order API configuration.
      const { getAdminServices } = require('../../lib/firebaseAdmin');
      return getAdminServices().then(services => ({ user: null, ...services }));
    });
    const intentRef = db.collection('paymentIntents').doc(reference);
    const intentSnap = await intentRef.get();
    if (!intentSnap.exists) return send(res, 404, { ok: false, verified: false, error: 'No matching Voyage Tech payment was found.' });
    const intent = intentSnap.data();
    if (intent.paystackReference !== reference || Number(intent.amountKobo) !== Number(transaction.amount) ||
        String(intent.currency || '') !== 'NGN' ||
        String(transaction.customer?.email || '').toLowerCase() !== String(intent.email || '').toLowerCase()) {
      return send(res, 409, { ok: false, verified: false, error: 'The Paystack transaction details do not match this checkout. No order or plan was updated.' });
    }

    const result = await db.runTransaction(async tx => {
      const freshIntentSnap = await tx.get(intentRef);
      if (!freshIntentSnap.exists) throw Object.assign(new Error('Payment record not found.'), { status: 404 });
      const freshIntent = freshIntentSnap.data();
      if (freshIntent.status === 'completed' && freshIntent.result) return freshIntent.result;
      if (freshIntent.status !== 'pending') throw Object.assign(new Error('This payment is not awaiting verification.'), { status: 409 });

      const now = FieldValue.serverTimestamp();
      let completed;
      if (freshIntent.type === 'order') {
        const referenceCode = clean(freshIntent.reference);
        if (!referenceCode) throw Object.assign(new Error('The order reference is missing from this payment.'), { status: 409 });
        const trackingRef = db.collection('publicOrderTracking').doc(referenceCode);
        const trackingSnap = await tx.get(trackingRef);
        if (trackingSnap.exists) throw Object.assign(new Error('This order reference has already been used.'), { status: 409 });

        const items = Array.isArray(freshIntent.items) ? freshIntent.items : [];
        const productRefs = [...new Map(items.map(item => [item.id, db.collection('products').doc(item.id)])).values()];
        const productSnaps = await Promise.all(productRefs.map(ref => tx.get(ref)));
        const productMap = new Map(productSnaps.map(snap => [snap.id, snap]));
        const couponCode = clean(freshIntent.couponCode);
        const couponRef = couponCode ? db.collection('coupons').doc(couponCode) : null;
        const couponSnap = couponRef ? await tx.get(couponRef) : null;
        const redemptionRef = couponCode ? db.collection('couponRedemptions').doc(referenceCode) : null;
        const redemptionSnap = redemptionRef ? await tx.get(redemptionRef) : null;

        const deductions = [];
        const stockIssues = [];
        for (const item of items) {
          const snap = productMap.get(item.id);
          if (!snap || !snap.exists) { stockIssues.push(item.name || item.id); continue; }
          const product = snap.data();
          if (product.stockQuantity !== undefined && product.stockQuantity !== null) {
            const existing = deductions.find(d => d.productId === item.id);
            const requested = (existing?.quantity || 0) + Number(item.quantity || 0);
            const available = Math.max(0, Math.floor(Number(product.stockQuantity) || 0));
            if (available < requested) stockIssues.push(product.name || item.name || item.id);
            if (existing) existing.quantity = requested;
            else deductions.push({ productId: item.id, quantity: Number(item.quantity || 0) });
          }
        }

        const orderRef = db.collection('orders').doc();
        const order = {
          reference: referenceCode, uid: freshIntent.uid,
          paystackReference: reference, paymentProvider: 'Paystack',
          customerEmail: freshIntent.email, customerName: freshIntent.customerName || '',
          customerPhone: freshIntent.customerPhone || '',
          items, itemsText: items.map(i => i.name + (i.specification ? ' (' + i.specification + ')' : '') + ' × ' + i.quantity).join(', '),
          subtotal: Number(freshIntent.subtotal || 0), discount: Number(freshIntent.discount || 0),
          couponCode, couponDiscount: Number(freshIntent.discount || 0),
          deliveryFee: Number(freshIntent.deliveryFee || 0), total: Number(freshIntent.total || 0),
          method: 'paystack', paymentStatus: 'Verified',
          status: 'Processing', fulfillment: freshIntent.fulfillment || 'Shop pickup',
          delivery: freshIntent.delivery || {}, proofUrl: '',
          affiliateCode: freshIntent.affiliateCode || null, affiliateUid: freshIntent.affiliateUid || null,
          stockDeductions: stockIssues.length ? [] : deductions,
          stockDeducted: !stockIssues.length && deductions.length > 0,
          stockRestored: false, stockIssue: stockIssues.length ? stockIssues : [],
          createdAt: now, paymentVerifiedAt: now
        };
        await createCommission(tx, db, orderRef, order, now);
        if (!stockIssues.length) {
          for (const deduction of deductions) {
            const snap = productMap.get(deduction.productId);
            const remaining = Math.max(0, Math.floor(Number(snap.data().stockQuantity) || 0)) - deduction.quantity;
            tx.update(snap.ref, { stockQuantity: remaining, updatedAt: now });
          }
        }
        tx.create(orderRef, order);
        tx.create(trackingRef, {
          reference: referenceCode, orderId: orderRef.id,
          status: order.status, paymentStatus: 'Verified',
          total: order.total, itemsText: order.itemsText,
          fulfillment: order.fulfillment, createdAt: now, updatedAt: now
        });
        if (couponCode && couponSnap?.exists && !redemptionSnap?.exists) {
          tx.create(redemptionRef, { orderReference: referenceCode, couponCode, uid: freshIntent.uid, discount: order.discount, createdAt: now });
          tx.update(couponRef, { usedCount: Number(couponSnap.data().usedCount || 0) + 1, updatedAt: now });
        }
        completed = { ok: true, verified: true, type: 'order', reference: referenceCode, orderId: orderRef.id, amount: order.total, stockReviewRequired: stockIssues.length > 0 };
      } else if (freshIntent.type === 'save_deposit') {
        const planReference = clean(freshIntent.planReference);
        const planRef = db.collection('savePlans').doc(planReference);
        const existingPlan = await tx.get(planRef);
        if (existingPlan.exists) throw Object.assign(new Error('This Save to Buy deposit has already been recorded.'), { status: 409 });
        const total = Number(freshIntent.total || 0);
        const deposit = Number(freshIntent.amountNaira || 0);
        const balance = Math.max(0, total - deposit);
        tx.create(planRef, {
          reference: planReference, uid: freshIntent.uid,
          customerName: freshIntent.customerName || '', customerPhone: freshIntent.customerPhone || '',
          customerEmail: freshIntent.email, productNames: freshIntent.productNames || '',
          items: freshIntent.items || [], total, deposit, paid: deposit,
          pendingDeposit: 0, balance, duration: Number(freshIntent.duration || 3),
          frequency: freshIntent.frequency || 'weekly',
          remainingInstallments: balance > 0 ? Number(freshIntent.remainingInstallments || 1) : 0,
          installmentAmount: balance > 0 ? Number(freshIntent.installmentAmount || balance) : 0,
          status: balance > 0 ? 'In progress' : 'Fully paid',
          paymentProvider: 'Paystack',
          paymentHistory: [{ provider: 'Paystack', reference, amount: deposit, paidAt: new Date().toISOString() }],
          createdAt: now, lastPaymentAt: now
        });
        completed = { ok: true, verified: true, type: 'save_deposit', reference: planReference, amount: deposit, balance };
      } else if (freshIntent.type === 'save_installment') {
        const planRef = db.collection('savePlans').doc(clean(freshIntent.planId));
        const planSnap = await tx.get(planRef);
        if (!planSnap.exists || planSnap.data().uid !== freshIntent.uid) throw Object.assign(new Error('Save to Buy plan not found.'), { status: 404 });
        const plan = planSnap.data();
        const oldBalance = Math.max(0, Number(plan.balance ?? (Number(plan.total || 0) - Number(plan.paid || 0))));
        const paidAmount = Math.min(oldBalance, Number(freshIntent.amountNaira || 0));
        if (paidAmount <= 0 || Number(transaction.amount) !== Math.round(paidAmount * 100)) {
          throw Object.assign(new Error('This installment amount no longer matches the plan balance.'), { status: 409 });
        }
        const paid = Math.min(Number(plan.total || 0), Number(plan.paid || 0) + paidAmount);
        const balance = Math.max(0, Number(plan.total || 0) - paid);
        const remainingInstallments = balance > 0 ? Math.max(1, Number(plan.remainingInstallments || 1) - 1) : 0;
        tx.update(planRef, {
          paid, balance, remainingInstallments,
          installmentAmount: balance > 0 ? Math.ceil(balance / remainingInstallments) : 0,
          status: balance > 0 ? 'In progress' : 'Fully paid',
          paymentProvider: 'Paystack',
          paymentHistory: FieldValue.arrayUnion({ provider: 'Paystack', reference, amount: paidAmount, paidAt: new Date().toISOString() }),
          lastPaymentAt: now, updatedAt: now
        });
        completed = { ok: true, verified: true, type: 'save_installment', reference: clean(plan.reference || freshIntent.planId), amount: paidAmount, balance };
      } else {
        throw Object.assign(new Error('Unsupported payment intent type.'), { status: 400 });
      }

      tx.update(intentRef, { status: 'completed', result: completed, verifiedAt: now, gatewayTransactionId: String(transaction.id || '') });
      return completed;
    });

    return send(res, 200, result);
  } catch (error) {
    console.error('Paystack verification failed:', error);
    return send(res, error.status || 500, { ok: false, verified: false, error: error.message || 'Could not verify the Paystack payment.' });
  }
};
