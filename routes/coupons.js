const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const getCouponModel = require('../models/Coupon');
const { normalizeCouponCode } = require('../models/Coupon');
const getCouponUsageModel = require('../models/CouponUsage');
const Product = require('../models/Product');
const { protect } = require('../middleware/auth');
const { addressScope, customerAddress } = require('../middleware/deliveryScope');
const { resolveLocationContext } = require('../utils/aggregator');
const { priceLine, round2 } = require('../utils/pricing');
const {
  serializeCustomerCoupon,
  evaluateCouponEligibility,
  validateCouponForCustomer
} = require('../utils/couponService');

const requireCouponAdmin = (req, res, next) => {
  return protect(req, res, () => {
    const allowedRoles = ['super_admin', 'superadmin', 'normal_admin', 'manager', 'accounting', 'b2b_admin', 'b2c_admin', 'logistics'];
    const isAdmin = !!req.admin && allowedRoles.includes(String(req.admin.role || '').toLowerCase());
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Authorized Admin access required for Coupon Management.' });
    }
    next();
  });
};

const parseCouponDate = (input, isEndOfDay = false) => {
  if (!input) return null;
  if (input instanceof Date) {
    return isNaN(input.getTime()) ? null : input;
  }
  if (typeof input === 'number') {
    const d = new Date(input);
    return isNaN(d.getTime()) ? null : d;
  }

  const raw = String(input).trim();
  if (!raw) return null;

  // Date-only (YYYY-MM-DD): interpret as IST start or end of day (+05:30)
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const d = new Date(`${raw}T${isEndOfDay ? '23:59:59.999' : '00:00:00.000'}+05:30`);
    return isNaN(d.getTime()) ? null : d;
  }

  // Naive datetime without timezone (e.g. datetime-local "YYYY-MM-DDTHH:mm" or "YYYY-MM-DD HH:mm:ss"):
  // interpret in IST (+05:30) instead of server-local / UTC
  const naiveMatch = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(\.\d{1,3})?)?$/);
  if (naiveMatch) {
    const [, datePart, hmPart, secPart, msPart] = naiveMatch;
    const seconds = secPart !== undefined ? secPart : (isEndOfDay ? '59' : '00');
    const ms = msPart !== undefined ? msPart : (secPart === undefined && isEndOfDay ? '.999' : '.000');
    const d = new Date(`${datePart}T${hmPart}:${seconds}${ms}+05:30`);
    return isNaN(d.getTime()) ? null : d;
  }

  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
};

const resolveOptionalUser = async (req) => {
  if (req.user) return req.user;
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    await new Promise((resolve) => {
      const dummyRes = {
        set: () => {},
        header: () => {},
        status: () => ({ json: () => resolve() }),
        json: () => resolve()
      };
      protect(req, dummyRes, () => resolve());
    }).catch(() => {});
  }
  return req.user || null;
};

const findProductVariantRole = (req, user) => {
  const rawRole = String(user?.role || req.body?.role || '').toLowerCase();
  return rawRole === 'b2b' ? 'b2b' : 'b2c';
};

/**
 * Calculates trusted productSubtotal exclusively from database Product records and active commissions.
 * Never trusts frontend item prices or discount values.
 */
