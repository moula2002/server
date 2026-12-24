const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const CashCollector = require('../models/CashCollector');
const { requireEmployee, markAttendance, getEmployeeHistory } = require('./attendance');
const Order = require('../models/Order');
const { protect } = require('../middleware/auth');
const { connectDBByLocation } = require('../utils/db_manager');
const { aggregateGET } = require('../utils/aggregator');

/**
 * Helper to resolve CashCollector model for the target tenant or default DB
 */
const resolveCollectorModel = async (req, explicitLocationId = null) => {
  const targetLocationId = req.locationId || explicitLocationId || req.body?.locationId || req.query?.locationId || req.headers['x-target-location'];
  if (!req.locationId && targetLocationId) {
    const conn = await connectDBByLocation(targetLocationId);
    return {
      Model: conn.models.CashCollector || conn.model('CashCollector', CashCollector.schema),
      conn,
      locationId: targetLocationId
    };
  }
  return {
    Model: req.models?.CashCollector || CashCollector,
    conn: req.db,
    locationId: req.locationId || null
  };
};

/**
 * Helper to locate a CashCollector document across tenant DBs or central DB
 */
const findCollectorAcrossTenants = async (id, req) => {
  if (req.locationId && req.models?.CashCollector) {
    const doc = await req.models.CashCollector.findById(id);
    if (doc) return { Model: req.models.CashCollector, doc };
  }

  const targetLoc = req.body?.locationId || req.query?.locationId || req.headers['x-target-location'];
  if (targetLoc) {
    try {
      const conn = await connectDBByLocation(targetLoc);
      const Model = conn.models.CashCollector || conn.model('CashCollector', CashCollector.schema);
      const doc = await Model.findById(id);
      if (doc) return { Model, doc };
    } catch (e) {
      // continue
    }
  }

  const CentralModel = req.models?.CashCollector || CashCollector;
  try {
    const doc = await CentralModel.findById(id);
    if (doc) return { Model: CentralModel, doc };
  } catch (e) {
    // continue
  }

  try {
    const LocationModel = CentralModel.db.models.Location || CentralModel.db.model('Location', require('../models/Location').schema);
    const locations = await LocationModel.find({ isActive: true }).lean();
    for (const loc of locations) {
      try {
        const conn = await connectDBByLocation(loc._id.toString());
        const Model = conn.models.CashCollector || conn.model('CashCollector', CashCollector.schema);
        const doc = await Model.findById(id);
        if (doc) return { Model, doc, location: loc };
      } catch (e) {
        // continue
      }
    }
  } catch (err) {
    console.error('[CashCollector] Error searching across tenant DBs:', err.message);
  }

  return { Model: null, doc: null };
};

