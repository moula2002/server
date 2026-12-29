const getCouponModel = require('../models/Coupon');
const { normalizeCouponCode } = require('../models/Coupon');
const getCouponUsageModel = require('../models/CouponUsage');
const { round2 } = require('./pricing');

/**
 * Computes discount breakdown based solely on productSubtotal and coupon rule.
 * Ensures discount is never negative and never exceeds productSubtotal.
 */
function calculateCouponDiscount(coupon, productSubtotal) {
  const subtotal = round2(Math.max(0, Number(productSubtotal) || 0));
  if (!coupon || subtotal <= 0) {
    return {
      originalProductSubtotal: subtotal,
      discountAmount: 0,
      finalProductSubtotal: subtotal
    };
  }

  let rawDiscount = 0;
  if (coupon.discountType === 'percentage') {
    const pct = Math.min(100, Math.max(0, Number(coupon.discountValue) || 0));
    rawDiscount = round2((subtotal * pct) / 100);
    const maxCap = coupon.maxDiscountAmount !== null && coupon.maxDiscountAmount !== undefined
      ? Number(coupon.maxDiscountAmount)
      : null;
    if (maxCap !== null && Number.isFinite(maxCap) && maxCap > 0) {
      rawDiscount = Math.min(rawDiscount, round2(maxCap));
    }
  } else {
    rawDiscount = Math.max(0, Number(coupon.discountValue) || 0);
  }

  const discountAmount = round2(Math.min(rawDiscount, subtotal));
  const finalProductSubtotal = round2(Math.max(0, subtotal - discountAmount));

  return {
    originalProductSubtotal: subtotal,
    discountAmount,
    finalProductSubtotal
  };
}

/**
 * Returns only customer-safe fields of a coupon (no internal admin audit/usage counters).
 */
function serializeCustomerCoupon(coupon, extra = {}) {
  return {
    _id: coupon._id,
    name: coupon.name,
    code: coupon.code,
    description: coupon.description || '',
    discountType: coupon.discountType,
    discountValue: coupon.discountValue,
    minPurchaseAmount: Number(coupon.minPurchaseAmount || 0),
    maxDiscountAmount: coupon.maxDiscountAmount !== null && coupon.maxDiscountAmount !== undefined
      ? Number(coupon.maxDiscountAmount)
      : null,
    startDate: coupon.startDate,
    expiryDate: coupon.expiryDate,
    perCustomerUsageLimit: Number(coupon.perCustomerUsageLimit || 1),
    ...extra
  };
}

/**
 * Evaluates a coupon against current date, status, global usage limit,
 * per-customer usage count, and trusted productSubtotal.
 */
function evaluateCouponEligibility({
  coupon,
  productSubtotal,
  customerUsageCount = 0,
  now = new Date()
}) {
  if (!coupon) {
    return { valid: false, reason: 'Invalid coupon code.' };
  }

  if (coupon.status !== 'Active') {
    return { valid: false, reason: 'Coupon is currently inactive.' };
  }

  const currentTime = now instanceof Date ? now : new Date(now);
  if (coupon.startDate && currentTime < new Date(coupon.startDate)) {
    return { valid: false, reason: 'Coupon is not active yet.' };
  }

  if (coupon.expiryDate && currentTime > new Date(coupon.expiryDate)) {
    return { valid: false, reason: 'Coupon has expired.' };
  }

  const usedCount = Number(coupon.usedCount || 0);
  const usageLimit = Number(coupon.usageLimit || 0);
  if (usageLimit <= 0 || usedCount >= usageLimit) {
    return { valid: false, reason: 'Coupon usage limit exceeded.' };
  }

  const perCustomerLimit = Number(coupon.perCustomerUsageLimit || 1);
  if (Number(customerUsageCount || 0) >= perCustomerLimit) {
    return { valid: false, reason: 'You have already used this coupon.' };
  }

  const subtotal = round2(Math.max(0, Number(productSubtotal) || 0));
  const minPurchase = round2(Math.max(0, Number(coupon.minPurchaseAmount) || 0));
  if (subtotal < minPurchase) {
    const shortfall = round2(minPurchase - subtotal);
    return {
      valid: false,
      reason: `Minimum purchase amount of ₹${minPurchase.toLocaleString('en-IN')} not reached. Add ₹${shortfall.toLocaleString('en-IN')} more.`
    };
  }

  const calc = calculateCouponDiscount(coupon, subtotal);
  if (calc.discountAmount <= 0) {
    return { valid: false, reason: 'Coupon discount cannot be applied to this cart.' };
  }

  return {
    valid: true,
    reason: null,
    ...calc
  };
}