async function computeTrustedCartSubtotal(req, items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { error: { status: 400, message: 'Cart items are required to validate coupon eligibility.' } };
  }

  const user = await resolveOptionalUser(req);
  const role = findProductVariantRole(req, user);

  let activeConn = (req.branch && req.branch.conn) || (req.db && req.db !== mongoose.connection ? req.db : null);
  let activeLocationId = req.locationId || req.branch?.locationId || null;

  if (!activeConn) {
    const rawLoc = req.headers['x-tenant-id'] ||
      req.headers['x-location'] ||
      req.headers['x-location-id'] ||
      req.headers['x-db-name'] ||
      req.body?.locationId ||
      req.body?.location ||
      req.query?.locationId ||
      null;
    if (rawLoc && !['global', 'all', 'null', 'undefined'].includes(String(rawLoc).toLowerCase())) {
      const ctx = await resolveLocationContext(rawLoc).catch(() => null);
      if (ctx) {
        activeConn = ctx.conn;
        activeLocationId = ctx.locationId;
      }
    }
  }

  if (!activeConn) {
    activeConn = mongoose.connection;
  }

  const ProductModel = activeConn.models.Product || activeConn.model('Product', Product.schema);
  const commissions = await activeConn.db.collection('commissions').find().toArray().catch(() => []);

  let commissionScope = { locationId: activeLocationId, pincode: null };
  if (user && ['b2b', 'b2c'].includes(user.role)) {
    const addr = customerAddress(user);
    if (addr) {
      const verified = await addressScope(addr).catch(() => null);
      if (verified) {
        commissionScope = verified;
      }
    }
  }
  if (!commissionScope.pincode) {
    const headerPin = String(req.headers['x-pincode'] || req.body?.pincode || '').trim();
    if (/^\d{6}$/.test(headerPin)) {
      commissionScope.pincode = headerPin;
    }
  }

  let productSubtotal = 0;
  for (const item of items) {
    const rawPid = item?.productId || item?.product || item?.id || item?._id;
    const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
    if (!pId || !mongoose.Types.ObjectId.isValid(pId)) {
      return { error: { status: 400, message: `Invalid product in cart: "${pId || rawPid}".` } };
    }

    const productData = await ProductModel.findById(pId).lean();
    if (!productData) {
      return { error: { status: 404, message: `Product not found in current store: ${item?.name || pId}.` } };
    }

    const qty = parseInt(item.quantity, 10);
    if (!qty || isNaN(qty) || qty <= 0) {
      return { error: { status: 400, message: `Invalid quantity for "${productData.name}".` } };
    }

    const targetSize = item.variantSize || item.selectedPacketSize || item.sizeName || null;
    const { breakdown } = priceLine(productData, commissions, commissionScope, role, targetSize, qty);
    productSubtotal += Number(breakdown.finalCustomerAmount || 0);
  }

  return {
    user,
    role,
    productSubtotal: round2(productSubtotal)
  };
}

