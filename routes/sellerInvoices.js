const express = require('express');
const router = express.Router();
const multer = require('multer');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { protect } = require('../middleware/auth');
const sendEmail = require('../utils/email');
const Order = require('../models/Order');
const SellerInvoice = require('../models/SellerInvoice');
const InvoiceImage = require('../models/InvoiceImage');
const Seller = require('../models/Seller');
const Admin = require('../models/Admin');
const { round2 } = require('../utils/pricing');
const { connectDBByLocation, getTenantConnections } = require('../utils/db_manager');
const { generateSellerInvoicePDF } = require('../utils/pdfInvoice');

// Configure multer to store files in memory as Buffer for MongoDB binary storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit per image
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];
    const ext = (file.originalname || '').split('.').pop()?.toLowerCase();
    const isAllowedExt = ['jpg', 'jpeg', 'png', 'webp', 'pdf'].includes(ext);

    if (allowedTypes.includes((file.mimetype || '').toLowerCase()) || isAllowedExt) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only JPG, JPEG, PNG, WEBP, and PDF files are allowed.'));
    }
  }
});

/**
 * Robust model resolver using req.models, req.tenantModels, or fallback to global imports
 */
const getModels = (req) => {
  return {
    Order: req.models?.Order || req.tenantModels?.Order || Order,
    SellerInvoice: req.models?.SellerInvoice || req.tenantModels?.SellerInvoice || SellerInvoice,
    InvoiceImage: req.models?.InvoiceImage || req.tenantModels?.InvoiceImage || InvoiceImage,
    Seller: req.models?.Seller || req.tenantModels?.Seller || Seller
  };
};

const getSellerOrderItems = (order, sellerId) => {
  if (!order || order.placedBySalesAssociate || order.salesAssociateId) return [];
  const sellerIdStr = sellerId.toString();
  return (order.items || []).filter(item => {
    const sellerIds = [item.seller?.sellerId, item.sellerId, item.productId?.sellerId];
    return sellerIds.some(itemSellerId => itemSellerId && itemSellerId.toString() === sellerIdStr);
  });
};

const getOrderDisplayId = (order) => {
  if (order.orderNumber) return String(order.orderNumber).padStart(5, '0');
  return order.orderId || order.orderRef || order._id.toString().slice(-6).toUpperCase();
};

/**
 * Universal helper to find an invoice across active DB, Global DB, and all Tenant DBs.
 * Returns { invoice, models, db }
 */
const findInvoiceAcrossAllDBs = async (id, req) => {
  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    return { invoice: null, models: getModels(req), db: req.db };
  }

  // 1. Check req.models first
  const currentModels = getModels(req);
  try {
    const inv = await currentModels.SellerInvoice.findById(id);
    if (inv) {
      return { invoice: inv, models: currentModels, db: req.db };
    }
  } catch (e) {}

  // 2. Check Global connection if different
  try {
    const globalInv = await SellerInvoice.findById(id);
    if (globalInv) {
      return {
        invoice: globalInv,
        models: {
          Order,
          SellerInvoice,
          InvoiceImage,
          Seller
        },
        db: mongoose.connection
      };
    }
  } catch (e) {}

  // 3. Search across all tenant connections
  try {
    const connections = getTenantConnections();
    for (const [dbName, tenantConn] of Object.entries(connections)) {
      try {
        const TenantInvoice = tenantConn.models?.SellerInvoice || tenantConn.model('SellerInvoice', SellerInvoice.schema);
        const inv = await TenantInvoice.findById(id);
        if (inv) {
          return {
            invoice: inv,
            models: {
              Order: tenantConn.models?.Order || tenantConn.model('Order', Order.schema),
              SellerInvoice: TenantInvoice,
              InvoiceImage: tenantConn.models?.InvoiceImage || tenantConn.model('InvoiceImage', InvoiceImage.schema),
              Seller: tenantConn.models?.Seller || tenantConn.model('Seller', Seller.schema)
            },
            db: tenantConn
          };
        }
      } catch (e) {}
    }
  } catch (err) {
    console.error('Error in findInvoiceAcrossAllDBs:', err);
  }

  return { invoice: null, models: currentModels, db: req.db };
};

// router.param('id') ensures req.targetInvoice is set if found anywhere
router.param('id', async (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: 'Invalid invoice ID' });
  }

  try {
    const { invoice, models, db } = await findInvoiceAcrossAllDBs(id, req);
    if (invoice) {
      req.models = { ...(req.models || {}), ...(models || {}) };
      if (db) req.db = db;
      req.targetInvoice = invoice;
    }
  } catch (error) {
    console.error('Error resolving invoice id param:', error);
  }
  next();
});

// Robust image protection middleware accepting Header Bearer or Query ?token=
const protectImage = async (req, res, next) => {
  try {
    let token = null;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.query.token) {
      token = req.query.token;
    }

    if (!token) {
      return res.status(401).json({ message: 'Authentication token required' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ message: 'Invalid token payload' });
    }

    // 1. Check Admin in Global DB (or Tenant DBs)
    let account = await Admin.findById(decoded.id).select('-password');
    if (!account && decoded.locationId) {
      try {
        const tenantConn = await connectDBByLocation(decoded.locationId, decoded.dbName);
        const TenantAdmin = tenantConn.models?.Admin || tenantConn.model('Admin', Admin.schema);
        account = await TenantAdmin.findById(decoded.id).select('-password');
      } catch (e) {}
    }
    if (!account) {
      const connections = getTenantConnections();
      for (const tenantConn of Object.values(connections)) {
        try {
          const TenantAdmin = tenantConn.models?.Admin || tenantConn.model('Admin', Admin.schema);
          account = await TenantAdmin.findById(decoded.id).select('-password');
          if (account) break;
        } catch (e) {}
      }
    }
    if (account) {
      req.admin = account;
      req.user = account;
      return next();
    }

    // 2. Check Seller in Global or Tenant DBs
    account = await Seller.findById(decoded.id).select('-password');
    if (!account && decoded.locationId) {
      try {
        const tenantConn = await connectDBByLocation(decoded.locationId, decoded.dbName);
        const TenantSeller = tenantConn.models?.Seller || tenantConn.model('Seller', Seller.schema);
        account = await TenantSeller.findById(decoded.id).select('-password');
      } catch (e) {}
    }

    if (!account) {
      const connections = getTenantConnections();
      for (const [dbName, tenantConn] of Object.entries(connections)) {
        try {
          const TenantSeller = tenantConn.models?.Seller || tenantConn.model('Seller', Seller.schema);
          account = await TenantSeller.findById(decoded.id).select('-password');
          if (account) break;
        } catch (e) {}
      }
    }

    if (account) {
      req.user = account;
      req.user.role = 'seller';
      return next();
    }

    return res.status(403).json({ message: 'Not authorized' });
  } catch (err) {
    console.error('protectImage auth error:', err.message);
    return res.status(401).json({ message: 'Invalid or expired authentication token' });
  }
};

// @route   GET /api/seller-invoices/next-number
// @desc    Get the current invoice sequence status for the logged-in seller
router.get('/next-number', protect, async (req, res) => {
  try {
    if (req.user?.role !== 'seller' && !req.admin) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    let sellerId = req.user?._id;
    if (req.admin && req.query.sellerId) {
      sellerId = req.query.sellerId;
    }

    if (!sellerId) {
      return res.status(400).json({ message: 'Seller ID is required' });
    }

    const { SellerInvoice: InvoiceModel } = getModels(req);
    if (!InvoiceModel) {
      return res.status(503).json({ message: 'Database service unavailable. Please check database connection.' });
    }

    const existingInvoices = await InvoiceModel.find({ sellerId })
      .select('invoiceNumber invoiceSequenceNumber createdAt')
      .sort({ createdAt: 1 })
      .lean();

    const usedNumbers = [];
    const usedNumericSequences = [];

    (existingInvoices || []).forEach(inv => {
      const numStr = (inv.invoiceNumber || '').toString().trim();
      if (numStr) usedNumbers.push(numStr);

      const match = numStr.match(/\d+/g);
      if (match) {
        const lastNum = parseInt(match[match.length - 1], 10);
        if (!isNaN(lastNum) && lastNum > 0) {
          usedNumericSequences.push(lastNum);
        }
      } else if (inv.invoiceSequenceNumber && inv.invoiceSequenceNumber > 0) {
        usedNumericSequences.push(inv.invoiceSequenceNumber);
      }
    });

    const maxNumeric = usedNumericSequences.length > 0 ? Math.max(...usedNumericSequences) : 0;
    const nextExpectedNumber = maxNumeric + 1;
    const nextInvoiceNumber = `INV-${String(nextExpectedNumber).padStart(5, '0')}`;

    res.json({
      totalInvoices: existingInvoices.length,
      lastInvoiceNumber: existingInvoices.length > 0 ? existingInvoices[existingInvoices.length - 1].invoiceNumber : null,
      maxSequentialNumber: maxNumeric,
      nextExpectedNumber,
      nextInvoiceNumber,
      usedNumbers
    });
  } catch (error) {
    console.error('Error fetching next invoice number:', error);
    if (error.name === 'MongoServerSelectionError' || error.name === 'MongooseServerSelectionError') {
      return res.status(503).json({ message: 'Database connection failed. Please try again in a moment.' });
    }
    res.status(500).json({ message: error.message || 'Internal server error' });
  }
});