// @route   POST /api/cashcollectors/login
// @desc    Authenticate cash collector and return JWT token (supports email or phone + multi-tenant)
// @access  Public
router.post('/login', async (req, res) => {
  const { email, phone, password, locationId } = req.body;
  try {
    if ((!email && !phone) || !password) {
      return res.status(400).json({ message: 'Email/phone and password are required' });
    }

    const query = email
      ? { email: new RegExp(`^\\s*${email.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') }
      : { phone: phone.trim() };

    const AdminSchema = require('../models/Admin').schema;
    let collector = null;
    let resolvedLocId = req.locationId || locationId || null;
    let resolvedDbName = req.dbName || null;

    // 1. Try current tenant/default model (CashCollector, then Admin with role cash_collector)
    const { Model: PrimaryModel, conn: primaryConn, locationId: primaryLoc } = await resolveCollectorModel(req, locationId);
    collector = await PrimaryModel.findOne(query);
    if (!collector) {
      const PrimaryAdminModel = (primaryConn?.models?.Admin) || (primaryConn ? primaryConn.model('Admin', AdminSchema) : require('../models/Admin'));
      collector = await PrimaryAdminModel.findOne({ ...query, role: 'cash_collector' });
    }
    if (collector && primaryLoc) resolvedLocId = primaryLoc;

    // 2. Fallback: search across active tenant DBs if not found and no explicit location was set
    if (!collector && !req.locationId && !locationId) {
      try {
        const { connectDBByLocation } = require('../utils/db_manager');
        const URI = process.env.MONGODB_URI;
        const lastSlash = URI.lastIndexOf('/');
        const lastQ = URI.indexOf('?', lastSlash);
        const CENTRAL_URI = URI.substring(0, lastSlash + 1) + 'zudo-central' + (lastQ !== -1 ? URI.substring(lastQ) : '');
        const centralConn = await require('mongoose').createConnection(CENTRAL_URI).asPromise();
        const LocModel = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
        const locations = await LocModel.find({ isActive: true }).lean();
        await centralConn.close().catch(() => {});

        for (const loc of locations) {
          const cityClean = loc.city.toLowerCase().replace(/\s+/g, '-');
          const dbName = loc.dbName || `zudo-${cityClean}`;
          const conn = await connectDBByLocation(loc._id.toString(), dbName);
          const TenantModel = conn.models.CashCollector || conn.model('CashCollector', CashCollector.schema);
          let found = await TenantModel.findOne(query);
          if (!found) {
            const TenantAdmin = conn.models.Admin || conn.model('Admin', AdminSchema);
            found = await TenantAdmin.findOne({ ...query, role: 'cash_collector' });
          }
          if (found) {
            collector = found;
            resolvedLocId = loc._id.toString();
            resolvedDbName = conn.name;
            break;
          }
        }
      } catch (searchErr) {
        console.warn('[CashCollector Login] Multi-tenant search error:', searchErr.message);
      }
    }

    if (collector && (await collector.comparePassword(password))) {
      if (collector.status === 'inactive') {
        return res.status(403).json({ message: 'Account is inactive. Please contact admin.' });
      }
      collector.tokenVersion = (collector.tokenVersion || 0) + 1;
      await collector.save();

      const token = jwt.sign(
        {
          id: collector._id,
          role: 'cash_collector',
          locationId: resolvedLocId || undefined,
          dbName: resolvedDbName || undefined,
          tokenVersion: collector.tokenVersion
        },
        process.env.JWT_SECRET,
        { expiresIn: '30d' }
      );

      return res.json({
        token,
        user: {
          _id: collector._id,
          name: collector.name,
          email: collector.email,
          role: 'cash_collector',
          phone: collector.phone,
          status: collector.status,
          locationId: resolvedLocId || undefined,
          wallet: collector.amount || 0
        }
      });
    }

    res.status(401).json({ message: 'Invalid credentials' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

router.post('/attendance/mark', protect, requireEmployee('cash_collector'), markAttendance);
router.get('/attendance', protect, requireEmployee('cash_collector'), getEmployeeHistory);

// @route   GET /api/cashcollectors/profile
// @desc    Get logged-in cash collector profile
// @access  Private
router.get('/profile', protect, async (req, res) => {
  try {
    const CashCollectorModel = req.models?.CashCollector || CashCollector;
    const collector = await CashCollectorModel.findById(req.user._id).select('-password');
    if (!collector) {
      return res.status(404).json({ message: 'Cash collector not found' });
    }
    res.json(collector);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

const collectorAssignedOrderFields = [
  '_id', 'orderNumber', 'orderRef', 'userId', 'type', 'createdAt', 'totalAmount', 'codCollectedAmount',
  'paymentMethod', 'paymentStatus', 'codRemarks',
  // These fields are used to calculate the collection status and verification flag.
  'orderStatus', 'codCollectionStatus', 'onlineTransactionId', 'onlinePaymentStatus',
  'shippingAddress.name', 'shippingAddress.phone', 'shippingAddress.address',
  'shippingAddress.city', 'shippingAddress.state', 'shippingAddress.pincode',
  'deliverySlot.startTime', 'deliverySlot.endTime',
  'items.name', 'items.quantity', 'items.price', 'items.image',
  'items.seller.sellerId', 'items.seller.name', 'items.seller.phone', 'items.seller.address'
].join(' ');

const formatCollectorAssignedOrder = (order) => {
  const { collectedAmount, collectionStatus } = getCollectionBalance(order);
  const address = order.shippingAddress || {};
  const slot = order.deliverySlot;

  return {
    _id: order._id.toString(),
    orderNumber: order.orderNumber,
    ...(order.orderNumber == null && order.orderRef ? { orderRef: order.orderRef } : {}),
    type: order.type,
    createdAt: order.createdAt,
    totalAmount: order.totalAmount,
    collectedAmount,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    collectionStatus,
    onlineVerificationPending: isOnlineVerificationPending(order),
    ...(typeof order.codRemarks === 'string' ? { codRemarks: order.codRemarks } : {}),
    shippingAddress: {
      name: address.name,
      phone: String(address.phone ?? '').trim() || String(order.userId?.phone ?? '').trim() || address.phone,
      address: address.address,
      city: address.city,
      state: address.state,
      pincode: address.pincode
    },
    ...(slot?.startTime && slot.endTime ? {
      deliverySlot: { startTime: slot.startTime, endTime: slot.endTime }
    } : {}),
    items: (order.items || []).map(item => {
      const seller = item.seller || {};
      return {
        name: item.name,
        quantity: item.quantity,
        price: item.price,
        ...(item.image ? { image: item.image } : {}),
        seller: {
          sellerId: seller.sellerId?.toString(),
          name: seller.name,
          ...(seller.phone ? { phone: seller.phone } : {}),
          address: seller.address
        }
      };
    })
  };
};

const handleGetAssignedOrders = async (req, res) => {
  try {
    if (!isCollectionAdmin(req) && (
      !['cash_collector', 'driver'].includes(req.user.role) ||
      (req.query.collectorId && req.query.collectorId !== req.user._id.toString())
    )) {
      return res.status(403).json({ message: 'You can only view your own assigned collections' });
    }
    const collectorId = req.query.collectorId || req.user._id;
    const OrderModel = req.models?.Order || Order;
    const query = OrderModel.find({
      $and: [{
        $or: [
          { placedBySalesAssociate: { $ne: true }, salesAssociateId: null },
          { placedBySalesAssociate: true, salesDeliveryOtpIssued: true, type: 'b2b' }
        ]
      }],
      $or: [{ cashPersonId: collectorId }, { cashPersonId: null, driverId: collectorId }]
    });

    if (req.baseUrl === '/api/cashcollectors' && req.user.role === 'cash_collector') {
      const orders = await query
        .select(collectorAssignedOrderFields)
        .populate('userId', 'phone -_id')
        .sort({ createdAt: -1 })
        .lean();
      return res.json(orders.map(formatCollectorAssignedOrder));
    }

    const orders = await query
      .populate('userId', 'name email phone role businessName companyName')
      .populate('driverId', 'name phone vehicleNo vehicleDetails')
      .populate('cashPersonId', 'name phone email type')
      .sort({ createdAt: -1 })
      .lean();

    const enriched = orders.map(o => {
      return {
        ...o,
        orderRef: o.orderRef || (o.orderNumber ? String(o.orderNumber).padStart(5, '0') : o._id.toString().slice(-6).toUpperCase()),
        customerName: o.userId?.businessName || o.userId?.companyName || o.userId?.name || o.shippingAddress?.name || 'Customer',
        customerPhone: o.userId?.phone || o.shippingAddress?.phone || '',
        customerAddress: o.shippingAddress
          ? [o.shippingAddress.addressLine || o.shippingAddress.address || o.shippingAddress.street, o.shippingAddress.city, o.shippingAddress.state, o.shippingAddress.pincode].filter(Boolean).join(', ')
          : '',
        customerLat: o.shippingAddress?.lat ?? null,
        customerLng: o.shippingAddress?.lng ?? null,
        ...getCollectionBalance(o),
        onlineVerificationPending: isOnlineVerificationPending(o)
      };
    });

    res.json(enriched);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// @route   GET /api/cashcollectors/assigned-orders
// @desc    Get orders assigned to the logged-in cash collector (or ?collectorId=...)
// @access  Private
router.get('/assigned-orders', protect, handleGetAssignedOrders);

const isCollectionAdmin = (req) => req.user?.role !== 'cash_collector' && (
  !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role)
);

const requireAdminRole = (req, res, next) => {
  if (!isCollectionAdmin(req)) {
    return res.status(403).json({ message: '403 Forbidden: Admin authorization required' });
  }
  next();
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const isPaymentComplete = (order) =>
  ['Paid', 'Completed'].includes(order.paymentStatus) ||
  order.onlinePaymentStatus === 'Verified' ||
  ['Collected', 'Verified'].includes(order.codCollectionStatus);

const isOnlineVerificationPending = (order) =>
  order.paymentMethod === 'Online' && Boolean(order.onlineTransactionId) &&
  order.onlinePaymentStatus !== 'Failed' && !isPaymentComplete(order);

const getCollectionBalance = (o) => {
  const expectedAmount = round2(o.totalAmount || 0);
  const collectedAmount = round2(o.codCollectedAmount || 0);
  const paymentComplete = isPaymentComplete(o);
  const pendingAmount = paymentComplete ? 0 : Math.max(0, round2(expectedAmount - collectedAmount));
  let collectionStatus = 'Pending';
  if (o.orderStatus === 'Cancelled' || o.codCollectionStatus === 'Cancelled') {
    collectionStatus = 'Cancelled';
  } else if (o.codCollectionStatus === 'Failed' || o.codCollectionStatus === 'Disputed') {
    collectionStatus = 'Failed';
  } else if (paymentComplete || (expectedAmount > 0 && pendingAmount <= 0)) {
    collectionStatus = 'Completed';
  }

  return { expectedAmount, collectedAmount, pendingAmount, collectionStatus };
};

const computeOrderTask = (o) => {
  const assignedObj = o.cashPersonId || o.driverId || null;
  const assignedRole = o.cashPersonId ? 'Cash Collector' : (o.driverId ? 'Driver' : null);

  return {
    _id: o._id,
    orderRef: o.orderRef || (o.orderNumber ? String(o.orderNumber).padStart(5, '0') : o._id.toString().slice(-6).toUpperCase()),
    orderStatus: o.orderStatus,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    onlineTransactionId: o.paymentMethod === 'Online' ? o.onlineTransactionId || null : null,
    onlinePaymentStatus: o.paymentMethod === 'Online' ? o.onlinePaymentStatus || 'Pending' : null,
    onlineVerificationPending: isOnlineVerificationPending(o),
    codRemarks: o.codRemarks || null,
    customerSegment: String(o.userId?.role || '').toLowerCase() === 'b2b' ? 'B2B' : 'B2C',
    customerName: o.userId?.businessName || o.userId?.companyName || o.userId?.name || o.shippingAddress?.name || 'Customer',
    customerPhone: o.userId?.phone || o.shippingAddress?.phone || '',
    customerAddress: o.shippingAddress
      ? [o.shippingAddress.addressLine || o.shippingAddress.address || o.shippingAddress.street, o.shippingAddress.city, o.shippingAddress.state, o.shippingAddress.pincode].filter(Boolean).join(', ')
      : '',
    customerLat: o.shippingAddress?.lat ?? null,
    customerLng: o.shippingAddress?.lng ?? null,
    assignedCollectorId: assignedObj?._id || assignedObj || null,
    assignedCollectorName: assignedObj?.name || null,
    assignedCollectorPhone: assignedObj?.phone || null,
    assignedRole,
    ...getCollectionBalance(o),
    codAssignedAt: o.codAssignedAt || o.updatedAt || o.createdAt,
    codCollectedAt: o.codCollectedAt || null,
    codCollectionHistory: Array.isArray(o.codCollectionHistory) ? o.codCollectionHistory : [],
    createdAt: o.createdAt
  };
};

// @route   GET /api/cashcollectors/reconciliation
// @desc    Automatic cash collection summary, collector-wise reconciliation & order tasks (Admin)
// @access  Private (Admin)
router.get('/reconciliation', protect, requireAdminRole, async (req, res) => {
  try {
    let orders, collectors, drivers;
    const orderQuery = {
      $and: [{
        $or: [
          { placedBySalesAssociate: { $ne: true }, salesAssociateId: null },
          { placedBySalesAssociate: true, salesDeliveryOtpIssued: true, type: 'b2b' }
        ]
      }],
      $or: [
        { cashPersonId: { $ne: null } },
        { paymentMethod: { $in: ['COD', 'cod', 'Cash', 'cash', 'Cash at Delivery', 'UPI at Delivery'] } }
      ]
    };

    if (!req.locationId) {
      [orders, collectors, drivers] = await Promise.all([
        aggregateGET(
          'Order',
          req,
          orderQuery,
          [
            { path: 'userId', select: 'name email phone role businessName companyName' },
            { path: 'cashPersonId', select: 'name phone email type status' },
            { path: 'driverId', select: 'name phone vehicleNo type cashManagement' }
          ],
          '',
          { createdAt: -1 }
        ),
        aggregateGET('CashCollector', req, { status: { $ne: 'inactive' } }, [], '-password'),
        aggregateGET('Driver', req, {}, [], 'name phone vehicleNo vehicleDetails type cashManagement wallet')
      ]);
    } else {
      const OrderModel = req.models?.Order || Order;
      const CashCollectorModel = req.models?.CashCollector || CashCollector;
      const DriverModel = req.models?.Driver || require('../models/Driver');

      [orders, collectors, drivers] = await Promise.all([
        OrderModel.find(orderQuery)
          .populate('userId', 'name email phone role businessName companyName')
          .populate('cashPersonId', 'name phone email type status')
          .populate('driverId', 'name phone vehicleNo type cashManagement')
          .sort({ createdAt: -1 })
          .lean(),
        CashCollectorModel.find({ status: { $ne: 'inactive' } }).select('-password').lean(),
        DriverModel.find({}).select('name phone vehicleNo vehicleDetails type cashManagement wallet').lean()
      ]);
    }

    const tasks = orders.map(computeOrderTask);
    const assignedTasks = tasks.filter(t => t.assignedCollectorId);

    const summaryMap = new Map();
    const ensureBucket = (id, name, phone, roleLabel, typeLabel) => {
      const key = String(id);
      if (!summaryMap.has(key)) {
        summaryMap.set(key, {
          collectorId: key,
          name: name || 'Unknown',
          phone: phone || '',
          role: roleLabel,
          type: typeLabel || 'B2C',
          assignedTasks: 0,
          totalExpected: 0,
          totalCollected: 0,
          totalPending: 0,
          completedCount: 0,
          pendingCount: 0,
          failedCancelledCount: 0,
          overallStatus: 'Idle'
        });
      }
      return summaryMap.get(key);
    };

    collectors.forEach(c => {
      if (c.email || c.type === 'Account' || c.status === 'active' || c.status === 'Verified') {
        ensureBucket(c._id, c.name, c.phone, 'Cash Collector', c.type || 'B2B');
      }
    });
    drivers.forEach(d => {
      ensureBucket(d._id, d.name, d.phone, 'Driver', String(d.type || 'b2c').toUpperCase());
    });

    for (const t of assignedTasks) {
      const bucket = ensureBucket(t.assignedCollectorId, t.assignedCollectorName, t.assignedCollectorPhone, t.assignedRole || 'Cash Collector', t.customerSegment);
      bucket.assignedTasks += 1;
      bucket.totalExpected = round2(bucket.totalExpected + t.expectedAmount);
      bucket.totalCollected = round2(bucket.totalCollected + t.collectedAmount);
      bucket.totalPending = round2(bucket.totalPending + t.pendingAmount);
      if (t.collectionStatus === 'Completed') bucket.completedCount += 1;
      else if (t.collectionStatus === 'Failed' || t.collectionStatus === 'Cancelled') bucket.failedCancelledCount += 1;
      else bucket.pendingCount += 1;
    }

    const collectorSummaries = Array.from(summaryMap.values())
      .map(b => {
        if (b.assignedTasks > 0) {
          if (b.totalPending <= 0 && b.completedCount > 0) b.overallStatus = 'Completed';
          else b.overallStatus = 'Pending';
        }
        return b;
      })
      .sort((a, b) => b.assignedTasks - a.assignedTasks || b.totalExpected - a.totalExpected);

    const totalExpectedCash = round2(assignedTasks.reduce((s, t) => s + t.expectedAmount, 0));
    const totalCashCollected = round2(assignedTasks.reduce((s, t) => s + t.collectedAmount, 0));
    const totalPendingCash = round2(assignedTasks.reduce((s, t) => s + t.pendingAmount, 0));
    const collectionProgress = totalExpectedCash > 0 ? Math.round(((totalExpectedCash - totalPendingCash) / totalExpectedCash) * 100) : 0;

    res.json({
      summary: {
        totalExpectedCash,
        totalCashCollected,
        totalPendingCash,
        collectionProgress,
        totalAssignedTasks: assignedTasks.length,
        completedCount: assignedTasks.filter(t => t.collectionStatus === 'Completed').length,
        pendingCount: assignedTasks.filter(t => t.collectionStatus === 'Pending').length,
        failedCancelledCount: assignedTasks.filter(t => t.collectionStatus === 'Failed' || t.collectionStatus === 'Cancelled').length
      },
      collectorSummaries,
      tasks: assignedTasks,
      eligibleOrders: tasks.filter(t => t.orderStatus === 'Delivered' && t.collectionStatus !== 'Completed' && t.collectionStatus !== 'Cancelled' && !t.onlineVerificationPending),
      collectors: collectors.map(c => ({ _id: c._id, name: c.name, phone: c.phone, email: c.email, type: c.type, status: c.status })),
      drivers: drivers.map(d => ({ _id: d._id, name: d.name, phone: d.phone, vehicleNo: d.vehicleNo || d.vehicleDetails, type: d.type, cashManagement: Boolean(d.cashManagement), wallet: d.wallet || 0 }))
    });
  } catch (error) {
    console.error('Reconciliation error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/cashcollectors/assign
// @desc    Assign a Cash Collector or Driver to an order (expected amount derived automatically from Order)
// @access  Private (Admin)
router.post('/assign', protect, requireAdminRole, async (req, res) => {
  try {
    const { orderId, collectorId, collectorType = 'cash_collector', notes = '' } = req.body;
    if (!orderId || !collectorId) {
      return res.status(400).json({ message: 'orderId and collectorId are required' });
    }

    const OrderModel = req.models?.Order || Order;
    const CashCollectorModel = req.models?.CashCollector || CashCollector;
    const DriverModel = req.models?.Driver || require('../models/Driver');

    const order = await OrderModel.findById(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }
    if ((order.placedBySalesAssociate || order.salesAssociateId) && !(order.type === 'b2b' && order.salesDeliveryOtpIssued)) {
      return res.status(400).json({ message: 'Sales orders are managed in the Sales module and cannot be assigned in Cash Management' });
    }
    if (collectorType !== 'driver' && order.orderStatus !== 'Delivered') {
      return res.status(400).json({ message: 'Cash Collector can be assigned only after order delivery.' });
    }

    const expectedAmount = round2(order.totalAmount || 0);
    const collectedAmount = round2(order.codCollectedAmount || 0);
    if (order.codCashCredited || isPaymentComplete(order) || (expectedAmount > 0 && collectedAmount >= expectedAmount)) {
      return res.status(400).json({ message: 'Order cash collection is already completed' });
    }
    if (isOnlineVerificationPending(order)) {
      return res.status(409).json({ message: 'Online payment is awaiting verification' });
    }
    if (order.orderStatus === 'Cancelled') {
      return res.status(400).json({ message: 'Cannot assign cash collection for a cancelled order' });
    }

    let assigneeName = '';
    const isReassign = Boolean(order.driverId || order.cashPersonId);
    if (collectorType === 'driver') {
      const driver = await DriverModel.findById(collectorId).select('name cashManagement');
      if (!driver) return res.status(404).json({ message: 'Driver not found' });
      order.driverId = collectorId;
      order.cashPersonId = null;
      assigneeName = driver.name;
    } else {
      const collector = await CashCollectorModel.findById(collectorId).select('name');
      if (!collector) return res.status(404).json({ message: 'Cash collector not found' });
      order.cashPersonId = collectorId;
      assigneeName = collector.name;
    }

    order.codAssignedAt = new Date();
    if (!order.codCollectionStatus || order.codCollectionStatus === 'Not Collected') {
      order.codCollectionStatus = 'Pending';
    }
    if (!Array.isArray(order.codCollectionHistory)) order.codCollectionHistory = [];
    order.codCollectionHistory.push({
      amount: 0,
      collectorId,
      collectorName: assigneeName,
      collectorRole: collectorType === 'driver' ? 'Driver' : 'Cash Collector',
      status: isReassign ? 'Reassigned' : 'Pending',
      notes: notes || `${isReassign ? 'Reassigned' : 'Assigned'} to ${assigneeName} (Expected ₹${expectedAmount})`,
      collectedAt: new Date()
    });

    await order.save();
    const populated = await OrderModel.findById(order._id)
      .populate('userId', 'name email phone role businessName companyName')
      .populate('cashPersonId', 'name phone email type')
      .populate('driverId', 'name phone vehicleNo')
      .lean();

    res.json({
      message: `Cash collection assigned to ${assigneeName}`,
      task: computeOrderTask(populated)
    });
  } catch (error) {
    console.error('Assign collector error:', error);
    res.status(500).json({ message: error.message });
  }
});

const recordCollection = (method) => async (req, res) => {
  const { orderId, notes, transactionId } = req.body || {};
  if (typeof orderId !== 'string' || !mongoose.isObjectIdOrHexString(orderId)) {
    return res.status(400).json({ message: 'A valid orderId is required' });
  }
  const allowedFields = ['orderId', 'notes'];
  if (method === 'online') allowedFields.push('transactionId');
  if (Object.keys(req.body).some(key => !allowedFields.includes(key))) {
    return res.status(400).json({ message: `Only these fields are accepted: ${allowedFields.join(', ')}` });
  }
  if (notes !== undefined && typeof notes !== 'string') {
    return res.status(400).json({ message: 'notes must be a string' });
  }
  if (method === 'online' && (typeof transactionId !== 'string' || !transactionId.trim())) {
    return res.status(400).json({ message: 'transactionId is required for online payments' });
  }

  const OrderModel = req.models?.Order || Order;
  const CashCollectorModel = req.models?.CashCollector || CashCollector;
  const DriverModel = req.models?.Driver || require('../models/Driver');

  try {
    const result = await OrderModel.db.transaction(async session => {
      const order = await OrderModel.findById(orderId).session(session);
      if (!order) return { status: 404, message: 'Order not found' };

      const userId = req.user._id.toString();
      const isAssignedCollector = req.user.role === 'cash_collector' && order.cashPersonId?.toString() === userId;
      const isAssignedDriver = req.user.role === 'driver' && !order.cashPersonId && order.driverId?.toString() === userId;
      if (!isCollectionAdmin(req) && !isAssignedCollector && !isAssignedDriver) {
        return { status: 403, message: 'You are not assigned to collect payment for this order' };
      }
      if (method === 'online' && !isAssignedCollector && !isAssignedDriver) {
        return { status: 403, message: 'Only the assigned cash collector or driver can record an online collection' };
      }
      if ((order.placedBySalesAssociate || order.salesAssociateId) && !(order.type === 'b2b' && order.salesDeliveryOtpIssued)) {
        return { status: 400, message: 'Sales orders are managed in the Sales module' };
      }
      if (['Cancelled', 'Returned', 'Rejected', 'Rejected by Seller'].includes(order.orderStatus) ||
          ['Cancelled', 'Refunded'].includes(order.paymentStatus) || order.codCollectionStatus === 'Cancelled') {
        return { status: 409, message: 'Payment cannot be recorded for this order' };
      }

      const { collectedAmount, pendingAmount } = getCollectionBalance(order);
      if (order.codCashCredited || isPaymentComplete(order) || pendingAmount <= 0) {
        return { status: 409, message: 'Collection for this order is already completed' };
      }
      if (isOnlineVerificationPending(order)) {
        return { status: 409, message: 'Online payment is awaiting verification' };
      }

      const now = new Date();
      const actor = { id: req.user._id, name: req.user.name || 'Collector', role: req.user.role };
      const fields = { codCollectionStatus: 'Pending', paymentStatus: 'Pending' };
      if (notes !== undefined) fields.codRemarks = notes.trim();
      let message = 'Collection marked as pending';
      let historyStatus = 'Pending';

      if (method === 'cash') {
        // Credit the outstanding balance once, in the same transaction as the order update.
        const walletResult = order.cashPersonId
          ? await CashCollectorModel.updateOne({ _id: order.cashPersonId }, { $inc: { amount: pendingAmount } }, { session })
          : await DriverModel.updateOne({ _id: order.driverId, cashManagement: true }, { $inc: { wallet: pendingAmount } }, { session });
        if (!walletResult.matchedCount) {
          return { status: 409, message: 'Assign a cash collector or a driver with cash management enabled first' };
        }

        Object.assign(fields, {
          codCollectionStatus: 'Collected',
          codCollectedAmount: round2(collectedAmount + pendingAmount),
          codCollectedAt: now,
          codCollectedBy: actor,
          codCashCredited: true,
          codCashCreditedAt: now,
          paymentMethod: 'Cash',
          paymentStatus: 'Completed',
          paidAt: now
        });
        message = 'Cash collection confirmed';
        historyStatus = 'Completed';
      } else if (method === 'online') {
        if (collectedAmount > 0) {
          return { status: 409, message: 'This order has cash already recorded. Collect the full remaining balance in cash or contact accounting.' };
        }
        Object.assign(fields, {
          paymentMethod: 'Online',
          paymentStatus: isAssignedCollector ? 'Pending' : 'Completed',
          onlineTransactionId: transactionId.trim(),
          onlinePaymentStatus: isAssignedCollector ? 'Pending' : 'Verified',
          onlineVerifiedAt: isAssignedCollector ? null : now,
          onlineVerifiedBy: null,
          onlineRemarks: notes?.trim() || '',
          paidAt: isAssignedCollector ? null : now
        });
        message = isAssignedCollector ? 'Online payment awaiting verification' : 'Online payment completed';
        historyStatus = isAssignedCollector ? 'Online Pending Verification' : 'Online Completed';
      }

      const updatedOrder = await OrderModel.findByIdAndUpdate(order._id, {
        $set: fields,
        $push: {
          codCollectionHistory: {
            amount: method === 'cash' ? pendingAmount : 0,
            collectorId: actor.id,
            collectorName: actor.name,
            collectorRole: actor.role,
            status: historyStatus,
            notes: notes?.trim() || '',
            collectedAt: now
          }
        }
      }, { session, returnDocument: 'after', runValidators: true });
      return { message, order: updatedOrder };
    });

    if (result.status) return res.status(result.status).json({ message: result.message });

    await result.order.populate([
      { path: 'userId', select: 'name email phone role businessName companyName' },
      { path: 'cashPersonId', select: 'name phone email type' },
      { path: 'driverId', select: 'name phone vehicleNo' }
    ]);
    res.json({ message: result.message, task: computeOrderTask(result.order.toObject()) });
  } catch (error) {
    console.error('Record collection error:', error.name, error.code);
    res.status(500).json({ message: 'Could not record collection' });
  }
};

// POST /api/cashcollectors/collections/{pending,cash,online}
router.post('/collections/pending', protect, recordCollection('pending'));
router.post('/collections/cash', protect, recordCollection('cash'));
router.post('/collections/online', protect, recordCollection('online'));

router.put('/collections/:orderId/online-review', protect, requireAdminRole, async (req, res) => {
  const { orderId } = req.params;
  const { action, transactionId, submissionId } = req.body || {};
  if (!mongoose.isObjectIdOrHexString(orderId) || !mongoose.isObjectIdOrHexString(submissionId) ||
      !['accept', 'reject'].includes(action) || typeof transactionId !== 'string' || !transactionId.trim()) {
    return res.status(400).json({ message: 'A valid order, submission, transaction ID and review action are required' });
  }

  try {
    const OrderModel = req.models?.Order || Order;
    const reference = transactionId.trim();
    const filter = {
      _id: orderId,
      paymentMethod: 'Online',
      paymentStatus: 'Pending',
      onlinePaymentStatus: 'Pending',
      onlineTransactionId: reference,
      codCashCredited: { $ne: true },
      codCollectionStatus: { $nin: ['Cancelled', 'Collected', 'Verified'] },
      orderStatus: { $nin: ['Cancelled', 'Returned', 'Rejected', 'Rejected by Seller'] }
    };
    const order = await OrderModel.findOne(filter).select('cashPersonId codCollectionHistory updatedAt');
    const submission = order?.codCollectionHistory?.at(-1);
    if (!order?.cashPersonId || String(submission?._id) !== submissionId ||
        submission.status !== 'Online Pending Verification' || submission.collectorRole !== 'cash_collector' ||
        String(submission.collectorId) !== String(order.cashPersonId)) {
      return res.status(409).json({ message: 'This cash collector payment is no longer pending review. Refresh the order.' });
    }

    const accepted = action === 'accept';
    const now = new Date();
    const admin = req.admin || req.user;
    const updated = await OrderModel.findOneAndUpdate(
      { ...filter, cashPersonId: order.cashPersonId, updatedAt: order.updatedAt },
      {
        $set: {
          paymentStatus: accepted ? 'Paid' : 'Pending',
          onlinePaymentStatus: accepted ? 'Verified' : 'Failed',
          onlineVerifiedAt: accepted ? now : null,
          onlineVerifiedBy: accepted ? { id: admin._id, name: admin.name } : null,
          paidAt: accepted ? now : null
        },
        $push: {
          codCollectionHistory: {
            collectorId: admin._id,
            collectorName: admin.name || 'Admin',
            collectorRole: admin.role,
            status: accepted ? 'Online Payment Accepted' : 'Online Payment Rejected',
            notes: `Transaction ID: ${reference}`,
            collectedAt: now
          }
        }
      },
      { returnDocument: 'after', runValidators: true }
    );
    if (!updated) {
      return res.status(409).json({ message: 'This payment changed during review. Refresh the order.' });
    }
    res.json({
      message: accepted ? 'Online payment marked as paid' : 'Online payment rejected. The collector can collect again.',
      paymentStatus: updated.paymentStatus
    });
  } catch (error) {
    console.error('Online collection review error:', error.name, error.code);
    res.status(500).json({ message: 'Could not review the online payment' });
  }
});

router.handleGetAssignedOrders = handleGetAssignedOrders;
router.recordCollection = recordCollection;

// @route   GET /api/cashcollectors
// @desc    Get all cash collectors (supports global multi-tenant aggregation & single-tenant)
// @access  Private
router.get('/', protect, async (req, res) => {
  try {
    const filter = {};
    if (req.query.type) filter.type = req.query.type;
    if (req.query.status) filter.status = req.query.status;

    if (!req.locationId) {
      const collectors = await aggregateGET('CashCollector', req, filter, ['driverId'], '-password', { createdAt: -1 });
      return res.json(collectors);
    }

    const CashCollectorModel = req.models?.CashCollector || CashCollector;
    const collectors = await CashCollectorModel.find(filter)
      .select('-password')
      .sort({ createdAt: -1 })
      .lean();
    res.json(collectors);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/cashcollectors/:id
// @desc    Get cash collector by ID
// @access  Private
router.get('/:id', protect, async (req, res) => {
  try {
    const { doc: collector } = await findCollectorAcrossTenants(req.params.id, req);
    if (!collector) {
      return res.status(404).json({ message: 'Cash collector not found' });
    }
    const obj = collector.toObject();
    delete obj.password;
    res.json(obj);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/cashcollectors
// @desc    Create a new cash collector
// @access  Private (Admin)
router.post('/', protect, async (req, res) => {
  try {
    const { name, phone, email, password, type, status, amount, description, locationId } = req.body;
    if (!name) {
      return res.status(400).json({ message: 'Name is required' });
    }

    const { Model: CashCollectorModel, locationId: resolvedLocId } = await resolveCollectorModel(req, locationId);

    if (email) {
      const existing = await CashCollectorModel.findOne({ email: email.trim() });
      if (existing) {
        return res.status(400).json({ message: 'A cash collector with this email already exists' });
      }
    }

    const collector = new CashCollectorModel({
      name: name.trim(),
      phone: phone || '',
      email: email ? email.trim() : undefined,
      password: password || undefined,
      type: type || 'Account',
      status: status || 'active',
      amount: amount !== undefined ? Number(amount) : 0,
      description: description || ''
    });

    const saved = await collector.save();
    const obj = saved.toObject();
    delete obj.password;
    if (resolvedLocId) obj.locationId = resolvedLocId;

    res.status(201).json(obj);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/cashcollectors/:id
// @desc    Update a cash collector
// @access  Private (Admin)
router.put('/:id', protect, async (req, res) => {
  try {
    const { doc: collector } = await findCollectorAcrossTenants(req.params.id, req);
    if (!collector) {
      return res.status(404).json({ message: 'Cash collector not found' });
    }

    const { name, phone, email, password, type, status, amount, description } = req.body;
    if (name !== undefined) collector.name = name;
    if (phone !== undefined) collector.phone = phone;
    if (email !== undefined) collector.email = email;
    if (password) collector.password = password;
    if (type !== undefined) collector.type = type;
    if (status !== undefined) collector.status = status;
    if (amount !== undefined) collector.amount = Number(amount);
    if (description !== undefined) collector.description = description;

    const updated = await collector.save();
    const obj = updated.toObject();
    delete obj.password;
    res.json(obj);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/cashcollectors/:id
// @desc    Delete a cash collector
// @access  Private (Admin)
router.delete('/:id', protect, async (req, res) => {
  try {
    const { Model, doc: collector } = await findCollectorAcrossTenants(req.params.id, req);
    if (!collector) {
      return res.status(404).json({ message: 'Cash collector not found' });
    }

    await Model.findByIdAndDelete(req.params.id);
    res.json({ message: 'Cash collector removed successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