function validateCouponPayload(body, { isUpdate = false } = {}) {
  const errors = [];
  const data = {};

  if (!isUpdate || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name) errors.push('Coupon name is required.');
    else data.name = name;
  }

  if (!isUpdate || body.code !== undefined) {
    const code = normalizeCouponCode(body.code);
    if (!code || !/^[A-Z0-9_-]{2,32}$/.test(code)) {
      errors.push('Coupon code must be 2–32 alphanumeric characters (letters, numbers, hyphens, or underscores).');
    } else {
      data.code = code;
    }
  }

  if (body.description !== undefined) {
    data.description = String(body.description || '').trim();
  }

  if (!isUpdate || body.discountType !== undefined) {
    if (!['percentage', 'flat'].includes(body.discountType)) {
      errors.push('Discount type must be either "percentage" or "flat".');
    } else {
      data.discountType = body.discountType;
    }
  }

  if (!isUpdate || body.discountValue !== undefined) {
    const val = Number(body.discountValue);
    if (!Number.isFinite(val) || val <= 0) {
      errors.push('Discount value must be greater than 0.');
    } else {
      data.discountValue = round2(val);
    }
  }

  if (!isUpdate || body.minPurchaseAmount !== undefined) {
    const minVal = body.minPurchaseAmount === '' || body.minPurchaseAmount === null ? 0 : Number(body.minPurchaseAmount);
    if (!Number.isFinite(minVal) || minVal < 0) {
      errors.push('Minimum purchase amount must be 0 or greater.');
    } else {
      data.minPurchaseAmount = round2(minVal);
    }
  }

  if (!isUpdate || body.maxDiscountAmount !== undefined) {
    if (body.maxDiscountAmount === '' || body.maxDiscountAmount === null || body.maxDiscountAmount === undefined) {
      data.maxDiscountAmount = null;
    } else {
      const maxVal = Number(body.maxDiscountAmount);
      if (!Number.isFinite(maxVal) || maxVal <= 0) {
        errors.push('Maximum discount amount must be greater than 0 when specified.');
      } else {
        data.maxDiscountAmount = round2(maxVal);
      }
    }
  }

  if (!isUpdate || body.startDate !== undefined) {
    const sDate = parseCouponDate(body.startDate, false);
    if (!sDate) errors.push('Valid start date is required.');
    else data.startDate = sDate;
  }

  if (!isUpdate || body.expiryDate !== undefined) {
    const eDate = parseCouponDate(body.expiryDate, true);
    if (!eDate) errors.push('Valid expiry date is required.');
    else data.expiryDate = eDate;
  }

  if (!isUpdate || body.usageLimit !== undefined) {
    const uLimit = parseInt(body.usageLimit, 10);
    if (!Number.isFinite(uLimit) || uLimit < 1 || Number(body.usageLimit) !== uLimit) {
      errors.push('Usage limit must be a whole number of at least 1.');
    } else {
      data.usageLimit = uLimit;
    }
  }

  if (!isUpdate || body.perCustomerUsageLimit !== undefined) {
    const pLimit = body.perCustomerUsageLimit === '' || body.perCustomerUsageLimit === null || body.perCustomerUsageLimit === undefined
      ? 1
      : parseInt(body.perCustomerUsageLimit, 10);
    if (!Number.isFinite(pLimit) || pLimit < 1 || (body.perCustomerUsageLimit !== undefined && body.perCustomerUsageLimit !== '' && Number(body.perCustomerUsageLimit) !== pLimit)) {
      errors.push('Per customer usage limit must be a whole number of at least 1.');
    } else {
      data.perCustomerUsageLimit = pLimit;
    }
  }

  if (!isUpdate || body.status !== undefined) {
    const st = body.status || 'Active';
    if (!['Active', 'Inactive'].includes(st)) {
      errors.push('Status must be "Active" or "Inactive".');
    } else {
      data.status = st;
    }
  }

  return { errors, data };
}

// =========================================================================
// CUSTOMER ENDPOINTS (Public/Authenticated Customer Cart & Checkout Support)
// =========================================================================

// @route   GET /api/coupons/available
// @desc    List currently active, non-expired, non-exhausted coupons (optional query subtotal for display)
// @access  Public / Customer
router.get('/available', async (req, res) => {
  try {
    const user = await resolveOptionalUser(req);
    const now = new Date();
    const CouponModel = await getCouponModel();
    const CouponUsageModel = await getCouponUsageModel();

    const coupons = await CouponModel.find({
      status: 'Active',
      startDate: { $lte: now },
      expiryDate: { $gte: now },
      $expr: { $lt: ['$usedCount', '$usageLimit'] }
    }).sort({ minPurchaseAmount: 1, createdAt: -1 }).lean();

    const usageMap = new Map();
    if (user?._id && coupons.length > 0) {
      const userUsages = await CouponUsageModel.aggregate([
        {
          $match: {
            userId: user._id,
            status: 'Applied',
            couponId: { $in: coupons.map(c => c._id) }
          }
        },
        { $group: { _id: '$couponId', count: { $sum: 1 } } }
      ]);
      userUsages.forEach(u => usageMap.set(String(u._id), u.count));
    }

    const available = [];
    const ineligible = [];
    const hasSubtotalParam = req.query.subtotal !== undefined && req.query.subtotal !== '';
    const refSubtotal = hasSubtotalParam ? round2(Math.max(0, Number(req.query.subtotal) || 0)) : null;

    for (const coupon of coupons) {
      const custUsed = usageMap.get(String(coupon._id)) || 0;
      const baseCustomer = serializeCustomerCoupon(coupon, { customerUsedCount: custUsed });

      if (custUsed >= Number(coupon.perCustomerUsageLimit || 1)) {
        ineligible.push({
          ...baseCustomer,
          eligible: false,
          reason: 'You have already used this coupon.'
        });
        continue;
      }

      if (refSubtotal !== null) {
        const evalRes = evaluateCouponEligibility({
          coupon,
          productSubtotal: refSubtotal,
          customerUsageCount: custUsed,
          now
        });
        if (evalRes.valid) {
          available.push({
            ...baseCustomer,
            eligible: true,
            estimatedDiscount: evalRes.discountAmount,
            finalProductSubtotal: evalRes.finalProductSubtotal
          });
        } else {
          ineligible.push({
            ...baseCustomer,
            eligible: false,
            reason: evalRes.reason
          });
        }
      } else {
        available.push({
          ...baseCustomer,
          eligible: true
        });
      }
    }

    res.json({
      availableCoupons: available,
      ineligibleCoupons: ineligible
    });
  } catch (error) {
    console.error('Error in GET /api/coupons/available:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch available coupons' });
  }
});

