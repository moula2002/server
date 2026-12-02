const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = express.Router();
const { protect } = require('../middleware/auth');
const multiTenant = require('../middleware/multiTenant');
const { getModel } = require('../utils/model_loader');
const ordersRouter = require('./orders');

const ALLOWED_ADMIN_ROLES = ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'accounting', 'b2b_admin'];

const isSalesOrAdmin = (req) => {
  if (!req.user && !req.admin) return false;
  if (req.user?.role === 'sales') return true;
  if (req.admin) return true;
  return ALLOWED_ADMIN_ROLES.includes(req.user?.role);
};

const isAdminUser = (req) => {
  if (req.admin && req.admin.role !== 'sales') return true;
  return ALLOWED_ADMIN_ROLES.includes(req.user?.role);
};

const formatCustomer = (userDoc) => {
  const u = userDoc.toObject ? userDoc.toObject() : userDoc;
  const saved = Array.isArray(u.savedAddresses) && u.savedAddresses.length > 0 ? u.savedAddresses[0] : {};
  return {
    _id: u._id,
    name: u.name || '',
    businessName: u.businessName || '',
    phone: u.phone || saved.phone || '',
    email: u.email || '',
    address: u.businessAddress || saved.address || '',
    city: u.city || saved.city || '',
    state: u.state || saved.state || '',
    pincode: u.pincode || saved.pincode || '',
    salesAssociateId: u.salesAssociateId || null,
    isVerified: Boolean(u.isVerified),
    createdAt: u.createdAt
  };
};

// @route   GET /api/sales/b2b-customers
// @desc    List B2B customers assigned to the authenticated sales user (or filtered by salesAssociateId for admins)
// @access  Private (Sales / Admin)
router.get('/b2b-customers', protect, multiTenant, async (req, res) => {
  try {
    if (!isSalesOrAdmin(req)) {
      return res.status(403).json({ message: 'Access denied. Sales or Admin role required.' });
    }

    const UserModel = getModel('User', req);
    const filter = { role: 'b2b' };

    const requestedSalesId = req.query.salesAssociateId;
    if (req.user?.role === 'sales') {
      const assignedPincodes = Array.isArray(req.user.pincodes)
        ? req.user.pincodes.map(p => String(p).trim()).filter(Boolean)
        : [];
      const orClauses = [{ salesAssociateId: req.user._id }];
      if (assignedPincodes.length > 0) {
        orClauses.push({ isVerified: true, pincode: { $in: assignedPincodes } });
      }
      filter.$or = orClauses;
    } else if (requestedSalesId && mongoose.Types.ObjectId.isValid(requestedSalesId)) {
      const SalesModel = getModel('Sales', req);
      const salesDoc = SalesModel ? await SalesModel.findById(requestedSalesId).select('pincodes').lean() : null;
      const assignedPincodes = Array.isArray(salesDoc?.pincodes)
        ? salesDoc.pincodes.map(p => String(p).trim()).filter(Boolean)
        : [];
      const orClauses = [{ salesAssociateId: requestedSalesId }];
      if (assignedPincodes.length > 0) {
        orClauses.push({ isVerified: true, pincode: { $in: assignedPincodes } });
      }
      filter.$or = orClauses;
    }

    const users = await UserModel.find(filter)
      .select('-password')
      .sort({ createdAt: -1 });

    res.json({ customers: users.map(formatCustomer) });
  } catch (error) {
    console.error('[GET /api/sales/b2b-customers] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/sales/b2b-customers
// @desc    Create a B2B customer and associate them with the authenticated sales user
// @access  Private (Sales / Admin)
router.post('/b2b-customers', protect, multiTenant, async (req, res) => {
  try {
    if (!isSalesOrAdmin(req)) {
      return res.status(403).json({ message: 'Access denied. Sales or Admin role required.' });
    }

    const { name, businessName, phone, email, address, city, state, pincode } = req.body;
    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Customer name is required' });
    }
    if (!phone || !String(phone).trim()) {
      return res.status(400).json({ message: 'Customer phone is required' });
    }

    const cleanName = String(name).trim();
    const cleanPhone = String(phone).trim();
    const cleanEmail = email && String(email).trim()
      ? String(email).trim().toLowerCase()
      : `${cleanPhone.replace(/\D/g, '') || Date.now()}@b2b.zudo.local`;

    const UserModel = getModel('User', req);

    const existing = await UserModel.findOne({
      role: 'b2b',
      $or: [{ email: cleanEmail }, { phone: cleanPhone }]
    });
    if (existing) {
      return res.status(400).json({
        message: existing.email === cleanEmail
          ? 'A B2B customer with this email already exists'
          : 'A B2B customer with this phone number already exists'
      });
    }

    let salesAssociateId = req.user?.role === 'sales' ? req.user._id : null;
    if (!salesAssociateId && isAdminUser(req) && req.body.salesAssociateId && mongoose.Types.ObjectId.isValid(req.body.salesAssociateId)) {
      salesAssociateId = req.body.salesAssociateId;
    }

    const cleanAddress = address ? String(address).trim() : '';
    const cleanCity = city ? String(city).trim() : '';
    const cleanState = state ? String(state).trim() : '';
    const cleanPincode = pincode ? String(pincode).trim() : '';

    const randomPassword = crypto.randomBytes(16).toString('hex');
    const created = await UserModel.create({
      name: cleanName,
      businessName: businessName ? String(businessName).trim() : cleanName,
      phone: cleanPhone,
      email: cleanEmail,
      password: randomPassword,
      role: 'b2b',
      businessAddress: cleanAddress,
      city: cleanCity,
      state: cleanState,
      pincode: cleanPincode,
      isVerified: true,
      isWaitingApproval: false,
      salesAssociateId,
      savedAddresses: [{
        name: cleanName,
        phone: cleanPhone,
        address: cleanAddress,
        city: cleanCity,
        state: cleanState,
        pincode: cleanPincode,
        isDefault: true
      }]
    });

    res.status(201).json({ customer: formatCustomer(created) });
  } catch (error) {
    console.error('[POST /api/sales/b2b-customers] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/sales/b2b-orders
// @desc    Submit a B2B order on behalf of a customer with optional per-item notes
// @access  Private (Sales / Admin)
router.post('/b2b-orders', protect, multiTenant, async (req, res) => {
  if (!isSalesOrAdmin(req)) {
    return res.status(403).json({ message: 'Access denied. Sales or Admin role required.' });
  }
  return ordersRouter.handleCreateOrder(req, res, {
    forceSalesOrder: true,
    wrapOrderResponse: true
  });
});

// @route   GET /api/sales/b2b-orders
// @desc    List B2B orders placed by sales associates
// @access  Private (Sales / Admin)
router.get('/b2b-orders', protect, multiTenant, async (req, res) => {
  try {
    if (!isSalesOrAdmin(req)) {
      return res.status(403).json({ message: 'Access denied. Sales or Admin role required.' });
    }

    const OrderModel = getModel('Order', req);
    const filter = { placedBySalesAssociate: true };

    if (req.user?.role === 'sales') {
      filter.salesAssociateId = req.user._id;
    } else if (req.query.salesAssociateId && mongoose.Types.ObjectId.isValid(req.query.salesAssociateId)) {
      filter.salesAssociateId = req.query.salesAssociateId;
    }

    const orders = await OrderModel.find(filter)
      .populate('userId', 'name businessName phone email')
      .sort({ createdAt: -1 });

    res.json({ orders });
  } catch (error) {
    console.error('[GET /api/sales/b2b-orders] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;

