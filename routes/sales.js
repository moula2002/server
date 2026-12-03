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

const resolveSalesExecutivesMap = async (req, salesIds) => {
  const uniqueIds = [...new Set((salesIds || []).filter(Boolean).map(id => id.toString()))];
  const map = new Map();
  if (uniqueIds.length === 0) return map;

  const SalesModel = getModel('Sales', req);
  const GlobalSales = require('../models/Sales');
  const LocationModel = getModel('Location', req);
  const GlobalLocation = require('../models/Location');

  const tryLoad = async (Model, LocModel) => {
    if (!Model) return;
    try {
      const docs = await Model.find({ _id: { $in: uniqueIds } })
        .select('-password')
        .lean();
      for (const doc of docs) {
        const key = doc._id.toString();
        if (!map.has(key)) {
          let branch = null;
          if (doc.locationId) {
            const loc = (LocModel ? await LocModel.findById(doc.locationId).select('name city').lean().catch(() => null) : null)
              || (await GlobalLocation.findById(doc.locationId).select('name city').lean().catch(() => null));
            if (loc) branch = loc;
          }
          map.set(key, {
            _id: doc._id,
            name: doc.name || '',
            email: doc.email || '',
            phone: doc.phone || '',
            locationId: branch || doc.locationId || null,
            branchName: branch ? (branch.city || branch.name || '') : (doc.locationId ? String(doc.locationId) : 'Global'),
            pincodes: Array.isArray(doc.pincodes) ? doc.pincodes : []
          });
        }
      }
    } catch (e) { /* ignore fallback lookup errors */ }
  };

  await tryLoad(SalesModel, LocationModel);
  if (map.size < uniqueIds.length && GlobalSales && GlobalSales !== SalesModel) {
    await tryLoad(GlobalSales, GlobalLocation);
  }
  return map;
};

const formatSalesOrder = (orderDoc, salesMap) => {
  const o = orderDoc.toObject ? orderDoc.toObject() : { ...orderDoc };
  const user = o.userId && typeof o.userId === 'object' ? o.userId : {};
  const savedAddr = Array.isArray(user.savedAddresses) && user.savedAddresses[0] ? user.savedAddresses[0] : {};
  const ship = o.shippingAddress || {};
  const salesIdStr = o.salesAssociateId ? o.salesAssociateId.toString() : '';
  const salesExec = salesMap?.get(salesIdStr) || null;
  const items = Array.isArray(o.items) ? o.items : [];

  const totalProducts = items.length;
  const totalQuantity = items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

  return {
    ...o,
    salesExecutive: salesExec,
    customerDetails: {
      _id: user._id || o.userId || null,
      name: ship.name || user.name || '',
      businessName: user.businessName || '',
      phone: ship.phone || user.phone || savedAddr.phone || '',
      email: user.email || '',
      address: ship.address || user.businessAddress || savedAddr.address || '',
      city: ship.city || user.city || savedAddr.city || '',
      state: ship.state || user.state || savedAddr.state || '',
      pincode: ship.pincode || user.pincode || savedAddr.pincode || ''
    },
    totalProducts,
    totalQuantity,
    deliveryStatus: o.orderStatus || 'Pending'
  };
};