// @route   POST /api/coupons/available
// @desc    Fetch active coupons evaluated against trusted server-side cart items & product subtotal
// @access  Public / Customer
router.post('/available', async (req, res) => {
  try {
    const trusted = await computeTrustedCartSubtotal(req, req.body?.items);
    if (trusted.error) {
      return res.status(trusted.error.status).json({ message: trusted.error.message });
    }

    const { user, productSubtotal } = trusted;
    const now = new Date();
    const CouponModel = await getCouponModel();
    const CouponUsageModel = await getCouponUsageModel();

    // Only fetch active, within validity dates, and unexhausted coupons
    const activeCoupons = await CouponModel.find({
      status: 'Active',
      startDate: { $lte: now },
      expiryDate: { $gte: now },
      $expr: { $lt: ['$usedCount', '$usageLimit'] }
    }).sort({ minPurchaseAmount: 1, createdAt: -1 }).lean();

    const usageMap = new Map();
    if (user?._id && activeCoupons.length > 0) {
      const userUsages = await CouponUsageModel.aggregate([
        {
          $match: {
            userId: user._id,
            status: 'Applied',
            couponId: { $in: activeCoupons.map(c => c._id) }
          }
        },
        { $group: { _id: '$couponId', count: { $sum: 1 } } }
      ]);
      userUsages.forEach(u => usageMap.set(String(u._id), u.count));
    }

    const eligibleCoupons = [];
    const ineligibleCoupons = [];

    for (const coupon of activeCoupons) {
      const custUsed = usageMap.get(String(coupon._id)) || 0;
      const evalRes = evaluateCouponEligibility({
        coupon,
        productSubtotal,
        customerUsageCount: custUsed,
        now
      });

      const base = serializeCustomerCoupon(coupon, { customerUsedCount: custUsed });
      if (evalRes.valid) {
        eligibleCoupons.push({
          ...base,
          eligible: true,
          estimatedDiscount: evalRes.discountAmount,
          finalProductSubtotal: evalRes.finalProductSubtotal
        });
      } else {
        ineligibleCoupons.push({
          ...base,
          eligible: false,
          reason: evalRes.reason
        });
      }
    }

    res.json({
      productSubtotal,
      availableCoupons: eligibleCoupons,
      ineligibleCoupons
    });
  } catch (error) {
    console.error('Error in POST /api/coupons/available:', error);
    res.status(500).json({ message: error.message || 'Failed to load eligible coupons' });
  }
});