/**
 * Queries coupon by code and evaluates full eligibility including DB per-customer usage count.
 */
async function validateCouponForCustomer({ code, userId = null, productSubtotal, now = new Date() }) {
  const cleanCode = normalizeCouponCode(code);
  if (!cleanCode) {
    return { valid: false, reason: 'Coupon code is required.' };
  }

  const CouponModel = await getCouponModel();
  const coupon = await CouponModel.findOne({ code: cleanCode }).lean();
  if (!coupon) {
    return { valid: false, reason: 'Invalid coupon code.' };
  }

  let customerUsageCount = 0;
  if (userId) {
    const CouponUsageModel = await getCouponUsageModel();
    customerUsageCount = await CouponUsageModel.countDocuments({
      couponId: coupon._id,
      userId,
      status: 'Applied'
    });
  }

  const evaluation = evaluateCouponEligibility({
    coupon,
    productSubtotal,
    customerUsageCount,
    now
  });

  if (!evaluation.valid) {
    return {
      valid: false,
      reason: evaluation.reason,
      coupon: serializeCustomerCoupon(coupon)
    };
  }

  return {
    valid: true,
    coupon,
    customerCoupon: serializeCustomerCoupon(coupon, {
      estimatedDiscount: evaluation.discountAmount,
      finalProductSubtotal: evaluation.finalProductSubtotal
    }),
    originalProductSubtotal: evaluation.originalProductSubtotal,
    discountAmount: evaluation.discountAmount,
    finalProductSubtotal: evaluation.finalProductSubtotal
  };
}

/**
 * Atomically claims 1 global usage slot on Coupon AND records a CouponUsage entry for an order,
 * then verifies per-customer usage limit atomically. If any check fails, rolls back immediately.
 */