// @route   GET /api/sales/b2b-orders
// @desc    List B2B orders placed by sales associates with full Sales Executive, Customer & Product details
// @access  Private (Sales / Admin)
router.get('/b2b-orders', protect, multiTenant, async (req, res) => {
  try {
    if (!isSalesOrAdmin(req)) {
      return res.status(403).json({ message: 'Access denied. Sales or Admin role required.' });
    }

    const OrderModel = getModel('Order', req);
    const filter = { $or: [{ placedBySalesAssociate: true }, { salesAssociateId: { $ne: null } }] };

    if (req.user?.role === 'sales') {
      filter.salesAssociateId = req.user._id;
    } else if (req.query.salesAssociateId && mongoose.Types.ObjectId.isValid(req.query.salesAssociateId)) {
      filter.salesAssociateId = req.query.salesAssociateId;
    }

    if (req.query.orderStatus && req.query.orderStatus !== 'All') {
      filter.orderStatus = req.query.orderStatus;
    }
    if (req.query.deliveryStatus && req.query.deliveryStatus !== 'All') {
      filter.orderStatus = req.query.deliveryStatus;
    }
    if (req.query.paymentStatus && req.query.paymentStatus !== 'All') {
      filter.paymentStatus = req.query.paymentStatus;
    }
    if (req.query.startDate || req.query.endDate) {
      filter.createdAt = {};
      if (req.query.startDate) filter.createdAt.$gte = new Date(req.query.startDate);
      if (req.query.endDate) {
        const end = new Date(req.query.endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const orders = await OrderModel.find(filter)
      .populate('userId', 'name businessName phone email businessAddress city state pincode savedAddresses')
      .populate('items.productId', 'name imageUrl image')
      .sort({ createdAt: -1 });

    const salesMap = await resolveSalesExecutivesMap(req, orders.map(o => o.salesAssociateId));
    let formattedOrders = orders.map(o => formatSalesOrder(o, salesMap));

    if (req.query.customerName && String(req.query.customerName).trim()) {
      const q = String(req.query.customerName).trim().toLowerCase();
      formattedOrders = formattedOrders.filter(o =>
        o.customerDetails.name.toLowerCase().includes(q) ||
        o.customerDetails.businessName.toLowerCase().includes(q)
      );
    }

    res.json({ orders: formattedOrders });
  } catch (error) {
    console.error('[GET /api/sales/b2b-orders] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sales/b2b-orders/:id
// @desc    Get single B2B Sales Order with full details
// @access  Private (Owning Sales Executive / Admin)
router.get('/b2b-orders/:id', protect, multiTenant, async (req, res) => {
  try {
    if (!isSalesOrAdmin(req)) {
      return res.status(403).json({ message: 'Access denied. Sales or Admin role required.' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid order ID' });
    }

    const OrderModel = getModel('Order', req);
    const order = await OrderModel.findOne({ _id: req.params.id, placedBySalesAssociate: true })
      .populate('userId', 'name businessName phone email businessAddress city state pincode savedAddresses')
      .populate('items.productId', 'name imageUrl image');

    if (!order) {
      return res.status(404).json({ message: 'Sales order not found' });
    }

    if (req.user?.role === 'sales' && order.salesAssociateId?.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to view another sales executive order' });
    }

    const salesMap = await resolveSalesExecutivesMap(req, [order.salesAssociateId]);
    res.json({ order: formatSalesOrder(order, salesMap) });
  } catch (error) {
    console.error('[GET /api/sales/b2b-orders/:id] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/sales/b2b-orders/:id
// @desc    Delete a B2B Sales Order (Admin only)
// @access  Private (Admin)
router.delete('/b2b-orders/:id', protect, multiTenant, async (req, res) => {
  try {
    if (!isAdminUser(req)) {
      return res.status(403).json({ message: 'Access denied. Admin role required to delete Sales Orders.' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid order ID' });
    }

    const OrderModel = getModel('Order', req);
    const order = await OrderModel.findOne({ _id: req.params.id, placedBySalesAssociate: true });
    if (!order) {
      return res.status(404).json({ message: 'Sales order not found' });
    }

    await OrderModel.findByIdAndDelete(req.params.id);

    try {
      const { getIO } = require('../utils/socket');
      const io = getIO();
      if (io) {
        io.emit('data_updated', { model: 'Order', operation: 'delete', orderId: req.params.id });
      }
    } catch (e) { /* ignore socket errors */ }

    res.json({ success: true, message: 'Sales order deleted successfully', deletedId: req.params.id });
  } catch (error) {
    console.error('[DELETE /api/sales/b2b-orders/:id] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;