// @route   POST /api/coupons/validate (and /apply alias)
// @desc    Validate & calculate coupon discount strictly using server-side cart product prices
// @access  Public / Customer
const handleValidateCoupon = async (req, res) => {
  try {
    const code = normalizeCouponCode(req.body?.code || req.body?.couponCode);
    if (!code) {
      return res.status(400).json({ valid: false, message: 'Please enter a coupon code.' });
    }

    const trusted = await computeTrustedCartSubtotal(req, req.body?.items);
    if (trusted.error) {
      return res.status(trusted.error.status).json({ valid: false, message: trusted.error.message });
    }

    const { user, productSubtotal } = trusted;
    const result = await validateCouponForCustomer({
      code,
      userId: user?._id || null,
      productSubtotal,
      now: new Date()
    });

    if (!result.valid) {
      return res.status(400).json({
        valid: false,
        message: result.reason,
        originalProductSubtotal: productSubtotal
      });
    }

    return res.json({
      valid: true,
      appliedCode: result.coupon.code,
      coupon: result.customerCoupon,
      originalProductSubtotal: result.originalProductSubtotal,
      discountAmount: result.discountAmount,
      finalProductSubtotal: result.finalProductSubtotal,
      message: `Coupon "${result.coupon.code}" applied! You save ₹${result.discountAmount.toLocaleString('en-IN')}.`
    });
  } catch (error) {
    console.error('Error in POST /api/coupons/validate:', error);
    res.status(500).json({ valid: false, message: error.message || 'Failed to validate coupon' });
  }
};

router.post('/validate', handleValidateCoupon);
router.post('/apply', handleValidateCoupon);

// @route   POST /api/coupons/remove
// @desc    Remove an applied coupon from cart (redemption only occurs on order creation)
// @access  Public / Customer
router.post('/remove', async (req, res) => {
  try {
    let originalProductSubtotal = null;
    if (Array.isArray(req.body?.items) && req.body.items.length > 0) {
      const trusted = await computeTrustedCartSubtotal(req, req.body.items);
      if (!trusted.error) {
        originalProductSubtotal = trusted.productSubtotal;
      }
    }
    res.json({
      removed: true,
      appliedCode: null,
      discountAmount: 0,
      ...(originalProductSubtotal !== null ? { originalProductSubtotal, finalProductSubtotal: originalProductSubtotal } : {}),
      message: 'Coupon removed.'
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to remove coupon' });
  }
});

// =========================================================================
// ADMIN ENDPOINTS (Authorized Admin / Super Admin Only)
// =========================================================================

// @route   POST /api/coupons
// @desc    Create a new price-based coupon
// @access  Private (Admin / Super Admin)
router.post('/', requireCouponAdmin, async (req, res) => {
  try {
    const { errors, data } = validateCouponPayload(req.body || {}, { isUpdate: false });
    if (errors.length > 0) {
      return res.status(400).json({ message: errors[0], errors });
    }

    if (data.discountType === 'percentage' && data.discountValue > 100) {
      return res.status(400).json({ message: 'Percentage discount value cannot exceed 100%.' });
    }
    if (data.discountType === 'flat') {
      data.maxDiscountAmount = null;
    }
    if (data.expiryDate < data.startDate) {
      return res.status(400).json({ message: 'Expiry date must be equal to or after the start date.' });
    }

    const CouponModel = await getCouponModel();
    const existing = await CouponModel.findOne({ code: data.code }).lean();
    if (existing) {
      return res.status(400).json({ message: `Coupon code "${data.code}" already exists.` });
    }

    const coupon = await CouponModel.create({
      ...data,
      usedCount: 0,
      createdBy: {
        id: req.admin._id,
        name: req.admin.name || '',
        email: req.admin.email || ''
      },
      updatedBy: {
        id: req.admin._id,
        name: req.admin.name || '',
        email: req.admin.email || ''
      }
    });

    res.status(201).json(coupon);
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(400).json({ message: 'Coupon code already exists.' });
    }
    console.error('Error creating coupon:', error);
    res.status(500).json({ message: error.message || 'Failed to create coupon' });
  }
});

// @route   GET /api/coupons
// @desc    Get all coupons with usage summary (Admin)
// @access  Private (Admin / Super Admin)
router.get('/', requireCouponAdmin, async (req, res) => {
  try {
    const CouponModel = await getCouponModel();
    const CouponUsageModel = await getCouponUsageModel();
    const { status, search } = req.query;

    const filter = {};
    if (status === 'Active' || status === 'Inactive') {
      filter.status = status;
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      filter.$or = [
        { name: { $regex: q, $options: 'i' } },
        { code: { $regex: q, $options: 'i' } },
        { description: { $regex: q, $options: 'i' } }
      ];
    }

    const coupons = await CouponModel.find(filter).sort({ createdAt: -1 }).lean();
    const couponIds = coupons.map(c => c._id);

    const statsAgg = couponIds.length > 0
      ? await CouponUsageModel.aggregate([
          { $match: { couponId: { $in: couponIds }, status: 'Applied' } },
          {
            $group: {
              _id: '$couponId',
              totalDiscountGiven: { $sum: '$discountAmount' },
              totalRevenueGenerated: { $sum: '$finalPayableAmount' },
              redemptions: { $sum: 1 }
            }
          }
        ])
      : [];

    const statsMap = new Map();
    statsAgg.forEach(s => statsMap.set(String(s._id), s));

    const now = new Date();
    const enriched = coupons.map(c => {
      const stat = statsMap.get(String(c._id));
      const isExpired = c.expiryDate ? now > new Date(c.expiryDate) : false;
      return {
        ...c,
        isExpired,
        remainingUses: Math.max(0, Number(c.usageLimit || 0) - Number(c.usedCount || 0)),
        totalDiscountGiven: round2(stat?.totalDiscountGiven || 0),
        totalRevenueGenerated: round2(stat?.totalRevenueGenerated || 0)
      };
    });

    res.json(enriched);
  } catch (error) {
    console.error('Error fetching coupons:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch coupons' });
  }
});