// @route   GET /api/seller-invoices/orders
// @desc    Get orders belonging to the logged-in seller that are not invoiced
router.get('/orders', protect, async (req, res) => {
  try {
    if (req.user?.role !== 'seller') {
      return res.status(403).json({ message: 'Not authorized to view seller orders' });
    }

    const sellerId = req.user._id;
    const { Order: OrderModel, SellerInvoice: InvoiceModel } = getModels(req);
    const orders = await OrderModel.find({
      placedBySalesAssociate: { $ne: true },
      salesAssociateId: null
    })
      .select('_id orderNumber orderId orderRef createdAt userId items')
      .populate('userId', 'name businessName')
      .populate('items.productId', 'sellerId')
      .sort({ createdAt: -1 })
      .lean();

    const invoices = await InvoiceModel.find({ sellerId }).select('orders orderId').lean();
    const invoicedOrderIds = new Set();
    invoices.forEach(invoice => {
      if (invoice.orderId) invoicedOrderIds.add(invoice.orderId.toString());
      (invoice.orders || []).forEach(orderId => invoicedOrderIds.add(orderId.toString()));
    });

    const sellerOrders = orders
      .filter(order => getSellerOrderItems(order, sellerId).length > 0 && !invoicedOrderIds.has(order._id.toString()))
      .map(order => ({
        _id: order._id,
        orderNumber: order.orderNumber || null,
        displayId: getOrderDisplayId(order),
        createdAt: order.createdAt,
        customerName: order.userId?.businessName || order.userId?.name || 'Customer'
      }));

    res.json(sellerOrders);
  } catch (error) {
    console.error('Error fetching seller invoice orders:', error);
    res.status(500).json({ message: error.message || 'Internal server error' });
  }
});

/**
 * Helper to calculate un-invoiced orders and totals for a given seller and date range.
 */
const calculateSellerOrdersForRange = async ({ OrderModel, InvoiceModel, sellerId, seller, start, end }) => {
  const existingSellerInvoices = await InvoiceModel.find({
    sellerId: sellerId,
    status: { $nin: ['Cancelled', 'Rejected'] }
  }).select('orders invoiceNumber').lean();

  const alreadyInvoicedOrderIds = new Set();
  (existingSellerInvoices || []).forEach(inv => {
    (inv.orders || []).forEach(oId => {
      if (oId) alreadyInvoicedOrderIds.add(oId.toString());
    });
  });

  const orders = await OrderModel.find({
    placedBySalesAssociate: { $ne: true },
    salesAssociateId: null,
    orderStatus: { $in: ['Delivered', 'Partially Returned', 'Returned'] },
    createdAt: { $gte: start, $lte: end }
  }).populate('items.productId').populate('userId', 'name email phone role businessName');

  let totalAmount = 0;
  let totalCommission = 0;
  const orderIds = [];
  const validOrders = [];

  (orders || []).forEach(order => {
    if (alreadyInvoicedOrderIds.has(order._id.toString())) {
      return;
    }

    let sellerItemsInOrder = (order.items || []).filter(item => {
      const matchesSellerObj = item.seller && item.seller.sellerId && item.seller.sellerId.toString() === sellerId.toString();
      const matchesDirectSellerId = item.sellerId && item.sellerId.toString() === sellerId.toString();
      const matchesProductRef = item.productId && item.productId.sellerId && item.productId.sellerId.toString() === sellerId.toString();
      const matchesName = item.sellerName && seller.name && item.sellerName.toLowerCase() === seller.name.toLowerCase();
      const matchesStore = item.sellerName && seller.storeName && item.sellerName.toLowerCase() === seller.storeName.toLowerCase();
      const matchesBusiness = item.sellerName && seller.businessName && item.sellerName.toLowerCase() === seller.businessName.toLowerCase();
      const productMatchesName = item.product && item.product.sellerName && seller.name && item.product.sellerName.toLowerCase() === seller.name.toLowerCase();
      const productMatchesStore = item.product && item.product.sellerName && seller.storeName && item.product.sellerName.toLowerCase() === seller.storeName.toLowerCase();
      
      return matchesSellerObj || matchesDirectSellerId || matchesProductRef || matchesName || matchesStore || matchesBusiness || productMatchesName || productMatchesStore;
    });

    if (sellerItemsInOrder.length > 0) {
      orderIds.push(order._id);
      validOrders.push(order);
      sellerItemsInOrder.forEach(item => {
        if (item.returnStatus !== 'Returned to Seller') {
          const qty = Number(item.quantity) || 1;
          const itemCommission = Number(item.totalCommission) || ((Number(item.unitCommission) || 0) * qty) || 0;
          const itemSellerPrice = (Number(item.sellerUnitPrice) || Number(item.normalPrice) || Number(item.price) || 0) * qty;
          totalAmount += itemSellerPrice;
          totalCommission += itemCommission;
        }
      });
    }
  });

  return {
    orderIds,
    validOrders,
    totalAmount,
    totalCommission,
    allOrdersInRangeCount: (orders || []).length,
    alreadyInvoicedOrderCount: alreadyInvoicedOrderIds.size,
    existingInvoiceNumbers: (existingSellerInvoices || []).map(i => i.invoiceNumber).filter(Boolean)
  };
};