async function claimCouponForOrder({
  code,
  userId,
  customer = {},
  orderId,
  orderRef = null,
  locationId = null,
  locationName = '',
  productSubtotal,
  deliveryCharge = 0,
  now = new Date()
}) {
  const cleanCode = normalizeCouponCode(code);
  if (!cleanCode) {
    throw Object.assign(new Error('Coupon code is required.'), { statusCode: 400 });
  }
  if (!userId || !orderId) {
    throw Object.assign(new Error('User and order context are required for coupon redemption.'), { statusCode: 400 });
  }

  const CouponModel = await getCouponModel();
  const CouponUsageModel = await getCouponUsageModel();

  const preCheck = await validateCouponForCustomer({
    code: cleanCode,
    userId,
    productSubtotal,
    now
  });

  if (!preCheck.valid) {
    throw Object.assign(new Error(preCheck.reason || 'Invalid coupon.'), { statusCode: 400 });
  }

  const coupon = preCheck.coupon;
  const finalPayableAmount = round2(preCheck.finalProductSubtotal + Math.max(0, Number(deliveryCharge) || 0));

  // Atomic check-and-increment for global usageLimit
  const claimedCoupon = await CouponModel.findOneAndUpdate(
    {
      _id: coupon._id,
      status: 'Active',
      startDate: { $lte: now },
      expiryDate: { $gte: now },
      $expr: { $lt: ['$usedCount', '$usageLimit'] }
    },
    { $inc: { usedCount: 1 } },
    { returnDocument: 'after' }
  );

  if (!claimedCoupon) {
    throw Object.assign(new Error('Coupon usage limit exceeded.'), { statusCode: 400 });
  }

  let createdUsage = null;
  try {
    createdUsage = await CouponUsageModel.create({
      couponId: coupon._id,
      couponCode: coupon.code,
      userId,
      customerName: customer.name || '',
      customerEmail: customer.email || '',
      customerPhone: customer.phone || '',
      customerRole: customer.role || 'b2c',
      orderId,
      orderRef: orderRef || null,
      locationId: locationId || null,
      locationName: locationName || '',
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      discountAmount: preCheck.discountAmount,
      originalProductSubtotal: preCheck.originalProductSubtotal,
      finalProductSubtotal: preCheck.finalProductSubtotal,
      finalPayableAmount,
      status: 'Applied',
      usedAt: now
    });

    // Enforce per-customer limit under concurrency after creating the reservation
    const activeCustomerCount = await CouponUsageModel.countDocuments({
      couponId: coupon._id,
      userId,
      status: 'Applied'
    });

    if (activeCustomerCount > Number(coupon.perCustomerUsageLimit || 1)) {
      await CouponUsageModel.deleteOne({ _id: createdUsage._id });
      await CouponModel.updateOne(
        { _id: coupon._id, usedCount: { $gt: 0 } },
        { $inc: { usedCount: -1 } }
      );
      throw Object.assign(new Error('You have already used this coupon.'), { statusCode: 400 });
    }
  } catch (err) {
    if (!createdUsage) {
      await CouponModel.updateOne(
        { _id: coupon._id, usedCount: { $gt: 0 } },
        { $inc: { usedCount: -1 } }
      ).catch(() => {});
    }
    throw err;
  }

  const couponSnapshot = {
    couponId: coupon._id,
    code: coupon.code,
    name: coupon.name,
    discountType: coupon.discountType,
    discountValue: coupon.discountValue,
    minPurchaseAmount: Number(coupon.minPurchaseAmount || 0),
    maxDiscountAmount: coupon.maxDiscountAmount !== null && coupon.maxDiscountAmount !== undefined
      ? Number(coupon.maxDiscountAmount)
      : null,
    discountAmount: preCheck.discountAmount,
    originalProductSubtotal: preCheck.originalProductSubtotal,
    finalProductSubtotal: preCheck.finalProductSubtotal,
    finalPayableAmount,
    appliedAt: now
  };

  return {
    coupon: claimedCoupon,
    usage: createdUsage,
    couponSnapshot,
    originalProductSubtotal: preCheck.originalProductSubtotal,
    discountAmount: preCheck.discountAmount,
    finalProductSubtotal: preCheck.finalProductSubtotal,
    finalPayableAmount
  };
}

/**
 * Releases/reverses a coupon usage for an order (used on failed order save, cancel, rejection,
 * payment failure, refund, or full return). Safe and idempotent.
 */
async function releaseCouponForOrder(orderId, reason = 'Order cancelled or reversed') {
  if (!orderId) return null;
  try {
    const CouponUsageModel = await getCouponUsageModel();
    const CouponModel = await getCouponModel();

    const reversedUsage = await CouponUsageModel.findOneAndUpdate(
      { orderId, status: 'Applied' },
      {
        $set: {
          status: 'Reversed',
          reversedAt: new Date(),
          reversalReason: reason
        }
      },
      { returnDocument: 'after' }
    );

    if (reversedUsage) {
      await CouponModel.updateOne(
        { _id: reversedUsage.couponId, usedCount: { $gt: 0 } },
        { $inc: { usedCount: -1 } }
      );
    }

    return reversedUsage;
  } catch (err) {
    console.error('releaseCouponForOrder error:', err.message);
    return null;
  }
}

module.exports = {
  calculateCouponDiscount,
  serializeCustomerCoupon,
  evaluateCouponEligibility,
  validateCouponForCustomer,
  claimCouponForOrder,
  releaseCouponForOrder
};