// @route   GET /api/coupons/:id
// @desc    Get single coupon by ID (Admin)
// @access  Private (Admin / Super Admin)
router.get('/:id', requireCouponAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid coupon ID.' });
    }
    const CouponModel = await getCouponModel();
    const coupon = await CouponModel.findById(req.params.id).lean();
    if (!coupon) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }
    res.json(coupon);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to load coupon' });
  }
});

// @route   PUT /api/coupons/:id
// @desc    Update an existing coupon (Admin)
// @access  Private (Admin / Super Admin)
router.put('/:id', requireCouponAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid coupon ID.' });
    }

    const CouponModel = await getCouponModel();
    const existing = await CouponModel.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }

    const { errors, data } = validateCouponPayload(req.body || {}, { isUpdate: true });
    if (errors.length > 0) {
      return res.status(400).json({ message: errors[0], errors });
    }

    const effectiveType = data.discountType || existing.discountType;
    const effectiveValue = data.discountValue !== undefined ? data.discountValue : existing.discountValue;
    if (effectiveType === 'percentage' && effectiveValue > 100) {
      return res.status(400).json({ message: 'Percentage discount value cannot exceed 100%.' });
    }
    if (effectiveType === 'flat') {
      data.maxDiscountAmount = null;
    }

    const effectiveStart = data.startDate || existing.startDate;
    const effectiveExpiry = data.expiryDate || existing.expiryDate;
    if (new Date(effectiveExpiry) < new Date(effectiveStart)) {
      return res.status(400).json({ message: 'Expiry date must be equal to or after the start date.' });
    }

    if (data.usageLimit !== undefined && data.usageLimit < Number(existing.usedCount || 0)) {
      return res.status(400).json({
        message: `Usage limit cannot be less than current redeemed count (${existing.usedCount}).`
      });
    }

    if (data.code && data.code !== existing.code) {
      const dup = await CouponModel.findOne({ code: data.code, _id: { $ne: existing._id } }).lean();
      if (dup) {
        return res.status(400).json({ message: `Coupon code "${data.code}" already exists.` });
      }
    }

    Object.assign(existing, data, {
      updatedBy: {
        id: req.admin._id,
        name: req.admin.name || '',
        email: req.admin.email || ''
      }
    });

    const saved = await existing.save();
    res.json(saved);
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(400).json({ message: 'Coupon code already exists.' });
    }
    console.error('Error updating coupon:', error);
    res.status(500).json({ message: error.message || 'Failed to update coupon' });
  }
});