// @route   POST /api/seller-invoices/generate
// @desc    Generate a single order-linked invoice with optional images
router.post('/generate', protect, (req, res, next) => {
  upload.any()(req, res, (err) => {
    if (err) {
      return res.status(400).json({ message: err.message || 'Image upload error' });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (req.user?.role !== 'seller' && !req.admin) {
      return res.status(403).json({ message: 'Not authorized to generate invoices' });
    }

    const { startDate, endDate, orderId: reqOrderId } = req.body;
    let sellerId = req.user?._id;

    if (req.admin) {
      if (!req.body.sellerId) {
        return res.status(400).json({ message: 'sellerId is required when generating as admin' });
      }
      sellerId = req.body.sellerId;
    }

    if (!startDate || !endDate) {
      return res.status(400).json({ message: 'Start date and end date are required' });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      return res.status(400).json({ message: 'Start date and end date must be valid dates.' });
    }
    if (start > end) {
      return res.status(400).json({ message: 'Start date cannot be after end date.' });
    }
    if (req.user?.role === 'seller' && !reqOrderId) {
      return res.status(400).json({ message: 'Order ID is required.' });
    }

    const uploadedFiles = req.files || [];
    if (uploadedFiles.length > 5) {
      return res.status(400).json({ message: 'Maximum 5 images allowed per invoice.' });
    }

    const { Order: OrderModel, SellerInvoice: InvoiceModel, InvoiceImage: InvoiceImageModel, Seller: SellerModel } = getModels(req);

    const seller = await SellerModel.findById(sellerId);
    if (!seller) {
      return res.status(404).json({ message: 'Seller not found' });
    }

    end.setHours(23, 59, 59, 999);

    let trimmedInvoiceNumber = '';
    let numericInvoiceNumber = 1;
    let finalOrderIds = [];
    let finalOrders = [];
    let finalTotalAmount = 0;
    let finalTotalCommission = 0;
    let targetOrder = null;

    if (reqOrderId) {
      if (!mongoose.Types.ObjectId.isValid(reqOrderId)) {
        return res.status(400).json({ message: 'A valid Order ID is required.' });
      }

      targetOrder = await OrderModel.findById(reqOrderId)
        .populate('userId', 'name email phone role businessName')
        .populate('items.productId');
      if (!targetOrder) {
        return res.status(404).json({ message: 'Selected Order was not found in the database.' });
      }

      // 2. Validate that the order belongs to this seller
      const sellerItemsInOrder = getSellerOrderItems(targetOrder, sellerId);

      if (sellerItemsInOrder.length === 0) {
        return res.status(403).json({ message: 'This order does not belong to your seller account.' });
      }

      const humanOrderId = getOrderDisplayId(targetOrder);

      const duplicate = await InvoiceModel.findOne({
        sellerId: sellerId,
        $or: [
          { orders: targetOrder._id },
          { orderId: targetOrder._id }
        ]
      });

      if (duplicate) {
        return res.status(400).json({ 
          message: `An invoice (${duplicate.invoiceNumber}) has already been generated for order #${humanOrderId}. Duplicate invoices for the same order are not allowed.` 
        });
      }

      const allSellerInvoices = await InvoiceModel.find({ sellerId }).select('invoiceNumber invoiceSequenceNumber').lean();
      const usedNumericSequences = [];
      const usedNumbers = new Set();
      (allSellerInvoices || []).forEach(inv => {
        const numStr = (inv.invoiceNumber || '').toString().trim();
        if (numStr) usedNumbers.add(numStr.toUpperCase());
        const match = numStr.match(/\d+/g);
        if (match) {
          const lastNum = parseInt(match[match.length - 1], 10);
          if (!isNaN(lastNum) && lastNum > 0) usedNumericSequences.push(lastNum);
        }
        if (inv.invoiceSequenceNumber && inv.invoiceSequenceNumber > 0) {
          usedNumericSequences.push(inv.invoiceSequenceNumber);
        }
      });

      const maxNumeric = usedNumericSequences.length > 0 ? Math.max(...usedNumericSequences) : 0;
      const nextExpectedNumber = maxNumeric + 1;

      const rawInvoiceNumber = req.body.invoiceNumber;
      if (rawInvoiceNumber && rawInvoiceNumber.toString().trim()) {
        trimmedInvoiceNumber = rawInvoiceNumber.toString().trim();
        const p = parseInt(trimmedInvoiceNumber.replace(/\D/g, ''), 10);
        numericInvoiceNumber = !isNaN(p) && p > 0 ? p : nextExpectedNumber;
      } else {
        trimmedInvoiceNumber = `INV-${String(nextExpectedNumber).padStart(5, '0')}`;
        numericInvoiceNumber = nextExpectedNumber;
      }

      const duplicateInvoiceNum = await InvoiceModel.findOne({
        sellerId: sellerId,
        invoiceNumber: trimmedInvoiceNumber,
        status: { $nin: ['Cancelled', 'Rejected'] }
      });

      if (duplicateInvoiceNum) {
        return res.status(400).json({ 
          message: `Invoice number "${trimmedInvoiceNumber}" has already been used for this seller. Please provide a different invoice number.` 
        });
      }

      sellerItemsInOrder.forEach(item => {
        if (item.returnStatus !== 'Returned to Seller') {
          const qty = Number(item.quantity) || 1;
          const itemCommission = Number(item.totalCommission) || ((Number(item.unitCommission) || 0) * qty) || 0;
          const itemSellerPrice = (Number(item.sellerUnitPrice) || Number(item.normalPrice) || Number(item.price) || 0) * qty;
          finalTotalAmount += itemSellerPrice;
          finalTotalCommission += itemCommission;
        }
      });

      finalOrderIds = [targetOrder._id];
      finalOrders = [targetOrder];
    } else {
      // Date-range based generation (e.g. from Admin Payments settlement)
      const rawInvoiceNumber = req.body.invoiceNumber;
      const allSellerInvoices = await InvoiceModel.find({ sellerId }).select('invoiceNumber invoiceSequenceNumber').lean();
      const usedNumericSequences = [];
      (allSellerInvoices || []).forEach(inv => {
        const numStr = (inv.invoiceNumber || '').toString().trim();
        const p = parseInt(numStr, 10);
        if (/^\d+$/.test(numStr) && !isNaN(p) && p > 0) {
          usedNumericSequences.push(p);
        } else if (inv.invoiceSequenceNumber && inv.invoiceSequenceNumber > 0) {
          usedNumericSequences.push(inv.invoiceSequenceNumber);
        }
      });

      const maxNumeric = usedNumericSequences.length > 0 ? Math.max(...usedNumericSequences) : 0;
      const nextExpectedNumber = maxNumeric + 1;

      trimmedInvoiceNumber = rawInvoiceNumber ? rawInvoiceNumber.toString().trim() : '';
      if (!trimmedInvoiceNumber) {
        trimmedInvoiceNumber = String(nextExpectedNumber);
        numericInvoiceNumber = nextExpectedNumber;
      } else if (/^\d+$/.test(trimmedInvoiceNumber)) {
        numericInvoiceNumber = parseInt(trimmedInvoiceNumber, 10);
        if (numericInvoiceNumber <= 0) {
          return res.status(400).json({ message: 'Invoice number must be greater than 0.' });
        }
      } else {
        numericInvoiceNumber = nextExpectedNumber;
      }

      const duplicate = await InvoiceModel.findOne({
        sellerId: sellerId,
        invoiceNumber: trimmedInvoiceNumber,
        status: { $nin: ['Cancelled', 'Rejected'] }
      });

      if (duplicate) {
        return res.status(400).json({ 
          message: `Invoice number "${trimmedInvoiceNumber}" has already been used for this seller. Duplicate invoice numbers are not allowed.` 
        });
      }

      const rangeResult = await calculateSellerOrdersForRange({ OrderModel, InvoiceModel, sellerId, seller, start, end });
      finalOrderIds = rangeResult.orderIds;
      finalOrders = rangeResult.validOrders;
      finalTotalAmount = rangeResult.totalAmount;
      finalTotalCommission = rangeResult.totalCommission;

      if (finalOrderIds.length === 0) {
        const allOrdersInRange = await OrderModel.find({
          placedBySalesAssociate: { $ne: true },
          salesAssociateId: null,
          orderStatus: { $in: ['Delivered', 'Partially Returned', 'Returned'] },
          createdAt: { $gte: start, $lte: end }
        }).populate('items.productId');

        (allOrdersInRange || []).forEach(order => {
          let sellerItemsInOrder = (order.items || []).filter(item => {
            const matchesSellerObj = item.seller && item.seller.sellerId && item.seller.sellerId.toString() === sellerId.toString();
            const matchesDirectSellerId = item.sellerId && item.sellerId.toString() === sellerId.toString();
            const matchesProductRef = item.productId && item.productId.sellerId && item.productId.sellerId.toString() === sellerId.toString();
            const matchesName = item.sellerName && seller.name && item.sellerName.toLowerCase() === seller.name.toLowerCase();
            return matchesSellerObj || matchesDirectSellerId || matchesProductRef || matchesName;
          });
          if (sellerItemsInOrder.length > 0) {
            finalOrderIds.push(order._id);
            finalOrders.push(order);
            sellerItemsInOrder.forEach(item => {
              if (item.returnStatus !== 'Returned to Seller') {
                const qty = Number(item.quantity) || 1;
                const itemCommission = Number(item.totalCommission) || ((Number(item.unitCommission) || 0) * qty) || 0;
                const itemSellerPrice = (Number(item.sellerUnitPrice) || Number(item.normalPrice) || Number(item.price) || 0) * qty;
                finalTotalAmount += itemSellerPrice;
                finalTotalCommission += itemCommission;
              }
            });
          }
        });
      }
    }

    const { generateSeparateInvoices } = req.body;
    if (req.admin && generateSeparateInvoices && finalOrders.length > 0) {
      const createdInvoices = [];
      for (const ord of finalOrders) {
        const humanOrderId = ord.orderNumber 
          ? String(ord.orderNumber).padStart(5, '0') 
          : (ord.orderId || ord._id.toString().slice(-6).toUpperCase());
        const trimmedInvoiceNum = humanOrderId;
        const exists = await InvoiceModel.findOne({
          sellerId,
          $or: [{ orders: ord._id }, { orderId: ord._id }, { invoiceNumber: trimmedInvoiceNum }],
          status: { $nin: ['Cancelled', 'Rejected'] }
        });
        if (!exists) {
          let ordAmount = 0;
          let ordCommission = 0;
          (ord.items || []).forEach(it => {
            const qty = Number(it.quantity) || 1;
            const itemCommission = Number(it.totalCommission) || ((Number(it.unitCommission) || 0) * qty) || 0;
            const itemSellerPrice = (Number(it.sellerUnitPrice) || Number(it.normalPrice) || Number(it.price) || 0) * qty;
            ordAmount += itemSellerPrice;
            ordCommission += itemCommission;
          });
          const newSepInvoice = await InvoiceModel.create({
            sellerId,
            sellerName: seller.businessName || seller.storeName || seller.name,
            invoiceNumber: trimmedInvoiceNum,
            invoiceSequenceNumber: ord.orderNumber || 1,
            startDate: ord.createdAt,
            endDate: ord.deliveredAt || ord.createdAt,
            totalAmount: round2(ordAmount),
            totalCommission: round2(ordCommission),
            netAmount: round2(ordAmount),
            orderCount: 1,
            orders: [ord._id],
            orderId: ord._id,
            orderNumber: ord.orderNumber || null,
            orderRef: ord.orderRef || null,
            status: 'Pending',
            hasInvoiceImage: false,
            imageIds: [],
            generatedBy: req.user ? req.user._id : sellerId
          });
          createdInvoices.push(newSepInvoice);
        }
      }
      return res.status(201).json({
        message: `Successfully generated ${createdInvoices.length} separate invoice(s)!`,
        invoices: createdInvoices,
        invoiceCount: createdInvoices.length
      });
    }

    const roundedTotalAmount = round2(finalTotalAmount);
    const roundedTotalCommission = round2(finalTotalCommission);
    const roundedNetAmount = round2(finalTotalAmount);

    // Create Invoice Record linked directly to the selected order or date range
    const newInvoice = new InvoiceModel({
      sellerId: sellerId,
      sellerName: seller.businessName || seller.storeName || seller.name,
      invoiceNumber: trimmedInvoiceNumber,
      invoiceSequenceNumber: numericInvoiceNumber,
      startDate: start,
      endDate: end,
      totalAmount: roundedTotalAmount,
      totalCommission: roundedTotalCommission,
      netAmount: roundedNetAmount,
      orderCount: targetOrder ? 1 : finalOrderIds.length,
      orders: targetOrder ? [targetOrder._id] : finalOrderIds,
      orderId: targetOrder ? targetOrder._id : (finalOrderIds.length === 1 ? finalOrderIds[0] : null),
      orderNumber: targetOrder ? (targetOrder.orderNumber || null) : null,
      orderRef: targetOrder ? (targetOrder.orderRef || null) : null,
      status: 'Pending',
      hasInvoiceImage: uploadedFiles.length > 0,
      imageIds: [],
      generatedBy: req.user ? req.user._id : sellerId
    });

    try {
      await newInvoice.save();
    } catch (error) {
      if (targetOrder && error.code === 11000) {
        return res.status(400).json({
          message: `An invoice for order #${getOrderDisplayId(targetOrder)} has already been generated. Duplicate invoices for the same order are not allowed.`
        });
      }
      throw error;
    }

    // Store raw binary images in MongoDB
    const savedImageDocs = [];
    for (let i = 0; i < uploadedFiles.length; i++) {
      const file = uploadedFiles[i];
      const filename = `${trimmedInvoiceNumber}_${Date.now()}_${i + 1}_${file.originalname}`;
      
      const imageDoc = new InvoiceImageModel({
        invoiceId: newInvoice._id,
        sellerId: sellerId,
        filename: filename,
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        fileSize: file.size,
        data: file.buffer,
        imageData: file.buffer
      });
      await imageDoc.save();
      savedImageDocs.push(imageDoc);
      newInvoice.imageIds.push(imageDoc._id);
    }

    if (uploadedFiles.length > 0) {
      const firstFile = uploadedFiles[0];
      newInvoice.invoiceImage = {
        data: firstFile.buffer,
        contentType: firstFile.mimetype,
        fileName: `${trimmedInvoiceNumber}_${Date.now()}_${firstFile.originalname}`,
        size: firstFile.size
      };
      newInvoice.imageMetadata = {
        filename: newInvoice.invoiceImage.fileName,
        originalName: firstFile.originalname,
        mimeType: firstFile.mimetype,
        size: firstFile.size
      };
    }

    await newInvoice.save();

    // Generate PDF & Email Admin in background
    try {
      const pdfOrders = targetOrder ? [targetOrder] : finalOrders;
      const pdfBuffer = await generateSellerInvoicePDF({
        invoice: newInvoice,
        seller,
        orders: pdfOrders,
        images: savedImageDocs.map(img => ({
          data: img.data || img.imageData,
          mimeType: img.mimeType,
          filename: img.originalName || img.filename
        }))
      });

      const orderIdentifierStr = targetOrder
        ? (targetOrder.orderNumber ? String(targetOrder.orderNumber).padStart(5, '0') : (targetOrder.orderId || targetOrder._id.toString().slice(-6).toUpperCase()))
        : `${finalOrderIds.length} Order(s)`;

      const adminEmail = process.env.EMAIL_USER;
      sendEmail({
        to: adminEmail,
        subject: `New Seller Invoice: ${seller.businessName || seller.name}`,
        html: `
          <h3>New Invoice Generated</h3>
          <p><strong>Seller:</strong> ${seller.businessName || seller.name}</p>
          <p><strong>Number of Invoice:</strong> ${trimmedInvoiceNumber}</p>
          <p><strong>Date Range:</strong> ${start.toDateString()} to ${end.toDateString()}</p>
          <p><strong>Total Amount:</strong> ₹${roundedTotalAmount}</p>
          <p><strong>Total Commission:</strong> ₹${roundedTotalCommission}</p>
          <p><strong>Net Payable:</strong> ₹${roundedNetAmount}</p>
          <p><strong>S.No / Order(s):</strong> #${orderIdentifierStr}</p>
          <p><strong>Attached Files:</strong> ${uploadedFiles.length} file(s)</p>
        `,
        attachments: [
          {
            filename: `Invoice_${(seller.businessName || seller.name || 'Seller').replace(/\s+/g, '_')}_${trimmedInvoiceNumber}.pdf`,
            content: pdfBuffer,
            contentType: 'application/pdf'
          }
        ]
      }).catch(e => console.error('Error emailing invoice:', e.message));
    } catch (pdfErr) {
      console.error('Error generating initial PDF for email:', pdfErr.message);
    }

    const invoiceResp = newInvoice.toObject();
    if (invoiceResp.invoiceImage) {
      delete invoiceResp.invoiceImage.data;
    }
    invoiceResp.imageCount = savedImageDocs.length;
    invoiceResp.images = savedImageDocs.map(doc => ({
      _id: doc._id,
      filename: doc.filename,
      originalName: doc.originalName,
      mimeType: doc.mimeType,
      size: doc.fileSize || doc.size
    }));

    res.status(201).json(invoiceResp);
  } catch (error) {
    console.error('Error generating invoice:', error);
    if (error.name === 'MongoServerSelectionError' || error.name === 'MongooseServerSelectionError') {
      return res.status(503).json({ message: 'Database connection failed. Please try again in a moment.' });
    }
    res.status(500).json({ message: error.message || 'Internal server error' });
  }
});

// @route   POST /api/seller-invoices/generate-batch
// @desc    Generate multiple invoices in a single transaction/operation
router.post('/generate-batch', protect, (req, res, next) => {
  upload.any()(req, res, (err) => {
    if (err) {
      return res.status(400).json({ message: err.message || 'Image upload error' });
    }
    next();
  });
}, async (req, res) => {
  try {
    if (req.user?.role !== 'seller' && !req.admin) {
      return res.status(403).json({ message: 'Not authorized to generate invoices' });
    }

    let sellerId = req.user?._id;
    if (req.admin && req.body.sellerId) {
      sellerId = req.body.sellerId;
    }

    if (!sellerId) {
      return res.status(400).json({ message: 'Seller ID is required' });
    }

    const { Order: OrderModel, SellerInvoice: InvoiceModel, InvoiceImage: InvoiceImageModel, Seller: SellerModel } = getModels(req);

    const seller = await SellerModel.findById(sellerId);
    if (!seller) {
      return res.status(404).json({ message: 'Seller not found' });
    }

    let invoicesMetadata = [];
    try {
      invoicesMetadata = typeof req.body.invoices === 'string' 
        ? JSON.parse(req.body.invoices) 
        : (req.body.invoices || []);
    } catch (e) {
      return res.status(400).json({ message: 'Invalid invoices JSON structure' });
    }

    if (!Array.isArray(invoicesMetadata) || invoicesMetadata.length === 0) {
      return res.status(400).json({ message: 'At least one invoice entry is required.' });
    }

    const uploadedFiles = req.files || [];

    const filesByInvoiceIndex = {};
    uploadedFiles.forEach(file => {
      const match = file.fieldname.match(/invoice_(\d+)_image/);
      if (match) {
        const invIdx = parseInt(match[1], 10);
        if (!filesByInvoiceIndex[invIdx]) filesByInvoiceIndex[invIdx] = [];
        filesByInvoiceIndex[invIdx].push(file);
      }
    });

    const existingInvoices = await InvoiceModel.find({ sellerId })
      .select('invoiceNumber invoiceSequenceNumber')
      .lean();
    const usedNumericSequences = [];
    const usedNumbers = new Set();
    (existingInvoices || []).forEach(inv => {
      const numStr = (inv.invoiceNumber || '').toString().trim();
      if (numStr) usedNumbers.add(numStr.toUpperCase());
      const match = numStr.match(/\d+/g);
      if (match) {
        const lastNum = parseInt(match[match.length - 1], 10);
        if (!isNaN(lastNum) && lastNum > 0) usedNumericSequences.push(lastNum);
      }
      if (inv.invoiceSequenceNumber && inv.invoiceSequenceNumber > 0) {
        usedNumericSequences.push(inv.invoiceSequenceNumber);
      }
    });

    let currentMaxSeq = usedNumericSequences.length > 0 ? Math.max(...usedNumericSequences) : 0;
    const batchNumbers = new Set();
    const batchOrderIds = new Set();
    for (let i = 0; i < invoicesMetadata.length; i++) {
      const item = invoicesMetadata[i];
      const reqOrderId = item.orderId || item.orderNumber || null;
      const manualSerial = (item.serialNumber ?? item.sNo ?? item.sno ?? '').toString().trim();
      const isManualEntry = Boolean(item.isManual || (!reqOrderId && manualSerial));

      if (!reqOrderId && !manualSerial) {
        return res.status(400).json({ message: `Entry #${i + 1}: Please enter S.No.` });
      }

      const hasStart = item.startDate !== undefined && item.startDate !== null && String(item.startDate).trim() !== '';
      const hasEnd = item.endDate !== undefined && item.endDate !== null && String(item.endDate).trim() !== '';
      const start = hasStart ? new Date(item.startDate) : null;
      const end = hasEnd ? new Date(item.endDate) : null;

      if (!isManualEntry) {
        if (!hasStart || !hasEnd || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
          return res.status(400).json({ message: `Entry #${i + 1} must have valid Start Date and End Date values.` });
        }
        if (start > end) {
          return res.status(400).json({ message: `Entry #${i + 1} Start Date cannot be after End Date.` });
        }
      } else {
        if (hasStart && Number.isNaN(start.getTime())) {
          return res.status(400).json({ message: `Entry #${i + 1} Start Date is invalid.` });
        }
        if (hasEnd && Number.isNaN(end.getTime())) {
          return res.status(400).json({ message: `Entry #${i + 1} End Date is invalid.` });
        }
        if (start && end && start > end) {
          return res.status(400).json({ message: `Entry #${i + 1} Start Date cannot be after End Date.` });
        }
      }

      if (reqOrderId) {
        const isObjectId = mongoose.Types.ObjectId.isValid(reqOrderId);
        if (req.user?.role === 'seller' && !isObjectId) {
          return res.status(400).json({ message: `Entry #${i + 1} must use a valid Order ID.` });
        }
        const parsedOrderNum = parseInt(reqOrderId, 10);
        const orderQuery = {
          $or: [
            ...(isObjectId ? [{ _id: reqOrderId }] : []),
            ...(Number.isInteger(parsedOrderNum) ? [{ orderNumber: parsedOrderNum }] : []),
            { orderId: reqOrderId },
            { orderRef: reqOrderId }
          ]
        };

        const targetOrderQuery = req.user?.role === 'seller'
          ? OrderModel.findById(reqOrderId)
          : OrderModel.findOne(orderQuery);
        const targetOrder = await targetOrderQuery
          .populate('userId', 'name email phone role businessName')
          .populate('items.productId');
        if (!targetOrder) {
          return res.status(404).json({ message: `Order for entry #${i + 1} was not found.` });
        }

        // Check seller ownership
        const sellerItems = getSellerOrderItems(targetOrder, sellerId);

        if (sellerItems.length === 0) {
          return res.status(403).json({ message: `Order #${reqOrderId} does not belong to this seller.` });
        }

        if (batchOrderIds.has(targetOrder._id.toString())) {
          return res.status(400).json({ message: `Order #${getOrderDisplayId(targetOrder)} is selected more than once.` });
        }
        batchOrderIds.add(targetOrder._id.toString());
      } else if (!item.invoiceNumber || !item.invoiceNumber.toString().trim()) {
        return res.status(400).json({ message: `Entry #${i + 1}: Please enter Number of Invoice.` });
      }

      const itemFiles = filesByInvoiceIndex[i] || [];
      if (isManualEntry && itemFiles.length === 0) {
        return res.status(400).json({ message: `Entry #${i + 1}: Please upload at least 1 invoice file.` });
      }
      if (itemFiles.length > 5) {
        return res.status(400).json({ message: `Entry #${i + 1} exceeds the maximum of 5 files.` });
      }

      let assignedInvNum = '';
      let assignedSeq = 0;
      if (item.invoiceNumber && item.invoiceNumber.toString().trim()) {
        assignedInvNum = item.invoiceNumber.toString().trim();
        const p = parseInt(assignedInvNum.replace(/\D/g, ''), 10);
        assignedSeq = !isNaN(p) && p > 0 ? p : (currentMaxSeq + 1);
        if (usedNumbers.has(assignedInvNum.toUpperCase()) || batchNumbers.has(assignedInvNum.toUpperCase())) {
          return res.status(400).json({ message: `Invoice number "${assignedInvNum}" is already used or duplicate in this batch.` });
        }
      } else {
        currentMaxSeq += 1;
        assignedSeq = currentMaxSeq;
        assignedInvNum = `INV-${String(currentMaxSeq).padStart(5, '0')}`;
        while (usedNumbers.has(assignedInvNum.toUpperCase()) || batchNumbers.has(assignedInvNum.toUpperCase())) {
          currentMaxSeq += 1;
          assignedSeq = currentMaxSeq;
          assignedInvNum = `INV-${String(currentMaxSeq).padStart(5, '0')}`;
        }
      }

      batchNumbers.add(assignedInvNum.toUpperCase());
      item._computedInvoiceNumber = assignedInvNum;
      item._computedSequenceNumber = assignedSeq;
      item._manualSerial = manualSerial || null;
      item._isManualEntry = isManualEntry;
      item._parsedStart = start;
      item._parsedEnd = end;
      if (item.totalAmount !== undefined && item.totalAmount !== null && String(item.totalAmount).trim() !== '') {
        const parsedAmount = Number(item.totalAmount);
        if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
          return res.status(400).json({ message: `Entry #${i + 1}: Invoice amount must be a valid non-negative number.` });
        }
        item._manualTotalAmount = parsedAmount;
      } else {
        item._manualTotalAmount = null;
      }
    }

    const selectedOrderIds = Array.from(batchOrderIds);
    if (selectedOrderIds.length > 0) {
      const existingDuplicates = await InvoiceModel.find({
        sellerId,
        $or: [
          { orderId: { $in: selectedOrderIds } },
          { orders: { $in: selectedOrderIds } }
        ]
      }).select('invoiceNumber orderNumber orderRef');

      if (existingDuplicates && existingDuplicates.length > 0) {
        const dupList = existingDuplicates.map(d => `Invoice #${d.invoiceNumber}`).join(', ');
        return res.status(400).json({ 
          message: `An invoice has already been generated for order(s) (${dupList}). Duplicate invoices are not allowed.` 
        });
      }
    }

    const createdInvoices = [];

    for (let i = 0; i < invoicesMetadata.length; i++) {
      const item = invoicesMetadata[i];
      const reqOrderId = item.orderId || item.orderNumber || null;

      const trimmedInvNum = item._computedInvoiceNumber;
      const numSeq = item._computedSequenceNumber;

      const start = item._parsedStart || null;
      const end = item._parsedEnd || null;
      if (end) end.setHours(23, 59, 59, 999);

      const itemFiles = filesByInvoiceIndex[i] || [];

      let finalTotalAmount = 0;
      let finalTotalCommission = 0;
      let orderIdsForInvoice = [];
      let ordersListForPdf = [];
      let singleOrderId = null;
      let singleOrderNumber = null;
      let singleOrderRef = null;

      if (reqOrderId) {
        const isObjectId = mongoose.Types.ObjectId.isValid(reqOrderId);
        const parsedOrderNum = parseInt(reqOrderId, 10);
        const orderQuery = {
          $or: [
            ...(isObjectId ? [{ _id: reqOrderId }] : []),
            ...(Number.isInteger(parsedOrderNum) ? [{ orderNumber: parsedOrderNum }] : []),
            { orderId: reqOrderId },
            { orderRef: reqOrderId }
          ]
        };

        const targetOrderQuery = req.user?.role === 'seller'
          ? OrderModel.findById(reqOrderId)
          : OrderModel.findOne(orderQuery);
        const targetOrder = await targetOrderQuery
          .populate('userId', 'name email phone role businessName')
          .populate('items.productId');
        const sellerItems = getSellerOrderItems(targetOrder, sellerId);

        sellerItems.forEach(it => {
          if (it.returnStatus !== 'Returned to Seller') {
            const qty = Number(it.quantity) || 1;
            const itemCommission = Number(it.totalCommission) || ((Number(it.unitCommission) || 0) * qty) || 0;
            const itemSellerPrice = (Number(it.sellerUnitPrice) || Number(it.normalPrice) || Number(it.price) || 0) * qty;
            finalTotalAmount += itemSellerPrice;
            finalTotalCommission += itemCommission;
          }
        });
        orderIdsForInvoice = [targetOrder._id];
        ordersListForPdf = [targetOrder];
        singleOrderId = targetOrder._id;
        singleOrderNumber = targetOrder.orderNumber || null;
        singleOrderRef = targetOrder.orderRef || null;
      } else if (start && end) {
        const rangeResult = await calculateSellerOrdersForRange({ OrderModel, InvoiceModel, sellerId, seller, start, end });
        orderIdsForInvoice = rangeResult.orderIds;
        ordersListForPdf = rangeResult.validOrders;
        finalTotalAmount = item._manualTotalAmount !== null ? item._manualTotalAmount : rangeResult.totalAmount;
        finalTotalCommission = rangeResult.totalCommission;
        if (rangeResult.validOrders.length === 1) {
          singleOrderId = rangeResult.validOrders[0]._id;
          singleOrderNumber = rangeResult.validOrders[0].orderNumber || null;
          singleOrderRef = rangeResult.validOrders[0].orderRef || null;
        }
      } else if (item._manualTotalAmount !== null) {
        finalTotalAmount = item._manualTotalAmount;
      }

      const roundedTotalAmount = round2(finalTotalAmount);
      const roundedTotalCommission = round2(finalTotalCommission);
      const roundedNetAmount = round2(finalTotalAmount);

      const newInvoice = new InvoiceModel({
        sellerId: sellerId,
        sellerName: seller.businessName || seller.storeName || seller.name,
        invoiceNumber: trimmedInvNum,
        serialNumber: item._manualSerial || null,
        isManual: Boolean(item._isManualEntry),
        invoiceSequenceNumber: numSeq,
        startDate: start,
        endDate: end,
        totalAmount: roundedTotalAmount,
        totalCommission: roundedTotalCommission,
        netAmount: roundedNetAmount,
        orderCount: orderIdsForInvoice.length,
        orders: orderIdsForInvoice,
        orderId: singleOrderId,
        orderNumber: singleOrderNumber,
        orderRef: singleOrderRef,
        status: 'Pending',
        hasInvoiceImage: itemFiles.length > 0,
        imageIds: [],
        generatedBy: req.user ? req.user._id : sellerId
      });

      await newInvoice.save();

      const savedDocs = [];
      for (let fIdx = 0; fIdx < itemFiles.length; fIdx++) {
        const file = itemFiles[fIdx];
        const filename = `${trimmedInvNum}_${Date.now()}_${fIdx + 1}_${file.originalname}`;
        const imageDoc = new InvoiceImageModel({
          invoiceId: newInvoice._id,
          sellerId: sellerId,
          filename: filename,
          originalName: file.originalname,
          mimeType: file.mimetype,
          size: file.size,
          fileSize: file.size,
          data: file.buffer,
          imageData: file.buffer
        });
        await imageDoc.save();
        savedDocs.push(imageDoc);
        newInvoice.imageIds.push(imageDoc._id);
      }

      if (itemFiles.length > 0) {
        newInvoice.invoiceImage = {
          data: itemFiles[0].buffer,
          contentType: itemFiles[0].mimetype,
          fileName: `${trimmedInvNum}_${Date.now()}_${itemFiles[0].originalname}`,
          size: itemFiles[0].size
        };
        newInvoice.imageMetadata = {
          filename: newInvoice.invoiceImage.fileName,
          originalName: itemFiles[0].originalname,
          mimeType: itemFiles[0].mimetype,
          size: itemFiles[0].size
        };
      }

      await newInvoice.save();

      try {
        const pdfBuffer = await generateSellerInvoicePDF({
          invoice: newInvoice,
          seller,
          orders: ordersListForPdf,
          images: savedDocs.map(img => ({
            data: img.data || img.imageData,
            mimeType: img.mimeType,
            filename: img.originalName || img.filename
          }))
        });

        const adminEmail = process.env.EMAIL_USER;
        sendEmail({
          to: adminEmail,
          subject: `New Seller Invoice: ${seller.businessName || seller.name} (#${trimmedInvNum})`,
          html: `
            <h3>New Invoice Generated (Batch)</h3>
            <p><strong>Seller:</strong> ${seller.businessName || seller.name}</p>
            <p><strong>Invoice Number:</strong> ${trimmedInvNum}</p>
            <p><strong>Date Range:</strong> ${start && end ? `${start.toDateString()} to ${end.toDateString()}` : '—'}</p>
            <p><strong>Net Payable:</strong> ₹${roundedNetAmount}</p>
            <p><strong>Total Orders:</strong> ${orderIdsForInvoice.length}</p>
            <p><strong>Attached Files:</strong> ${itemFiles.length} file(s)</p>
          `,
          attachments: [
            {
              filename: `Invoice_${(seller.businessName || seller.name || 'Seller').replace(/\s+/g, '_')}_${trimmedInvNum}.pdf`,
              content: pdfBuffer,
              contentType: 'application/pdf'
            }
          ]
        }).catch(e => console.error('Error emailing batch invoice:', e.message));
      } catch (pdfErr) {
        console.error('Error generating batch PDF:', pdfErr.message);
      }

      const invObj = newInvoice.toObject();
      if (invObj.invoiceImage) delete invObj.invoiceImage.data;
      invObj.imageCount = savedDocs.length;
      invObj.images = savedDocs.map(d => ({
        _id: d._id,
        filename: d.filename,
        originalName: d.originalName,
        mimeType: d.mimeType,
        fileType: d.mimeType,
        size: d.fileSize || d.size,
        fileUrl: `/api/seller-invoices/${newInvoice._id}/images/${d._id}`
      }));
      createdInvoices.push(invObj);
    }

    res.status(201).json({
      message: `Successfully generated ${createdInvoices.length} invoice(s)`,
      invoices: createdInvoices
    });
  } catch (error) {
    console.error('Error generating batch invoices:', error);
    if (error.code === 11000) {
      return res.status(409).json({
        message: 'An invoice for one or more selected orders has already been generated.'
      });
    }
    res.status(500).json({ message: error.message || 'Internal server error' });
  }
});

// @route   GET /api/seller-invoices/:id/images
// @desc    List all images uploaded for this invoice
router.get('/:id/images', protect, async (req, res) => {
  try {
    const { invoice, models } = req.targetInvoice 
      ? { invoice: req.targetInvoice, models: req.models }
      : await findInvoiceAcrossAllDBs(req.params.id, req);

    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });

    const sellerIdStr = invoice.sellerId ? (invoice.sellerId._id ? invoice.sellerId._id.toString() : invoice.sellerId.toString()) : '';
    const isOwner = req.user && req.user._id && req.user._id.toString() === sellerIdStr;
    if (!isOwner && !req.admin) {
      return res.status(403).json({ message: 'Not authorized to view images for this invoice' });
    }

    const InvoiceImageModel = models.InvoiceImage || InvoiceImage;
    const images = await InvoiceImageModel.find({ invoiceId: invoice._id })
      .select('-data -imageData')
      .sort({ createdAt: 1 })
      .lean();

    if ((!images || images.length === 0) && (invoice.hasInvoiceImage || invoice.invoiceImage)) {
      return res.json([{
        _id: 'legacy',
        invoiceId: invoice._id,
        filename: invoice.invoiceImage?.fileName || invoice.imageMetadata?.filename || 'invoice-image.jpg',
        originalName: invoice.imageMetadata?.originalName || 'invoice-image.jpg',
        mimeType: invoice.invoiceImage?.contentType || invoice.imageMetadata?.mimeType || 'image/jpeg',
        size: invoice.invoiceImage?.size || invoice.imageMetadata?.size || 0
      }]);
    }

    res.json((images || []).map(img => ({
      ...img,
      fileType: img.mimeType,
      fileUrl: `/api/seller-invoices/${invoice._id}/images/${img._id}`
    })));
  } catch (error) {
    console.error('Error fetching invoice images list:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/seller-invoices/:id/images/:imageId
// @desc    Retrieve specific raw image from MongoDB binary storage by imageId
router.get('/:id/images/:imageId', protectImage, async (req, res) => {
  try {
    const { id, imageId } = req.params;
    const { invoice, models } = req.targetInvoice 
      ? { invoice: req.targetInvoice, models: req.models }
      : await findInvoiceAcrossAllDBs(id, req);

    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }

    const sellerIdStr = invoice.sellerId ? (invoice.sellerId._id ? invoice.sellerId._id.toString() : invoice.sellerId.toString()) : '';
    const isOwner = req.user && req.user._id && req.user._id.toString() === sellerIdStr;
    if (!isOwner && !req.admin) {
      return res.status(403).json({ message: 'Not authorized to view this invoice image' });
    }

    const InvoiceImageModel = models.InvoiceImage || InvoiceImage;

    let imageDoc = null;
    if (imageId !== 'legacy' && mongoose.Types.ObjectId.isValid(imageId)) {
      imageDoc = await InvoiceImageModel.findOne({ _id: imageId, invoiceId: invoice._id });
      if (!imageDoc) {
        try {
          imageDoc = await InvoiceImage.findOne({ _id: imageId, invoiceId: invoice._id });
        } catch (e) {}
      }
      if (!imageDoc) {
        const connections = getTenantConnections();
        for (const tenantConn of Object.values(connections)) {
          try {
            const TenantImg = tenantConn.models?.InvoiceImage || tenantConn.model('InvoiceImage', InvoiceImage.schema);
            imageDoc = await TenantImg.findOne({ _id: imageId, invoiceId: invoice._id });
            if (imageDoc) break;
          } catch (e) {}
        }
      }
    }

    let binaryData = null;
    let mimeType = 'image/jpeg';
    let filename = `invoice-${invoice.invoiceNumber || invoice._id}`;

    if (imageDoc) {
      binaryData = imageDoc.data || imageDoc.imageData;
      mimeType = imageDoc.mimeType || 'image/jpeg';
      filename = imageDoc.originalName || imageDoc.filename || filename;
    } else if (invoice.invoiceImage && invoice.invoiceImage.data) {
      binaryData = invoice.invoiceImage.data;
      mimeType = invoice.invoiceImage.contentType || invoice.imageMetadata?.mimeType || 'image/jpeg';
      filename = invoice.invoiceImage.fileName || invoice.imageMetadata?.filename || filename;
    }

    if (!binaryData) {
      return res.status(404).json({ message: 'Image not found' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', binaryData.length);
    res.setHeader('Content-Disposition', `${isDownload ? 'attachment' : 'inline'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.send(binaryData);
  } catch (error) {
    console.error('Error retrieving image by id:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/seller-invoices/:id/image
// @desc    Retrieve primary raw invoice image from MongoDB binary storage (Auth via Bearer OR ?token=)
router.get('/:id/image', protectImage, async (req, res) => {
  try {
    const { invoice, models } = req.targetInvoice 
      ? { invoice: req.targetInvoice, models: req.models }
      : await findInvoiceAcrossAllDBs(req.params.id, req);

    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }

    const sellerIdStr = invoice.sellerId ? (invoice.sellerId._id ? invoice.sellerId._id.toString() : invoice.sellerId.toString()) : '';
    const isOwner = req.user && req.user._id && req.user._id.toString() === sellerIdStr;
    if (!isOwner && !req.admin) {
      return res.status(403).json({ message: 'Not authorized to view this invoice image' });
    }

    let binaryData = null;
    let mimeType = 'image/jpeg';
    let filename = `invoice-${invoice.invoiceNumber || invoice._id}`;

    const InvoiceImageModel = models.InvoiceImage || InvoiceImage;
    const imageDoc = await InvoiceImageModel.findOne({ invoiceId: invoice._id }).sort({ createdAt: 1 });
    if (imageDoc && (imageDoc.data || imageDoc.imageData)) {
      binaryData = imageDoc.data || imageDoc.imageData;
      mimeType = imageDoc.mimeType || 'image/jpeg';
      filename = imageDoc.originalName || imageDoc.filename || filename;
    }

    if (!binaryData && invoice.invoiceImage && invoice.invoiceImage.data) {
      binaryData = invoice.invoiceImage.data;
      mimeType = invoice.invoiceImage.contentType || invoice.imageMetadata?.mimeType || 'image/jpeg';
      filename = invoice.invoiceImage.fileName || invoice.imageMetadata?.filename || filename;
    }

    if (!binaryData) {
      return res.status(404).json({ message: 'No image uploaded for this invoice' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', binaryData.length);
    res.setHeader('Content-Disposition', `${isDownload ? 'attachment' : 'inline'}; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.send(binaryData);
  } catch (error) {
    console.error('Error retrieving invoice image:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/seller-invoices/my-invoices
// @desc    Get all invoices for logged in seller (excludes large image binary data from JSON payload)
router.get('/my-invoices', protect, async (req, res) => {
  try {
    if (req.user?.role !== 'seller') {
      return res.status(403).json({ message: 'Only sellers can access this' });
    }

    const sellerId = req.user?._id;
    if (!sellerId) {
      return res.status(400).json({ message: 'Seller ID is required' });
    }

    const { SellerInvoice: InvoiceModel, InvoiceImage: InvoiceImageModel } = getModels(req);
    if (!InvoiceModel) {
      return res.json([]);
    }

    const invoices = await InvoiceModel.find({ sellerId })
      .select('-invoiceImage.data')
      .populate('sellerId', 'businessName name email storeName')
      .populate('orderId', 'orderNumber orderId orderRef createdAt')
      .populate('orders', 'orderNumber orderId orderRef createdAt')
      .sort({ createdAt: -1 })
      .lean();

    if (!invoices || invoices.length === 0) {
      return res.json([]);
    }

    const invoiceIds = invoices.map(i => i._id);
    let allImages = [];
    if (InvoiceImageModel) {
      try {
        allImages = await InvoiceImageModel.find({ invoiceId: { $in: invoiceIds } })
          .select('_id invoiceId filename originalName mimeType size fileSize createdAt')
          .sort({ createdAt: 1 })
          .lean();
      } catch (imgErr) {
        console.warn('Could not query InvoiceImageModel:', imgErr.message);
      }
    }

    const imagesByInvoice = {};
    (allImages || []).forEach(img => {
      const invId = img.invoiceId?.toString();
      if (invId) {
        if (!imagesByInvoice[invId]) imagesByInvoice[invId] = [];
        imagesByInvoice[invId].push({
          _id: img._id,
          filename: img.filename,
          originalName: img.originalName,
          mimeType: img.mimeType,
          size: img.fileSize || img.size
        });
      }
    });

    const enrichedInvoices = invoices.map(inv => {
      const invIdStr = inv._id.toString();
      const imgs = imagesByInvoice[invIdStr] || [];
      const hasImg = imgs.length > 0 || inv.hasInvoiceImage || Boolean(inv.invoiceImage);
      return {
        ...inv,
        hasInvoiceImage: hasImg,
        imageCount: imgs.length || (hasImg ? 1 : 0),
        images: imgs
      };
    });

    res.json(enrichedInvoices || []);
  } catch (error) {
    console.error('Error fetching seller invoices:', error);
    if (error.name === 'MongoServerSelectionError' || error.name === 'MongooseServerSelectionError') {
      return res.status(503).json({ message: 'Database connection failed. Please try again in a moment.' });
    }
    res.status(500).json({ message: error.message || 'Internal server error' });
  }
});

// @route   GET /api/seller-invoices/admin/all
// @desc    Get all invoices for admin (excludes large image binary data from list)
router.get('/admin/all', protect, async (req, res) => {
  try {
    if (!req.admin) {
      return res.status(403).json({ message: 'Admin only' });
    }
    
    let invoices = [];
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      invoices = await aggregateGET(
        'SellerInvoice', 
        req, 
        {}, 
        [
          { path: 'sellerId', select: 'businessName name email storeName phone' },
          {
            path: 'orderId',
            select: 'orderNumber orderId orderRef userId shippingAddress',
            populate: { path: 'userId', select: 'name businessName companyName email role' }
          },
          {
            path: 'orders',
            select: 'orderNumber orderId orderRef userId shippingAddress items',
            populate: { path: 'userId', select: 'name businessName companyName email role' }
          }
        ], 
        '-invoiceImage.data', 
        { createdAt: -1 }
      );
    } else {
      const { SellerInvoice: InvoiceModel } = getModels(req);
      invoices = await InvoiceModel.find()
        .select('-invoiceImage.data')
        .populate('sellerId', 'businessName name email storeName phone')
        .populate({
          path: 'orderId',
          select: 'orderNumber orderId orderRef userId shippingAddress',
          populate: { path: 'userId', select: 'name businessName companyName email role' }
        })
        .populate({
          path: 'orders',
          select: 'orderNumber orderId orderRef userId shippingAddress items',
          populate: { path: 'userId', select: 'name businessName companyName email role' }
        })
        .sort({ createdAt: -1 });
    }

    // Enrich with image metadata count and list
    const { InvoiceImage: InvoiceImageModel } = getModels(req);
    const invoiceList = Array.isArray(invoices) ? invoices : [];
    if (invoiceList.length > 0 && InvoiceImageModel) {
      const invoiceIds = invoiceList.map(i => i._id);
      let allImages = [];
      try {
        allImages = await InvoiceImageModel.find({ invoiceId: { $in: invoiceIds } })
          .select('_id invoiceId filename originalName mimeType size fileSize createdAt')
          .sort({ createdAt: 1 })
          .lean();
        if (!req.locationId) {
          const connections = getTenantConnections();
          const seenImgIds = new Set(allImages.map(img => img._id.toString()));
          for (const tenantConn of Object.values(connections)) {
            try {
              const TenantImg = tenantConn.models.InvoiceImage || tenantConn.model('InvoiceImage', InvoiceImage.schema);
              const tenantImgs = await TenantImg.find({ invoiceId: { $in: invoiceIds } })
                .select('_id invoiceId filename originalName mimeType size fileSize createdAt')
                .sort({ createdAt: 1 })
                .lean();
              for (const ti of tenantImgs) {
                if (!seenImgIds.has(ti._id.toString())) {
                  seenImgIds.add(ti._id.toString());
                  allImages.push(ti);
                }
              }
            } catch (tenantErr) {}
          }
        }
      } catch (imgErr) {
        console.warn('Could not query InvoiceImageModel for admin:', imgErr.message);
      }

      const imagesByInvoice = {};
      (allImages || []).forEach(img => {
        const invId = img.invoiceId?.toString();
        if (invId) {
          if (!imagesByInvoice[invId]) imagesByInvoice[invId] = [];
          imagesByInvoice[invId].push({
            _id: img._id,
            filename: img.filename,
            originalName: img.originalName,
            mimeType: img.mimeType,
            fileType: img.mimeType,
            size: img.fileSize || img.size,
            fileUrl: `/api/seller-invoices/${invId}/images/${img._id}`
          });
        }
      });

      const enrichedInvoices = invoiceList.map(inv => {
        const invObj = inv.toObject ? inv.toObject() : { ...inv };
        const invIdStr = invObj._id.toString();
        const imgs = imagesByInvoice[invIdStr] || [];
        const hasImg = imgs.length > 0 || invObj.hasInvoiceImage || Boolean(invObj.invoiceImage);
        return {
          ...invObj,
          hasInvoiceImage: hasImg,
          imageCount: imgs.length || (hasImg ? 1 : 0),
          images: imgs
        };
      });

      return res.json(enrichedInvoices);
    }

    return res.json(invoiceList);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/seller-invoices/:id
// @desc    Get single invoice details for Seller or Admin
router.get('/:id', protect, async (req, res) => {
  try {
    const { invoice, models } = req.targetInvoice 
      ? { invoice: req.targetInvoice, models: req.models }
      : await findInvoiceAcrossAllDBs(req.params.id, req);

    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });

    const sellerIdStr = invoice.sellerId ? (invoice.sellerId._id ? invoice.sellerId._id.toString() : invoice.sellerId.toString()) : '';
    const isOwner = req.user && req.user._id && req.user._id.toString() === sellerIdStr;
    if (!isOwner && !req.admin) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const OrderModel = models.Order || Order;
    const orders = await OrderModel.find({ _id: { $in: invoice.orders } }).select('orderId totalAmount orderStatus createdAt items paymentMethod');

    const InvoiceImageModel = models.InvoiceImage || InvoiceImage;
    const imageDocs = await InvoiceImageModel.find({ invoiceId: invoice._id })
      .select('-data -imageData')
      .sort({ createdAt: 1 })
      .lean();

    const invObj = invoice.toObject ? invoice.toObject() : { ...invoice };
    if (invObj.invoiceImage && invObj.invoiceImage.data) {
      delete invObj.invoiceImage.data;
    }

    invObj.images = imageDocs || [];
    invObj.imageCount = (imageDocs && imageDocs.length > 0) ? imageDocs.length : (invObj.hasInvoiceImage ? 1 : 0);

    res.json({
      ...invObj,
      ordersList: orders || []
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/seller-invoices/admin/:id/clear
// @desc    Mark invoice as cleared
router.put('/admin/:id/clear', protect, async (req, res) => {
  try {
    if (!req.admin) {
      return res.status(403).json({ message: 'Admin only' });
    }
    const { invoice } = req.targetInvoice 
      ? { invoice: req.targetInvoice }
      : await findInvoiceAcrossAllDBs(req.params.id, req);

    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });
    
    invoice.status = 'Cleared';
    await invoice.save();
    res.json(invoice);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/seller-invoices/:id/download
// @desc    Download professional invoice PDF with all embedded tax invoice images
router.get('/:id/download', protect, async (req, res) => {
  try {
    const { invoice, models } = req.targetInvoice 
      ? { invoice: req.targetInvoice, models: req.models }
      : await findInvoiceAcrossAllDBs(req.params.id, req);

    if (!invoice) return res.status(404).json({ message: 'Invoice not found' });

    const sellerIdStr = invoice.sellerId ? (invoice.sellerId._id ? invoice.sellerId._id.toString() : invoice.sellerId.toString()) : '';

    const isOwner = req.user && req.user._id && req.user._id.toString() === sellerIdStr;
    const isAdmin = !!req.admin || (req.user && (req.user.role === 'admin' || req.user.role === 'super_admin' || req.user.role === 'sales'));
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ message: 'Not authorized' });
    }

    const SellerModel = models.Seller || Seller;
    const OrderModel = models.Order || Order;
    const InvoiceImageModel = models.InvoiceImage || InvoiceImage;

    const seller = await SellerModel.findById(invoice.sellerId);
    const orders = await OrderModel.find({ _id: { $in: invoice.orders } });

    const imageDocs = await InvoiceImageModel.find({ invoiceId: invoice._id }).sort({ createdAt: 1 });
    const images = [];

    (imageDocs || []).forEach(doc => {
      const buf = doc.data || doc.imageData;
      if (buf && Buffer.isBuffer(buf) && buf.length > 0) {
        images.push({
          data: buf,
          mimeType: doc.mimeType,
          filename: doc.originalName || doc.filename
        });
      }
    });

    if (images.length === 0 && invoice.invoiceImage && invoice.invoiceImage.data) {
      images.push({
        data: invoice.invoiceImage.data,
        mimeType: invoice.invoiceImage.contentType || invoice.imageMetadata?.mimeType,
        filename: invoice.invoiceImage.fileName || invoice.imageMetadata?.filename || 'Invoice Image'
      });
    }

    const pdfBuffer = await generateSellerInvoicePDF({
      invoice,
      seller,
      orders: orders || [],
      images
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename=Invoice_${invoice.invoiceNumber || invoice._id}.pdf`);

    return res.send(pdfBuffer);
  } catch (error) {
    console.error('Error downloading invoice PDF:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/seller-invoices/:id
// @desc    Delete an invoice (only creator seller or admin) and clean up its raw binary images
router.delete('/:id', protect, async (req, res) => {
  try {
    const { invoice, models } = req.targetInvoice 
      ? { invoice: req.targetInvoice, models: req.models }
      : await findInvoiceAcrossAllDBs(req.params.id, req);

    if (!invoice) {
      return res.status(404).json({ message: 'Invoice not found' });
    }

    const sellerIdStr = invoice.sellerId ? (invoice.sellerId._id ? invoice.sellerId._id.toString() : invoice.sellerId.toString()) : '';
    const isOwner = req.user && req.user._id && req.user._id.toString() === sellerIdStr;
    if (!isOwner && !req.admin) {
      return res.status(403).json({ message: 'Not authorized to delete this invoice' });
    }

    try {
      const InvoiceImageModel = models.InvoiceImage || InvoiceImage;
      await InvoiceImageModel.deleteMany({ invoiceId: invoice._id });
    } catch (e) {
      console.warn('Could not clean InvoiceImage records:', e.message);
    }

    const InvoiceModel = models.SellerInvoice || SellerInvoice;
    await InvoiceModel.findByIdAndDelete(invoice._id);

    res.json({ 
      message: `Invoice #${invoice.invoiceNumber || invoice._id} deleted successfully`,
      deletedId: invoice._id 
    });
  } catch (error) {
    console.error('Error deleting invoice:', error);
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