// @route   PATCH /api/coupons/:id/status
// @desc    Activate or deactivate a coupon (Admin)
// @access  Private (Admin / Super Admin)
router.patch('/:id/status', requireCouponAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid coupon ID.' });
    }
    const { status } = req.body || {};
    if (!['Active', 'Inactive'].includes(status)) {
      return res.status(400).json({ message: 'Status must be "Active" or "Inactive".' });
    }

    const CouponModel = await getCouponModel();
    const updated = await CouponModel.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          status,
          updatedBy: {
            id: req.admin._id,
            name: req.admin.name || '',
            email: req.admin.email || ''
          }
        }
      },
      { returnDocument: 'after' }
    );

    if (!updated) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }

    res.json(updated);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to update coupon status' });
  }
});

// @route   DELETE /api/coupons/:id
// @desc    Delete a coupon when it has no usage history (Admin)
// @access  Private (Admin / Super Admin)
router.delete('/:id', requireCouponAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid coupon ID.' });
    }

    const CouponModel = await getCouponModel();
    const CouponUsageModel = await getCouponUsageModel();

    const coupon = await CouponModel.findById(req.params.id);
    if (!coupon) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }

    const hasUsageRecords = await CouponUsageModel.exists({ couponId: coupon._id });
    if (Number(coupon.usedCount || 0) > 0 || hasUsageRecords) {
      return res.status(400).json({
        message: 'Cannot delete a coupon with existing usage history. Deactivate it instead.'
      });
    }

    await CouponModel.findByIdAndDelete(req.params.id);
    res.json({ message: `Coupon "${coupon.code}" deleted successfully.`, id: coupon._id });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to delete coupon' });
  }
});

// @route   GET /api/coupons/:id/usage-history
// @desc    Get usage history and analytics for a specific coupon (Admin)
// @access  Private (Admin / Super Admin)
router.get('/:id/usage-history', requireCouponAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid coupon ID.' });
    }

    const CouponModel = await getCouponModel();
    const CouponUsageModel = await getCouponUsageModel();

    const coupon = await CouponModel.findById(req.params.id).lean();
    if (!coupon) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }

    const usages = await CouponUsageModel.find({ couponId: coupon._id })
      .sort({ usedAt: -1 })
      .lean();

    const activeUsages = usages.filter(u => u.status === 'Applied');
    const reversedUsages = usages.filter(u => u.status === 'Reversed');

    const totalDiscountGiven = round2(
      activeUsages.reduce((sum, u) => sum + Number(u.discountAmount || 0), 0)
    );
    const totalOrderRevenue = round2(
      activeUsages.reduce((sum, u) => sum + Number(u.finalPayableAmount || 0), 0)
    );

    res.json({
      coupon,
      summary: {
        totalRedemptions: activeUsages.length,
        totalReversed: reversedUsages.length,
        usageLimit: coupon.usageLimit,
        remainingUses: Math.max(0, Number(coupon.usageLimit || 0) - Number(coupon.usedCount || 0)),
        totalDiscountGiven,
        totalOrderRevenue
      },
      usages
    });
  } catch (error) {
    res.status(500).json({ message: error.message || 'Failed to load coupon usage history' });
  }
});

module.exports = router;
