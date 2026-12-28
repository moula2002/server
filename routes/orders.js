const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { encryptSalesDeliveryOtp } = require('../utils/salesDeliveryOtp');
const { resolveShippingAddress } = require('../utils/b2bDeliveryAddress');
const { priceOrder } = require('../utils/deliveryPricing');
const jwt = require('jsonwebtoken');
const { protect } = require('../middleware/auth');
const sendEmail = require('../utils/email');

const Order = require('../models/Order');
const Product = require('../models/Product');
const Seller = require('../models/Seller');
const Driver = require('../models/Driver');
const CashCollector = require('../models/CashCollector');
const Counter = require('../models/Counter');
const { getNextOrderNumber } = require('../utils/orderSequence');
const { loadCommissions } = require('./products');
const {
  applyCommission,
  calculatePricingBreakdown,
  findCategoryCommission,
  round2,
  extractUnitSize,
  convertMeasurement,
  normalizeUnit
} = require('../utils/pricing');
const {
  buildTargetLocation,
  matchesLocationEntry,
  isSellerAssignedToLocation
} = require('../utils/sellerLocation');
const {
  generate6DigitOTP,
  prepareOrderDeliveryOtp,
  canResendDeliveryOtp,
  verifyOrderDeliveryOtp,
  dispatchDeliveryOtpNotification,
  ensureReturnCustomerOtp
} = require('../utils/otpService');
const { recordSellerHistoryEvent } = require('../utils/sellerHistory');

// Helper to get models from req with fallback to global imports

// Helper to automatically assign sequential invoice and order reference numbers
const INVOICE_START_NUMBER = 1027;

const extractSnbNumber = (value) => {
  if (!value) return 0;
  const match = String(value).trim().match(/^SNB-(\d+)/i);
  return match ? parseInt(match[1], 10) : 0;
};

const assignInvoiceDetails = async (OrderModel) => {
  try {
    const [lastSeqOrder, existingSnbOrders] = await Promise.all([
      OrderModel.findOne({ invoiceSequence: { $exists: true, $ne: null } })
        .sort({ invoiceSequence: -1 })
        .select('invoiceSequence'),
      OrderModel.find({
        $or: [
          { invoiceNumber: /^SNB-\d+/i },
          { orderRef: /^SNB-\d+/i }
        ]
      }).select('invoiceNumber orderRef').lean()
    ]);

    const nextSeq = (lastSeqOrder && typeof lastSeqOrder.invoiceSequence === 'number')
      ? lastSeqOrder.invoiceSequence + 1
      : (await OrderModel.countDocuments() + 1);

    let maxExistingNum = 0;
    for (const ord of existingSnbOrders) {
      const invNum = extractSnbNumber(ord.invoiceNumber);
      const refNum = extractSnbNumber(ord.orderRef);
      if (invNum > maxExistingNum) maxExistingNum = invNum;
      if (refNum > maxExistingNum) maxExistingNum = refNum;
    }

    const nextNumber = maxExistingNum >= INVOICE_START_NUMBER
      ? maxExistingNum + 1
      : INVOICE_START_NUMBER;
    const orderRef = `SNB-${nextNumber}`;
    const invoiceNumber = orderRef;
    return { invoiceSequence: nextSeq, orderRef, invoiceNumber };
  } catch (err) {
    const fallbackSeq = 1;
    const fallbackCode = `SNB-${INVOICE_START_NUMBER}`;
    return { invoiceSequence: fallbackSeq, orderRef: fallbackCode, invoiceNumber: fallbackCode };
  }
};

const emitOrderRealtimeUpdate = (order, operation = 'update') => {
  try {
    const { getIO } = require('../utils/socket');
    const io = getIO();
    if (io && order) {
      const orderId = order._id ? order._id.toString() : String(order);
      const payload = {
        model: 'Order',
        operation,
        orderId,
        orderStatus: order.orderStatus,
        returnStatus: order.returnStatus || 'None',
        returnCustomerOtp: order.returnCustomerOtp || null,
        returnCustomerOtpExpiresAt: order.returnCustomerOtpExpiresAt || null,
        returnDriverId: order.returnDriverId || null,
        paymentStatus: order.paymentStatus,
        driverId: order.driverId,
        cashPersonId: order.cashPersonId,
        totalAmount: order.totalAmount,
        timestamp: new Date()
      };
      io.emit('data_updated', payload);
      io.emit('order:updated', payload);
      io.emit('order:status_changed', payload);
      if (order.orderStatus === 'Delivered') {
        io.emit('order:delivered', { orderId });
      }
      io.emit(`order:${orderId}`, { type: 'ORDER_STATUS_CHANGED', ...payload });
    }
  } catch (e) {
    // Socket not initialized or offline
  }
};

const getModels = (req) => {
  return {
    Order: req.models?.Order || Order,
    Product: req.models?.Product || Product,
    Seller: req.models?.Seller || Seller,
    Driver: req.models?.Driver || Driver,
    CashCollector: req.models?.CashCollector || CashCollector,
    Counter: req.models?.Counter || Counter,
    User: req.models?.User || require('../models/User'),
    Admin: req.models?.Admin || require('../models/Admin'),
    Notification: req.models?.Notification || require('../models/Notification')
  };
};

// Middleware to resolve tenant DB for orders if accessed by global admin
router.param('id', async (req, res, next, id) => {
  console.log(`[router.param('id')] Intercepting ID: ${id}`);
  console.log(`[router.param('id')] req.isTenant: ${req.isTenant}, req.locationId: ${req.locationId}`);
  if (req.isTenant || req.locationId) return next();

  try {
    const { getTenantConnections } = require('../utils/db_manager');
    const connections = await getTenantConnections();

    for (const [dbName, tenantConn] of Object.entries(connections)) {
      const TenantOrder = tenantConn.models.Order || tenantConn.model('Order', require('../models/Order').schema);
      try {
        const orderExists = await TenantOrder.exists({ _id: id });
        if (orderExists) {
          console.log(`[router.param('id')] FOUND order in DB: ${dbName}`);
          req.models = {
            Order: TenantOrder,
            Product: tenantConn.models.Product || tenantConn.model('Product', require('../models/Product').schema),
            Seller: tenantConn.models.Seller || tenantConn.model('Seller', require('../models/Seller').schema),
            Driver: tenantConn.models.Driver || tenantConn.model('Driver', require('../models/Driver').schema),
            CashCollector: tenantConn.models.CashCollector || tenantConn.model('CashCollector', require('../models/CashCollector').schema),
            User: tenantConn.models.User || tenantConn.model('User', require('../models/User').schema),
            Admin: tenantConn.models.Admin || tenantConn.model('Admin', require('../models/Admin').schema),
            Notification: tenantConn.models.Notification || tenantConn.model('Notification', require('../models/Notification').schema)
          };
          req.db = tenantConn;
          return next();
        }
      } catch (e) {
        console.error(`[router.param('id')] Cast error in DB ${dbName} for id ${id}`);
      }
    }
    console.log(`[router.param('id')] Order NOT FOUND in any tenant DB`);
  } catch (error) {
    console.error('Error resolving order tenant:', error);
  }
  next();
});

// Helper function to get product stock (considering size variants)
const getProductStock = (product, variantSize, role) => {
  const hasVariants = (product.b2b && product.b2b.length > 0) ||
    (product.b2c && product.b2c.length > 0) ||
    (product.variants && product.variants.length > 0);

  if (!hasVariants) {
    if (product.stockStatus === 'Out of Stock') {
      return { hasVariant: true, stock: 0 };
    }
    return { hasVariant: true, stock: product.stock || 0 };
  }

  if (variantSize) {
    const variantArray = role === 'b2b' ? (product.b2b || []) : (product.b2c || []);
    let foundVariant = null;
    if (variantArray.length > 0) {
      foundVariant = variantArray.find(v => (v.packetSize || v.sizeName) === variantSize);
    }
    if (!foundVariant && product.variants && product.variants.length > 0) {
      foundVariant = product.variants.find(v => v.sizeName === variantSize);
    }
    if (!foundVariant && role === 'b2b' && product.b2c && product.b2c.length > 0) {
      foundVariant = product.b2c.find(v => (v.packetSize || v.sizeName) === variantSize);
    } else if (!foundVariant && role !== 'b2b' && product.b2b && product.b2b.length > 0) {
      foundVariant = product.b2b.find(v => (v.packetSize || v.sizeName) === variantSize);
    }

    if (foundVariant) {
      return { hasVariant: true, stock: foundVariant.stock || 0 };
    }
    return { hasVariant: false, stock: 0 };
  }

  if (!variantSize && hasVariants) {
    // If no variantSize provided but product has variants, fallback to first variant
    let firstVariant = null;
    if (role === 'b2b') {
      firstVariant = (product.b2b && product.b2b[0]) || (product.variants && product.variants[0]) || (product.b2c && product.b2c[0]);
    } else {
      firstVariant = (product.b2c && product.b2c[0]) || (product.variants && product.variants[0]) || (product.b2b && product.b2b[0]);
    }
    if (firstVariant) {
      return { hasVariant: true, stock: firstVariant.stock || 0 };
    }
  }

  return { hasVariant: true, stock: product.stock || 0 };
};

// Helper function to adjust product/variant stock
const adjustProductStock = async (ProductModel, productId, variantSize, quantity, role) => {
  const product = await ProductModel.findById(productId);
  if (!product) return null;

  let updatedStock = 0;

  const hasVariants = (product.b2b && product.b2b.length > 0) ||
    (product.b2c && product.b2c.length > 0) ||
    (product.variants && product.variants.length > 0);

  let targetVariantSize = variantSize;
  if (!targetVariantSize && hasVariants) {
    let firstVariant = null;
    if (role === 'b2b') {
      firstVariant = (product.b2b && product.b2b[0]) || (product.variants && product.variants[0]) || (product.b2c && product.b2c[0]);
    } else {
      firstVariant = (product.b2c && product.b2c[0]) || (product.variants && product.variants[0]) || (product.b2b && product.b2b[0]);
    }
    if (firstVariant) {
      targetVariantSize = firstVariant.packetSize || firstVariant.sizeName;
    }
  }

  if (targetVariantSize) {
    let updated = false;

    const tryUpdateInArray = (arr) => {
      if (arr && arr.length > 0) {
        const v = arr.find(item => (item.packetSize || item.sizeName) === targetVariantSize);
        if (v) {
          v.stock = (v.stock || 0) + quantity;
          updatedStock = v.stock;
          updated = true;
          return true;
        }
      }
      return false;
    };

    if (role === 'b2b') {
      tryUpdateInArray(product.b2b) ||
        tryUpdateInArray(product.variants) ||
        tryUpdateInArray(product.b2c);
    } else {
      tryUpdateInArray(product.b2c) ||
        tryUpdateInArray(product.variants) ||
        tryUpdateInArray(product.b2b);
    }

    if (updated) {
      await product.save();
      return { product, updatedStock };
    }
  }

  if (!hasVariants) {
    product.stock = Math.max(0, (product.stock || 0) + quantity);
    updatedStock = product.stock;
    if (product.stock === 0) {
      product.stockStatus = 'Out of Stock';
    } else if (quantity > 0 && product.stockStatus === 'Out of Stock') {
      product.stockStatus = 'Available';
    }
    await product.save();
    return { product, updatedStock };
  }

  await product.save();
  return { product, updatedStock };
};

// Helper function to send low stock notifications
const checkAndNotifyLowStock = async (result, item, req) => {
  if (result && result.updatedStock <= 10) {
    const { Notification: NotificationModel, Seller: SellerModel } = getModels(req);

    // Create Notification for Admin
    try {
      await NotificationModel.create({
        title: 'Low Stock Alert',
        message: `Product "${result.product.name}" ${item.variantSize ? `(${item.variantSize})` : ''} stock has dropped to ${result.updatedStock}.`,
        type: 'warning',
        recipient: 'all',
        locationId: req.locationId || null
      });
    } catch (e) {
      console.error('Failed to create admin low stock notification:', e);
    }

    // Send email to seller if product has sellerId
    if (result.product.sellerId) {
      const seller = await SellerModel.findById(result.product.sellerId);
      if (seller && seller.email) {
        try {
          await sendEmail({
            email: seller.email,
            subject: 'Low Stock Alert for your Product - Zudo',
            message: `Hello ${seller.name || seller.storeName || 'Seller'},\n\nYour product "${result.product.name}" ${item.variantSize ? `(${item.variantSize})` : ''} has reached a low stock level of ${result.updatedStock}.\n\nPlease restock soon to avoid missing out on orders.\n\nThank you,\nZudo Team`
          });
        } catch (e) {
          console.error('Failed to send low stock email to seller:', e);
        }
      }
    }
  }
};

// Helper function to generate OTP (defaults to 6-digit cryptographic OTP)
const generateOTP = (length = 6) => {
  if (length === 6) {
    return generate6DigitOTP();
  }
  return Math.floor(Math.pow(10, length - 1) + Math.random() * (Math.pow(10, length) - Math.pow(10, length - 1) - 1)).toString();
};

// @route   GET /api/orders/slots
// @desc    Get active delivery slots
// @access  Private
router.get('/slots', protect, async (req, res) => {
  try {
    const { DeliverySlot: DeliverySlotModel } = req.models;
    const LocationModel = req.models?.Location || require('../models/Location');

    let slots = await DeliverySlotModel.find({ isActive: true });

    let locationId = req.locationId || req.user.locationId;
    let isBangalore = true;
    if (locationId) {
      const loc = await LocationModel.findById(locationId);
      if (loc && !loc.name.toLowerCase().includes('bangalore') && !loc.name.toLowerCase().includes('bengaluru')) {
        isBangalore = false;
      }
    }

    if (!isBangalore) {
      const currentDay = new Date().getDay(); // 0 is Sunday, 6 is Saturday
      let deliveryDay = '';
      if ([6, 0, 1, 2].includes(currentDay)) { // Saturday, Sunday, Monday, Tuesday
        deliveryDay = 'Wednesday';
      } else { // Wednesday, Thursday, Friday
        deliveryDay = 'Saturday';
      }

      slots = slots.map(slot => {
        let slotObj = slot.toObject();
        if (slotObj.startTime && slotObj.startTime !== '*') {
          if (!slotObj.startTime.includes(deliveryDay)) {
            slotObj.startTime = `${deliveryDay}, ${slotObj.startTime}`;
          }
        }
        return slotObj;
      });
    }

    res.json(slots);
  } catch (error) {
    console.error('Fetch slots error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/:id/driver-location
// @desc    Get live driver location for active picked-up order
// @access  Private (Customer only)
router.get('/:id/driver-location', protect, async (req, res) => {
  try {
    const { Order: OrderModel, Driver: DriverModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // Verify ownership
    if (order.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to track this order' });
    }

    // Enabled only when the order status is Picked Up or Out for Delivery
    if (order.orderStatus !== 'Picked Up' && order.orderStatus !== 'Out for Delivery') {
      return res.status(400).json({ message: 'Tracking is only enabled once the order is picked up' });
    }

    if (!order.driverId) {
      return res.status(404).json({ message: 'No driver assigned to this order' });
    }

    const driver = await DriverModel.findById(order.driverId);
    if (!driver || !driver.currentLocation || driver.currentLocation.lat == null) {
      return res.status(404).json({ message: 'Driver location not available' });
    }

    res.json({
      lat: driver.currentLocation.lat,
      lng: driver.currentLocation.lng,
      updatedAt: driver.currentLocation.updatedAt,
      driverName: driver.name,
      driverPhone: driver.phone
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

const resolveStrictCustomerOrderContext = async (req) => {
  const { resolveLocationContext } = require('../utils/aggregator');
  const isAdminOrSales = Boolean(
    (req.admin && req.admin.role) ||
    (req.user && ['sales', 'super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'accounting', 'b2b_admin'].includes(req.user.role))
  );

  if (req.isGlobalAccess && !isAdminOrSales) {
    return {
      error: {
        status: 400,
        message: 'A specific delivery location must be selected before validating or placing an order.'
      }
    };
  }

  const rawLoc = (req.locationId && !req.isGlobalAccess)
    ? req.locationId
    : (req.body?.locationId || req.body?.dbName || req.body?.location || req.query?.locationId || req.query?.dbName || req.query?.location || null);

  let ctx = null;
  if (rawLoc && !['global', 'all', 'null', 'undefined', 'zudodb'].includes(String(rawLoc).toLowerCase())) {
    try {
      ctx = await resolveLocationContext(rawLoc);
    } catch (e) {}
  }

  if (!isAdminOrSales) {
    const hasTenantScope = Boolean(
      ctx ||
      (req.locationId && !req.isGlobalAccess) ||
      (req.db && req.db !== mongoose.connection)
    );
    if (!hasTenantScope) {
      return {
        error: {
          status: 400,
          message: 'Please select a valid delivery location before placing an order.'
        }
      };
    }
  }

  const activeDbName = ctx?.dbName || req.dbName || req.db?.name || mongoose.connection.name;
  const targetLocation = buildTargetLocation({
    location: ctx?.location || null,
    locationId: ctx?.locationId || req.locationId || null,
    dbName: activeDbName,
    name: ctx?.dbName || req.dbName || null
  });

  return {
    ctx,
    isAdminOrSales,
    activeDbName,
    targetLocation
  };
};

const validateProductForOrderLocation = async (productData, targetLocation, activeDbName, SellerModel, dbConn) => {
  if (!productData) {
    return { ok: false, status: 404, message: 'Product not found' };
  }
  if (productData.isProductVisible === false) {
    return { ok: false, status: 400, message: `Product "${productData.name}" is currently unavailable.` };
  }

  const pSellerRaw = productData.sellerId?._id || productData.sellerId || productData.seller?._id || productData.seller;
  const pSellerIdStr = pSellerRaw ? String(pSellerRaw).trim() : '';

  if (pSellerIdStr) {
    let sellerDoc = null;
    if (mongoose.Types.ObjectId.isValid(pSellerIdStr)) {
      const sellerObjId = new mongoose.Types.ObjectId(pSellerIdStr);
      sellerDoc = await SellerModel.findById(sellerObjId)
        .select('isProductVisible locationId locationName dbName assignedLocations name storeName businessName')
        .lean();
      if (!sellerDoc && dbConn?.collection) {
        sellerDoc = await dbConn.collection('sellers').findOne({ _id: sellerObjId });
      }
    }
    if (!sellerDoc) {
      return {
        ok: false,
        status: 400,
        message: `Product "${productData.name}" is unavailable because its seller is not registered in the selected location.`
      };
    }
    if (sellerDoc.isProductVisible === false) {
      return {
        ok: false,
        status: 400,
        message: `Product "${productData.name}" is currently unavailable.`
      };
    }
    if (!isSellerAssignedToLocation(sellerDoc, targetLocation, { sellerSourceDbName: activeDbName })) {
      return {
        ok: false,
        status: 400,
        message: `Product "${productData.name}" belongs to a seller from another location and cannot be ordered here.`
      };
    }
  } else if (productData.locationId && !matchesLocationEntry(productData.locationId, targetLocation)) {
    return {
      ok: false,
      status: 400,
      message: `Product "${productData.name}" is not available in your selected location.`
    };
  }

  return { ok: true };
};

// @route   POST /api/orders/validate-cart
// @desc    Validate cart quantities against MongoDB stock and seller Maximum Order Quantity (MOQ)
// @access  Public or Private (Customer & Admin)
router.post('/validate-cart', async (req, res) => {
  try {
    const { items, role = 'b2c' } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'Cart items are required for validation', valid: false });
    }

    const orderCtx = await resolveStrictCustomerOrderContext(req);
    if (orderCtx.error) {
      return res.status(orderCtx.error.status).json({ message: orderCtx.error.message, valid: false });
    }

    const scopedModels = (!req.isTenant && orderCtx.ctx?.conn)
      ? {
          Product: orderCtx.ctx.conn.models.Product || orderCtx.ctx.conn.model('Product', Product.schema),
          Seller: orderCtx.ctx.conn.models.Seller || orderCtx.ctx.conn.model('Seller', Seller.schema)
        }
      : getModels(req);
    const { Product: ProductModel, Seller: SellerModel } = scopedModels;
    const activeDbConn = ProductModel.db || orderCtx.ctx?.conn || req.db || mongoose.connection;

    // Calculate combined quantity per product across variants or separate lines
    const combinedProductQuantities = {};
    for (const item of items) {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      const qty = parseInt(item.quantity, 10);
      if (pId && mongoose.Types.ObjectId.isValid(pId)) {
        combinedProductQuantities[pId] = (combinedProductQuantities[pId] || 0) + (isNaN(qty) ? 0 : qty);
      }
    }

    const errors = [];
    const validatedItems = [];

    for (const item of items) {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      if (!pId || !mongoose.Types.ObjectId.isValid(pId)) {
        errors.push({ message: `Invalid product ID: "${pId || rawPid}"`, item });
        continue;
      }

      const productData = await ProductModel.findById(pId);
      if (!productData) {
        errors.push({ productId: pId, message: `Product not found: ${item.name || pId}` });
        continue;
      }

      const locCheck = await validateProductForOrderLocation(
        productData,
        orderCtx.targetLocation,
        orderCtx.activeDbName,
        SellerModel,
        activeDbConn
      );
      if (!locCheck.ok) {
        errors.push({ productId: pId, productName: productData.name, message: locCheck.message });
        continue;
      }

      const qty = parseInt(item.quantity, 10);
      if (!qty || isNaN(qty) || qty <= 0 || Number(item.quantity) !== qty) {
        errors.push({
          productId: pId,
          message: `Invalid quantity for product "${productData.name}". Quantity must be a positive integer.`
        });
        continue;
      }

      const maxOrderLimit = productData.maxOrderQuantity !== undefined && productData.maxOrderQuantity !== null
        ? Number(productData.maxOrderQuantity)
        : (productData.moq !== undefined && productData.moq !== null ? Number(productData.moq) : null);

      const totalQtyForProduct = combinedProductQuantities[pId.toString()] || qty;

      if (maxOrderLimit && maxOrderLimit > 0 && totalQtyForProduct > maxOrderLimit) {
        errors.push({
          productId: pId,
          productName: productData.name,
          maxOrderQuantity: maxOrderLimit,
          requestedQuantity: totalQtyForProduct,
          message: `Maximum ${maxOrderLimit} units allowed per order for "${productData.name}". You requested ${totalQtyForProduct} units.`
        });
      }

      const targetSize = item.variantSize || item.selectedPacketSize || item.sizeName;
      const stockInfo = getProductStock(productData, targetSize, role);
      if (stockInfo.stock < qty) {
        errors.push({
          productId: pId,
          productName: productData.name,
          availableStock: stockInfo.stock,
          requestedQuantity: qty,
          message: `Insufficient stock for product "${productData.name}"${targetSize ? ` (${targetSize})` : ''}. Available: ${stockInfo.stock}, Requested: ${qty}`
        });
      }

      validatedItems.push({
        productId: pId,
        productName: productData.name,
        quantity: qty,
        maxOrderQuantity: maxOrderLimit || null,
        availableStock: stockInfo.stock,
        allowedQuantity: maxOrderLimit ? Math.min(maxOrderLimit, stockInfo.stock) : stockInfo.stock
      });
    }

    if (errors.length > 0) {
      return res.status(400).json({
        valid: false,
        message: errors[0].message,
        errors,
        validatedItems
      });
    }

    return res.status(200).json({
      valid: true,
      message: 'All cart items are within allowed limits and stock',
      validatedItems
    });
  } catch (error) {
    res.status(500).json({ message: error.message, valid: false });
  }
});

const resolveOrderLocationAndPincode = async (req, rawPincode) => {
  const cleanPin = String(rawPincode || '').trim();
  const { resolveLocationContext, getActivePincodesForLocation } = require('../utils/aggregator');
  let ctx = null;
  const rawLoc = (req.locationId && !req.isGlobalAccess) ? req.locationId : (req.db?.name || null);
  if (rawLoc && !['global', 'all', 'null', 'undefined', 'zudodb'].includes(String(rawLoc).toLowerCase())) {
    try {
      ctx = await resolveLocationContext(rawLoc);
    } catch (e) {}
  }
  const canonicalLocationId = ctx?.locationId || null;

  if (!cleanPin || cleanPin.toLowerCase() === 'all') {
    return { locationId: canonicalLocationId, validatedPincode: null };
  }
  try {
    const targetConn = ctx?.conn || req.db || mongoose.connection;
    const { codeSet } = await getActivePincodesForLocation(targetConn, ctx?.location || null);
    return {
      locationId: canonicalLocationId,
      validatedPincode: (codeSet.size === 0 || codeSet.has(cleanPin)) ? cleanPin : null
    };
  } catch (e) {
    return { locationId: canonicalLocationId, validatedPincode: cleanPin };
  }
};

// @route   POST /api/orders
// @desc    Create new order
// @access  Private
const handleCreateOrder = async (req, res, options = {}) => {
  try {
    const { items, totalAmount, deliverySlot } = req.body;
    let shippingAddress = req.body.shippingAddress;
    const paymentMethod = req.body.paymentMethod || (options.forceSalesOrder ? 'COD' : undefined);

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: 'No order items' });
    }

    const orderCtx = await resolveStrictCustomerOrderContext(req);
    if (orderCtx.error) {
      return res.status(orderCtx.error.status).json({ message: orderCtx.error.message });
    }

    const scopedModels = (!req.isTenant && orderCtx.ctx?.conn)
      ? {
          Product: orderCtx.ctx.conn.models.Product || orderCtx.ctx.conn.model('Product', Product.schema),
          Seller: orderCtx.ctx.conn.models.Seller || orderCtx.ctx.conn.model('Seller', Seller.schema),
          Order: orderCtx.ctx.conn.models.Order || orderCtx.ctx.conn.model('Order', Order.schema),
          Counter: orderCtx.ctx.conn.models.Counter || orderCtx.ctx.conn.model('Counter', Counter.schema)
        }
      : getModels(req);
    const { Product: ProductModel, Seller: SellerModel, Order: OrderModel } = scopedModels;
    const activeDbConn = ProductModel.db || orderCtx.ctx?.conn || req.db || mongoose.connection;

    // Resolve target B2B user and their role for pricing if placing on behalf by Sales Associate
    let targetUserId = req.user._id;
    let targetUserRole = req.user.role;
    let isSalesOrder = false;
    let salesAssociateId = null;
    let targetCustomer = req.user;
    const placedBySalesperson = req.user.role === 'sales';

    if (req.user.role === 'sales' || options.forceSalesOrder) {
      const { customerId } = req.body;
      if (!customerId) {
        return res.status(400).json({ message: 'Customer ID is required when order is placed by Sales Associate' });
      }
      const { getModel } = require('../utils/model_loader');
      const UserModel = getModel('User', req);
      const customer = await UserModel.findById(customerId);
      if (!customer || customer.role !== 'b2b') {
        return res.status(404).json({ message: 'Target customer B2B account not found' });
      }
      if (req.user.role === 'sales') {
        const assignedSalesId = customer.salesAssociateId ? customer.salesAssociateId.toString() : null;
        const userPincodes = Array.isArray(req.user.pincodes) ? req.user.pincodes.map(p => String(p).trim()) : [];
        const pincodeMatch = !assignedSalesId && customer.pincode && userPincodes.includes(String(customer.pincode).trim());
        if (assignedSalesId !== req.user._id.toString() && !pincodeMatch) {
          return res.status(403).json({ message: 'Not authorized to place order for a customer assigned to another sales executive' });
        }
      }
      targetUserId = customer._id;
      targetUserRole = customer.role;
      targetCustomer = customer;
      isSalesOrder = true;
      salesAssociateId = req.user.role === 'sales' ? req.user._id : (customer.salesAssociateId || req.user._id);

    }

    if (targetUserRole === 'b2b') {
      const delivery = resolveShippingAddress(targetCustomer, shippingAddress, { checkSnapshot: !isSalesOrder });
      if (delivery.status) return res.status(delivery.status).json({ message: delivery.message });
      shippingAddress = delivery.shippingAddress;
    }

    // Early deduplication check: prevent accidental double-submission within 5 seconds
    const recentDuplicate = !options.quoteOnly && await OrderModel.findOne({
      userId: targetUserId,
      ...(isSalesOrder ? { salesAssociateId } : {}),
      orderStatus: 'Pending',
      createdAt: { $gte: new Date(Date.now() - 5000) }
    }).sort({ createdAt: -1 });

    if (recentDuplicate && recentDuplicate.items.length === items.length) {
      const isExactMatch = items.every(it => {
        const pId = (it.product || it.id || it._id)?.toString();
        const vSize = it.variantSize || it.selectedPacketSize || (isSalesOrder ? it.sizeName : null);
        return recentDuplicate.items.some(di =>
          di.productId?.toString() === pId &&
          Number(di.quantity) === Number(it.quantity) &&
          (!vSize || di.variantSize === vSize)
        );
      });
      if (isExactMatch) {
        if (placedBySalesperson) {
          return res.status(409).json({ message: 'This Sales order was already placed. Check Order History.' });
        }
        return res.status(200).json(recentDuplicate);
      }
    }

    // Validate product existence, quantity, stock, and seller maximum order quantity (MOQ)
    // Also track combined quantity per product across variants or duplicate entries
    const combinedProductQuantities = {};
    const validatedProducts = new Map();
    for (const item of items) {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      if (!pId || !mongoose.Types.ObjectId.isValid(pId)) {
        return res.status(400).json({ message: `Invalid Product ID in order items: "${pId || rawPid}"` });
      }
      const qty = parseInt(item.quantity, 10);
      if (pId) {
        combinedProductQuantities[pId] = (combinedProductQuantities[pId] || 0) + (isNaN(qty) ? 0 : qty);
      }
    }

    for (const item of items) {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      const productData = await ProductModel.findById(pId);
      if (!productData) {
        return res.status(404).json({ message: `Product not found: ${item.name || pId}` });
      }
      const locCheck = await validateProductForOrderLocation(
        productData,
        orderCtx.targetLocation,
        orderCtx.activeDbName,
        SellerModel,
        activeDbConn
      );
      if (!locCheck.ok) {
        return res.status(locCheck.status).json({ message: locCheck.message });
      }
      validatedProducts.set(pId, productData);

      // Enforce positive integer quantity
      const qty = parseInt(item.quantity, 10);
      if (!qty || isNaN(qty) || qty <= 0 || Number(item.quantity) !== qty) {
        return res.status(400).json({
          message: `Invalid quantity for product "${productData.name}". Quantity must be a positive integer.`
        });
      }
      item.quantity = qty;

      // Validate Seller Maximum Order Quantity (MOQ) restriction directly from database
      const maxOrderLimit = productData.maxOrderQuantity !== undefined && productData.maxOrderQuantity !== null
        ? Number(productData.maxOrderQuantity)
        : (productData.moq !== undefined && productData.moq !== null ? Number(productData.moq) : null);

      if (maxOrderLimit && maxOrderLimit > 0) {
        const totalQtyForProduct = combinedProductQuantities[pId.toString()] || qty;
        if (totalQtyForProduct > maxOrderLimit) {
          return res.status(400).json({
            message: `Maximum ${maxOrderLimit} units allowed per order for "${productData.name}". You requested ${totalQtyForProduct} units.`,
            maxOrderQuantity: maxOrderLimit,
            productId: pId
          });
        }
      }

      const targetSize = item.variantSize || item.selectedPacketSize || item.sizeName;
      const stockInfo = getProductStock(productData, targetSize, targetUserRole);
      if (targetSize && !stockInfo.hasVariant) {
        return res.status(400).json({
          message: `Variant "${item.variantSize}" not found for product "${productData.name}"`
        });
      }
      if (stockInfo.stock < item.quantity) {
        return res.status(400).json({
          message: `Insufficient stock for product "${productData.name}"${item.variantSize ? ` (${item.variantSize})` : ''}. Available: ${stockInfo.stock}, Requested: ${item.quantity}`
        });
      }
    }

    const { locationId: orderLocationId, validatedPincode: validatedOrderPincode } = await resolveOrderLocationAndPincode(req, shippingAddress?.pincode);
    let calculatedTotal = 0;
    let calculatedTotalWithoutCommissions = 0;
    let totalGstCollected = 0;
    let totalCommissionCollected = 0;
    const commissions = await loadCommissions(req);

    const enrichedItems = await Promise.all(items.map(async (item) => {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      let name = item.name;
      let image = item.image || item.imageUrl;
      let finalPrice = item.price;
      let rawPrice = item.price;
      let gstPercent = 0;
      let gstAmount = 0;
      let sellerInfo = null;

      let targetSize = item.variantSize || item.selectedPacketSize || item.sizeName || null;
      let basePriceObj = null;
      let rawBasePriceObj = null;
      let enrichedProduct = null;

      const productData = validatedProducts.get(pId);
      if (productData) {
        gstPercent = productData.gstPercent || 0;
        // Apply commission price inflation dynamically using strictly validated pincode
        const pDataObj = productData.toObject();
        enrichedProduct = applyCommission(pDataObj, commissions, validatedOrderPincode, {
          strictPincode: true,
          locationId: orderLocationId
        });

        name = name || enrichedProduct.name;
        image = image || enrichedProduct.imageUrl || enrichedProduct.image;

        basePriceObj = enrichedProduct;
        rawBasePriceObj = pDataObj;
        const variantArray = targetUserRole === 'b2b' ? (enrichedProduct.b2b || []) : (enrichedProduct.b2c || []);
        const rawVariantArray = targetUserRole === 'b2b' ? (pDataObj.b2b || []) : (pDataObj.b2c || []);

        if (targetSize && variantArray.length > 0) {
          const variant = variantArray.find(v => (v.packetSize || v.sizeName) === targetSize);
          const rawVariant = rawVariantArray.find(v => (v.packetSize || v.sizeName) === targetSize);
          if (variant) {
            basePriceObj = variant;
            if (rawVariant) rawBasePriceObj = rawVariant;
            const sizeStr = variant.packetSize || variant.sizeName;
            if (sizeStr && !name.includes(sizeStr)) {
              name = `${name} - ${sizeStr}`;
            }
          }
        } else if (targetSize && enrichedProduct.variants && enrichedProduct.variants.length > 0) {
          // Fallback to old variants array just in case
          const variant = enrichedProduct.variants.find(v => v.sizeName === targetSize);
          const rawVariant = (pDataObj.variants || []).find(v => v.sizeName === targetSize);
          if (variant) {
            basePriceObj = variant;
            if (rawVariant) rawBasePriceObj = rawVariant;
            if (variant.sizeName && !name.includes(variant.sizeName)) {
              name = `${name} - ${variant.sizeName}`;
            }
          }
        }

        // Fallback to first variant if root price is 0 and no variant was specified
        if (!targetSize && (!basePriceObj.price || basePriceObj.price === 0)) {
          const fallbackArray = targetUserRole === 'b2b' ?
            (enrichedProduct.b2b?.length ? enrichedProduct.b2b : enrichedProduct.variants) :
            (enrichedProduct.b2c?.length ? enrichedProduct.b2c : enrichedProduct.variants);
          const rawFallbackArray = targetUserRole === 'b2b' ?
            (pDataObj.b2b?.length ? pDataObj.b2b : pDataObj.variants) :
            (pDataObj.b2c?.length ? pDataObj.b2c : pDataObj.variants);
          if (fallbackArray && fallbackArray.length > 0) {
            basePriceObj = fallbackArray[0];
            if (rawFallbackArray && rawFallbackArray.length > 0) {
              rawBasePriceObj = rawFallbackArray[0];
            }
          }
        }

        // Calculate seller price based on target user role and quantity tiers
        rawPrice = targetUserRole === 'b2b'
          ? (rawBasePriceObj.sellerB2bPrice !== undefined && rawBasePriceObj.sellerB2bPrice !== null ? rawBasePriceObj.sellerB2bPrice : (rawBasePriceObj.b2bPrice || rawBasePriceObj.sellerPrice || rawBasePriceObj.price))
          : (rawBasePriceObj.sellerPrice !== undefined && rawBasePriceObj.sellerPrice !== null ? rawBasePriceObj.sellerPrice : rawBasePriceObj.price);

        if (targetUserRole === 'b2b' && basePriceObj.priceTiers && basePriceObj.priceTiers.length > 0) {
          const sortedTiers = [...basePriceObj.priceTiers].sort((a, b) => b.minQty - a.minQty);
          const applicableTier = sortedTiers.find(t => item.quantity >= t.minQty);
          if (applicableTier && rawBasePriceObj.priceTiers && rawBasePriceObj.priceTiers.length > 0) {
            const rawApplicableTier = rawBasePriceObj.priceTiers.find(t => t.minQty === applicableTier.minQty);
            if (rawApplicableTier) {
              rawPrice = rawApplicableTier.sellerPrice !== undefined ? rawApplicableTier.sellerPrice : rawApplicableTier.price;
            }
          }
        }

        const effectiveSellerId = productData.sellerId || productData.seller;
        if (effectiveSellerId && !options.quoteOnly) {
          const seller = await SellerModel.findById(effectiveSellerId);
          if (seller) {
            sellerInfo = {
              sellerId: seller._id,
              name: seller.name || seller.storeName,
              phone: seller.phone,
              address: seller.pickupLocation?.address || seller.businessAddress,
              lat: seller.pickupLocation?.lat,
              lng: seller.pickupLocation?.lng,
              gstNumber: seller.gstNumber
            };
          }
        }
      }

      const itemPackagingType = rawBasePriceObj?.packagingType || productData?.packagingType || productData?.unit || 'BAG';
      const itemMeasurementBasis = rawBasePriceObj?.measurementBasis || rawBasePriceObj?.measurementUnit || productData?.measurementBasis || productData?.measurementUnit || 'KG';
      const packageSize = targetUserRole === 'b2b'
        ? rawBasePriceObj?.packetSize || rawBasePriceObj?.sizeName || productData?.unitSize
        : targetSize || productData?.unitSize || item.unitSize;
      const itemUnitSize = extractUnitSize(
        rawBasePriceObj?.unitSize || rawBasePriceObj?.sizeValue || packageSize,
        1
      );
      const itemPriceBasis = rawBasePriceObj?.priceBasis || productData?.priceBasis || (rawBasePriceObj?.isPackagePrice ? 'per_package' : 'per_unit');
      const itemGstPercent = rawBasePriceObj?.gstPercent !== undefined && rawBasePriceObj?.gstPercent !== null ? rawBasePriceObj.gstPercent : (productData?.gstPercent || 0);
      const itemStock = rawBasePriceObj?.stock !== undefined ? rawBasePriceObj.stock : (productData?.stock || 0);
      const itemVariantId = (basePriceObj && basePriceObj !== enrichedProduct) ? (basePriceObj._id || null) : null;

      const commRule = productData ? findCategoryCommission(commissions, productData.categoryId, itemPackagingType, itemMeasurementBasis, validatedOrderPincode, {
        strictPincode: true,
        locationId: orderLocationId
      }) : null;
      const commType = commRule ? (commRule.commissionType || 'flat') : 'flat';
      const commVal = commRule ? (Number(commRule.commissionValue) || 0) : 0;
      const commUnit = commRule?.unit || itemMeasurementBasis;

      const breakdown = calculatePricingBreakdown({
        sellerUnitPrice: Number(rawPrice) || 0,
        sellerPrice: Number(rawPrice) || 0,
        sellerPricePerBaseUnit: rawBasePriceObj?.sellerPricePerBaseUnit,
        sellerPricePerProductUnit: rawBasePriceObj?.sellerPricePerProductUnit,
        priceBasis: itemPriceBasis,
        packagingType: itemPackagingType,
        measurementBasis: itemMeasurementBasis,
        unit: itemPackagingType,
        measurementUnit: itemMeasurementBasis,
        commissionUnit: commUnit,
        commissionType: commType,
        commissionValue: Number(commVal) || 0,
        unitSize: itemUnitSize,
        gstPercent: itemGstPercent,
        quantity: item.quantity,
        availableStock: itemStock,
        isB2B: targetUserRole === 'b2b'
      });

      calculatedTotal += breakdown.finalCustomerAmount;
      calculatedTotalWithoutCommissions += (breakdown.totalSellerAmount + breakdown.totalGst);
      totalGstCollected += breakdown.totalGst;
      totalCommissionCollected += breakdown.totalCommission;

      return {
        // Section 9 Immutable Pricing Snapshot
        productId: pId,
        variantId: itemVariantId,
        variantSize: targetSize,
        name: name || 'Unknown Product',
        quantity: item.quantity,
        orderedQuantity: item.quantity,
        packagingType: breakdown.packagingType,
        measurementBasis: breakdown.measurementBasis,
        productUnitSize: breakdown.unitSize,
        unitSize: breakdown.unitSize,
        sellerPriceBasis: breakdown.sellerPriceBasis,
        sellerPricePerBaseUnit: breakdown.sellerPricePerBaseUnit,
        sellerPricePerPackage: breakdown.sellerPricePerPackage,
        sellerPricePerProductUnit: breakdown.sellerPricePerProductUnit,
        adminCommissionRate: breakdown.adminCommissionRate,
        adminCommissionPerBaseUnit: breakdown.adminCommissionPerBaseUnit,
        commissionMeasurementUnit: breakdown.commissionMeasurementUnit,
        commissionPerPackage: breakdown.commissionPerPackage,
        commissionPerProductUnit: breakdown.commissionPerProductUnit,
        orderedQuantity: item.quantity,
        totalMeasurementQuantity: breakdown.totalMeasurementQuantity,
        totalProductWeight: breakdown.totalProductWeight,
        totalSellerAmount: breakdown.totalSellerAmount,
        totalSellerPrice: breakdown.totalSellerAmount,
        totalCommission: breakdown.totalCommission,
        subtotal: breakdown.subtotal,
        gstRate: breakdown.gstRate,
        gstPercent: breakdown.gstPercent,
        gstAmount: breakdown.totalGst,
        totalGst: breakdown.totalGst,
        finalCustomerAmount: breakdown.finalCustomerAmount,
        finalCustomerPrice: breakdown.finalCustomerAmount,
        price: breakdown.unitCustomerPrice,
        unitCustomerPrice: breakdown.unitCustomerPrice,
        customerUnitBasePrice: breakdown.customerUnitBasePrice,
        normalPrice: breakdown.sellerPricePerProductUnit,
        sellerUnitPrice: breakdown.sellerPricePerProductUnit,
        unitCommission: breakdown.commissionPerProductUnit,
        commissionType: breakdown.commissionType,
        commissionValue: breakdown.adminCommissionRate,
        commissionRate: breakdown.adminCommissionRate,
        commissionAmount: breakdown.commissionPerProductUnit,
        availableStock: breakdown.availableStock,
        stockTotalCommission: breakdown.stockTotalCommission,
        sellingUnit: breakdown.packagingType,
        unit: breakdown.packagingType,
        measurementUnit: breakdown.measurementBasis,
        totalMeasurement: breakdown.totalMeasurementQuantity,
        commissionBasis: breakdown.commissionMeasurementUnit,
        image: image,
        note: item.note ? String(item.note).trim() : null,
        seller: sellerInfo,
        product: {
          name: name || 'Unknown Product',
          image: image,
          imageUrl: image
        }
      };
    }));

    // --- Minimum Bill Amount Enforcement ---
    const db = (req.db && req.db.db) ? req.db.db : mongoose.connection.db;
    let minBillAmount = 2000; // Default ₹2,000
    const minBillKey = targetUserRole === 'b2b' ? 'minimumBillAmountB2B' : 'minimumBillAmountB2C';
    try {
      const setting = await db.collection('settings').findOne({ key: minBillKey });
      if (setting && typeof setting.value === 'number') {
        minBillAmount = setting.value;
      } else {
        // Fallback to legacy key if new specific keys aren't found yet
        const legacySetting = await db.collection('settings').findOne({ key: 'minimumBillAmount' });
        if (legacySetting && typeof legacySetting.value === 'number') minBillAmount = legacySetting.value;
      }
    } catch (e) { /* use default */ }

    // If minBillAmount is 0, we don't need to enforce it
    if (minBillAmount > 0 && calculatedTotal < minBillAmount) {
      return res.status(400).json({
        message: `Minimum bill amount is ₹${minBillAmount}. Your current total is ₹${calculatedTotal.toFixed(2)}.`,
        minimumBillAmount: minBillAmount,
        currentTotal: calculatedTotal
      });
    }
    // --- End Minimum Bill Check ---

    const pricing = await priceOrder(targetUserRole, shippingAddress, calculatedTotal);
    if (targetUserRole === 'b2b' && !isSalesOrder) {
      const customer = String(targetUserId);
      const destination = JSON.stringify([shippingAddress.address, shippingAddress.city, shippingAddress.state, shippingAddress.pincode]);
      if (options.quoteOnly) {
        // Keep the approved fee stable while the customer is in Razorpay.
        const quoteToken = jwt.sign({
          customer, destination, subtotal: pricing.subtotal, deliveryCharge: pricing.deliveryCharge
        }, process.env.JWT_SECRET, { audience: 'delivery-quote', expiresIn: '15m' });
        res.set('Cache-Control', 'no-store');
        return res.json({ ...pricing, quoteToken });
      }
      if (paymentMethod === 'Razorpay' && req.body.quoteToken) {
        let quote;
        try {
          quote = jwt.verify(req.body.quoteToken, process.env.JWT_SECRET, { audience: 'delivery-quote' });
        } catch {
          return res.status(409).json({ message: 'Delivery quote expired. Review checkout again.' });
        }
        if (quote.customer !== customer || quote.destination !== destination || quote.subtotal !== pricing.subtotal) {
          return res.status(409).json({ message: 'The delivery address or cart value changed during payment.' });
        }
        pricing.deliveryCharge = quote.deliveryCharge;
        pricing.totalAmount = round2(pricing.subtotal + quote.deliveryCharge);
      }
      if (totalAmount !== pricing.totalAmount ||
          (req.body.deliveryCharge !== undefined && req.body.deliveryCharge !== pricing.deliveryCharge)) {
        return res.status(409).json({ message: 'The payable amount changed. Review checkout before ordering.' });
      }
    }

    // Generate pickup OTPs for all seller orders.
    const globalPickupOtp = generateOTP(6);
    const uniqueSellerIds = [...new Set(enrichedItems.filter(i => i.seller?.sellerId).map(i => i.seller.sellerId.toString()))];
    const isMultiSeller = uniqueSellerIds.length > 1;

    const sellerPickups = uniqueSellerIds.map(id => ({
      sellerId: id,
      status: 'Pending',
      pickupCode: isMultiSeller ? generateOTP(6) : globalPickupOtp
    }));

    let finalDeliverySlot = deliverySlot;
    if (isSalesOrder && typeof deliverySlot === 'string') {
      const [startTime, endTime] = deliverySlot.split(' - ');
      finalDeliverySlot = { startTime, endTime };
    }
    let locationIdForCheck = req.locationId || req.user.locationId;
    let isBangalore = true;
    if (locationIdForCheck && finalDeliverySlot) {
      const LocationModel = req.models?.Location || require('../models/Location');
      const loc = await LocationModel.findById(locationIdForCheck);
      if (loc && !loc.name.toLowerCase().includes('bangalore') && !loc.name.toLowerCase().includes('bengaluru')) {
        isBangalore = false;
      }
    }

    if (!isBangalore && finalDeliverySlot && finalDeliverySlot.startTime) {
      const currentDay = new Date().getDay(); // 0 is Sunday, 6 is Saturday
      let deliveryDay = '';
      if ([6, 0, 1, 2].includes(currentDay)) { // Saturday, Sunday, Monday, Tuesday
        deliveryDay = 'Wednesday';
      } else { // Wednesday, Thursday, Friday
        deliveryDay = 'Saturday';
      }

      if (finalDeliverySlot.startTime !== '*' && !finalDeliverySlot.startTime.includes(deliveryDay)) {
        finalDeliverySlot.startTime = `${deliveryDay}, ${finalDeliverySlot.startTime}`;
      }
    }

    const calculatedTotalWithoutCommissionsRounded = round2(calculatedTotalWithoutCommissions);
    const totalCommissionCollectedRounded = round2(totalCommissionCollected);
    const totalGstCollectedRounded = round2(totalGstCollected);

    const CounterModel = scopedModels.Counter || getModels(req).Counter;
    const orderNumber = await getNextOrderNumber(CounterModel, OrderModel);
    const { invoiceSequence, orderRef, invoiceNumber } = await assignInvoiceDetails(OrderModel);

    const order = new OrderModel({
      orderNumber,
      userId: targetUserId,
      type: targetUserRole === 'b2b' ? 'b2b' : 'b2c',
      items: enrichedItems,
      totalAmount: pricing.totalAmount,
      deliveryCharge: pricing.deliveryCharge,
      totalAmountWithoutCommissions: calculatedTotalWithoutCommissionsRounded,
      totalCommissionAmount: totalCommissionCollectedRounded,
      totalGstAmount: totalGstCollectedRounded,
      shippingAddress,
      paymentMethod,
      paymentStatus: (paymentMethod === 'COD' || paymentMethod === 'Cash at Delivery' || paymentMethod === 'UPI at Delivery') ? 'Pending' : 'Completed',
      orderStatus: 'Pending',
      pickupCode: globalPickupOtp,
      sellerPickups: sellerPickups,
      deliveryOtp: null,
      deliverySlot: finalDeliverySlot,
      placedBySalesAssociate: isSalesOrder,
      salesAssociateId: salesAssociateId,
      ...(placedBySalesperson ? { salesAssociateName: req.user.name, salesDeliveryOtpIssued: true } : {}),
      invoiceSequence,
      orderRef,
      invoiceNumber
    });

    const salesOtp = placedBySalesperson ? generate6DigitOTP() : null;
    if (salesOtp) {
      order.salesDeliveryOtpHash = await bcrypt.hash(salesOtp, 10);
      order.salesDeliveryOtpEncrypted = encryptSalesDeliveryOtp(order, salesOtp);
    }
    const createdOrder = await order.save();

    // Decrease stock for each item now that the order is successfully created
    for (const item of enrichedItems) {
      const result = await adjustProductStock(ProductModel, item.productId, item.variantSize, -item.quantity, targetUserRole);
      await checkAndNotifyLowStock(result, item, req);
    }

    if (salesOtp) {
      const obj = createdOrder.toObject();
      delete obj.salesDeliveryOtpHash;
      delete obj.salesDeliveryOtpEncrypted;
      const payload = { ...obj, deliveryOtp: salesOtp };
      res.set('Cache-Control', 'private, no-store');
      return res.status(201).json(options.wrapOrderResponse ? { ...payload, order: payload } : payload);
    }
    if (options.wrapOrderResponse) {
      const obj = createdOrder.toObject ? createdOrder.toObject() : createdOrder;
      return res.status(201).json({ ...obj, order: createdOrder });
    }
    res.status(201).json(createdOrder);
  } catch (error) {
    console.error('Order creation error:', error);
    res.status(500).json({ message: error.message });
  }
};

router.post('/delivery-quote', protect, (req, res) => {
  if (req.user.role !== 'b2b') return res.status(403).json({ message: 'B2B customer account required.' });
  return handleCreateOrder(req, res, { quoteOnly: true });
});
router.post('/', protect, (req, res) => handleCreateOrder(req, res));

// @route   GET /api/orders/myorders
// @desc    Get logged in user orders
// @access  Private
router.get('/myorders', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const orders = await OrderModel.find({ userId: req.user._id })
      .select('-sellerReturnPickups.returnOtp')
      .populate('cashPersonId')
      .sort({ createdAt: -1 });

    // Safeguard: ensure returnCustomerOtp is generated and preserved whenever an order has an active return awaiting pickup
    for (const ord of orders) {
      if (ensureReturnCustomerOtp(ord)) {
        try {
          await ord.save({ validateModifiedOnly: true });
        } catch (saveErr) {
          console.warn('[GET /api/orders/myorders] Could not persist generated returnCustomerOtp:', saveErr.message);
        }
      }
    }

    const responseOrders = orders.map(ord => {
      const obj = ord.toObject ? ord.toObject() : { ...ord };
      obj.deliveryCharge = obj.deliveryCharge ?? 0;
      obj.deliveryOtp = obj.deliveryOtp ?? null;
      obj.returnCustomerOtp = obj.returnCustomerOtp ?? null;
      obj.returnCustomerOtpExpiresAt = obj.returnCustomerOtpExpiresAt ?? null;
      return obj;
    });

    res.json(responseOrders);
  } catch (error) {
    console.error('Fetch orders error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/admin/all
// @desc    Get all orders (Admin only)
// @access  Private
router.get('/admin/all', protect, async (req, res) => {
  try {
    const regularOrders = { placedBySalesAssociate: { $ne: true }, salesAssociateId: null };
    const salesOrders = { placedBySalesAssociate: true, salesDeliveryOtpIssued: true, type: 'b2b' };
    const canViewSalesOrders = req.admin && !['sales', 'cash_collector'].includes(req.admin.role) && req.portal !== 'B2C';
    if (req.locationId && (req.portal === 'B2B' || req.portal === 'B2C')) {
      const { User: UserModel } = getModels(req);
      const userFilter = { role: req.portal.toLowerCase() };
      const users = await UserModel.find(userFilter).select('_id');
      const userIds = users.map(u => u._id);
      regularOrders.userId = { $in: userIds };
    }
    const orderFilter = canViewSalesOrders ? { $or: [regularOrders, salesOrders] } : regularOrders;

    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      let orders = await aggregateGET('Order', req, orderFilter, ['userId', 'driverId', 'returnDriverId', 'cashPersonId', 'items.productId', 'items.seller.sellerId'], '', { createdAt: -1 });
      if (canViewSalesOrders) {
        const defaultSales = await Order.find(salesOrders)
          .populate('userId', 'name email role phone businessName')
          .populate('driverId returnDriverId', 'name phone vehicleNo vehicleDetails')
          .populate('cashPersonId', 'name phone')
          .populate('items.productId', 'name image imageUrl')
          .populate('items.seller.sellerId', 'name businessName storeName companyName')
          .lean();
        const listed = new Set(orders.map(order => String(order._id)));
        orders.push(...defaultSales.filter(order => !listed.has(String(order._id))));
        orders.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      }
      if (req.portal === 'B2B' || req.portal === 'B2C') {
        const targetRole = req.portal.toLowerCase();
        orders = orders.filter((order) => {
          const role = String(order.userId?.role || order.type || '').toLowerCase();
          return role === targetRole;
        });
      }
      res.json(orders);
    } else {
      const { Order: OrderModel } = getModels(req);
      const orders = await OrderModel.find(orderFilter)
        .populate('userId', 'name email role bankDetails phone businessName companyName gstNumber')
        .populate('driverId', 'name phone vehicleNo vehicleDetails')
        .populate('returnDriverId', 'name phone vehicleNo vehicleDetails')
        .populate('cashPersonId', 'name phone')
        .populate('items.productId').populate('items.seller.sellerId', 'name businessName storeName companyName qrCodeDoc qrOption')
        .sort({ createdAt: -1 });
      res.json(orders);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Helper to build normalized pickup points for an order
const buildOrderPickupPoints = (order) => {
  const sellerMap = new Map();
  const sellerPickups = Array.isArray(order.sellerPickups) ? order.sellerPickups : [];

  (order.items || []).forEach(item => {
    const sellerObj = item.seller?.sellerId && typeof item.seller.sellerId === 'object' ? item.seller.sellerId : null;
    const rawSellerId = sellerObj?._id || item.seller?.sellerId || item.sellerId || item.productId?.sellerId;
    const sellerIdStr = rawSellerId ? rawSellerId.toString() : `unknown-${item.seller?.name || 'seller'}`;

    if (!sellerMap.has(sellerIdStr)) {
      const spEntry = sellerPickups.find(sp => sp.sellerId && sp.sellerId.toString() === sellerIdStr);
      const name = sellerObj?.businessName || sellerObj?.storeName || sellerObj?.name || item.seller?.name || 'Merchant Partner';
      const phone = sellerObj?.phone || item.seller?.phone || '';
      const address = item.seller?.address || sellerObj?.pickupLocation?.address || sellerObj?.businessAddress || 'Pickup address not specified';
      const lat = item.seller?.lat ?? sellerObj?.pickupLocation?.lat ?? null;
      const lng = item.seller?.lng ?? sellerObj?.pickupLocation?.lng ?? null;

      sellerMap.set(sellerIdStr, {
        sellerId: rawSellerId || null,
        sellerName: name,
        sellerPhone: phone,
        pickupAddress: address,
        lat,
        lng,
        pickupCode: spEntry?.pickupCode || order.pickupCode || '',
        pickupStatus: spEntry?.status || order.orderStatus || 'Pending',
        items: []
      });
    }

    sellerMap.get(sellerIdStr).items.push({
      name: item.name || item.productId?.name || 'Product',
      quantity: item.quantity || 1,
      variantSize: item.variantSize || ''
    });
  });

  return Array.from(sellerMap.values());
};

// @route   GET /api/orders/admin/pickups
// @desc    Get all pickup records with seller pickup points, OTPs, and driver assignments (Admin)
// @access  Private (Admin)
router.get('/admin/pickups', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Admin authorization required' });
    }

    const regularOrders = { placedBySalesAssociate: { $ne: true }, salesAssociateId: null };
    if (req.locationId && (req.portal === 'B2B' || req.portal === 'B2C')) {
      const { User: UserModel } = getModels(req);
      const users = await UserModel.find({ role: req.portal.toLowerCase() }).select('_id');
      regularOrders.userId = { $in: users.map(u => u._id) };
    }
    const orderFilter = req.admin && !['sales', 'cash_collector'].includes(req.admin.role) && req.portal !== 'B2C'
      ? { $or: [regularOrders, { placedBySalesAssociate: true, salesDeliveryOtpIssued: true, type: 'b2b' }] }
      : regularOrders;

    let orders = [];
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      orders = await aggregateGET('Order', req, orderFilter, ['userId', 'driverId', 'returnDriverId', 'items.productId', 'items.seller.sellerId'], '', { createdAt: -1 });
      if (req.portal === 'B2B' || req.portal === 'B2C') {
        const targetRole = req.portal.toLowerCase();
        orders = orders.filter((order) => {
          const role = String(order.userId?.role || order.type || '').toLowerCase();
          return role === targetRole;
        });
      }
    } else {
      const { Order: OrderModel } = getModels(req);
      orders = await OrderModel.find(orderFilter)
        .populate('userId', 'name email role phone businessName companyName')
        .populate('driverId', 'name phone vehicleNo vehicleDetails cashManagement')
        .populate('returnDriverId', 'name phone vehicleNo vehicleDetails')
        .populate('items.productId', 'name sellerId')
        .populate('items.seller.sellerId', 'name businessName storeName companyName phone businessAddress pickupLocation')
        .sort({ createdAt: -1 })
        .lean();
    }

    const enrichedPickups = (orders || []).map(order => {
      const pickupPoints = buildOrderPickupPoints(order);
      const isReturnPickup = (order.returnStatus === 'Approved') ||
        ['Return Driver Assigned', 'Out for Return', 'Return Picked Up'].includes(order.orderStatus) ||
        (order.items || []).some(i => ['Return Approved', 'Picked Up from Customer', 'Returned to Seller'].includes(i.returnStatus));
      const userRole = String(order.userId?.role || '').toLowerCase();
      const customerSegment = userRole === 'b2b' ? 'B2B' : 'B2C';

      return {
        _id: order._id,
        orderNumber: order.orderNumber || null,
        orderRef: order.orderRef || (order.orderNumber ? String(order.orderNumber).padStart(5, '0') : order._id.toString().slice(-6).toUpperCase()),
        orderStatus: order.orderStatus,
        returnStatus: order.returnStatus || 'None',
        isReturnPickup,
        customerSegment,
        pickupCode: order.pickupCode || '',
        deliveryOtp: order.deliveryOtp || null,
        returnCustomerOtp: order.returnCustomerOtp || null,
        sellerReturnPickups: order.sellerReturnPickups || [],
        pickupPoints,
        driverId: order.driverId || null,
        returnDriverId: order.returnDriverId || null,
        customer: {
          name: order.userId?.businessName || order.userId?.companyName || order.userId?.name || order.shippingAddress?.name || 'Customer',
          phone: order.userId?.phone || order.shippingAddress?.phone || '',
          role: userRole || 'b2c',
          address: order.shippingAddress ? `${order.shippingAddress.addressLine || ''}, ${order.shippingAddress.city || ''} ${order.shippingAddress.pincode || ''}`.trim() : ''
        },
        totalAmount: order.totalAmount || 0,
        paymentMethod: order.paymentMethod || 'COD',
        deliverySlot: order.deliverySlot || null,
        locationId: order.locationId || req.locationId || null,
        locationName: order.locationName || null,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt
      };
    });

    // Prioritize B2B orders first, then newest first
    enrichedPickups.sort((a, b) => {
      const aB2B = a.customerSegment === 'B2B' ? 0 : 1;
      const bB2B = b.customerSegment === 'B2B' ? 0 : 1;
      if (aB2B !== bB2B) return aB2B - bB2B;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });

    res.json(enrichedPickups);
  } catch (error) {
    console.error('Fetch admin pickups error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/pickup-status
// @desc    Update pickup status for a specific seller or entire order (Admin)
// @access  Private (Admin)
router.put('/:id/pickup-status', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Admin authorization required' });
    }

    const { status, sellerId } = req.body;
    if (!status) {
      return res.status(400).json({ message: 'Status is required' });
    }

    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const previousStatus = order.orderStatus;

    if (sellerId) {
      if (!order.sellerPickups) order.sellerPickups = [];
      let sp = order.sellerPickups.find(p => p.sellerId && p.sellerId.toString() === sellerId.toString());
      if (!sp) {
        sp = { sellerId, status, pickupCode: order.pickupCode || generateOTP(6) };
        order.sellerPickups.push(sp);
      } else {
        sp.status = status;
      }

      // Sync global orderStatus if all sellers reached this status or single seller
      const allMatch = order.sellerPickups.length <= 1 || order.sellerPickups.every(p => p.status === status);
      if (allMatch) {
        order.orderStatus = status;
      }
    } else {
      order.orderStatus = status;
      if (Array.isArray(order.sellerPickups) && order.sellerPickups.length > 0) {
        order.sellerPickups.forEach(sp => {
          sp.status = status;
        });
      }
    }

    await order.save();

    if (previousStatus !== order.orderStatus || sellerId) {
      await recordSellerHistoryEvent(req, order, {
        sellerIds: sellerId ? [sellerId] : undefined,
        activityType: 'pickups',
        activity: `Pickup ${status}`,
        fromStatus: previousStatus,
        status: status,
        occurredAt: order.updatedAt || new Date(),
        description: `Pickup status updated to ${status} by Admin`
      });
    }

    emitOrderRealtimeUpdate(order, 'update');
    res.json(order);
  } catch (error) {
    console.error('Update pickup status error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/:id/verify-pickup-otp
// @desc    Driver verifies 6-digit Seller Pickup OTP when collecting package from seller
// @access  Private (Assigned Driver or Admin)
router.post('/:id/verify-pickup-otp', protect, async (req, res) => {
  try {
    const { otp, sellerId } = req.body;
    if (!otp) {
      return res.status(400).json({ message: 'Please provide the 6-digit Seller Pickup OTP.' });
    }

    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    const isAssignedDriver = req.user?.role === 'driver' && order.driverId?.toString() === req.user._id.toString();
    if (!isAdmin && !isAssignedDriver) {
      return res.status(403).json({ message: '403 Forbidden: Only the assigned driver or admin can verify seller pickup OTP.' });
    }

    if (['Delivered', 'Cancelled'].includes(order.orderStatus)) {
      return res.status(400).json({ message: `Cannot verify pickup for an order that is ${order.orderStatus}.` });
    }

    if (order.pickupCodeExpiresAt && new Date() > new Date(order.pickupCodeExpiresAt)) {
      return res.status(400).json({ message: 'Seller Pickup OTP has expired.' });
    }

    const cleanOtp = String(otp).trim();
    if (!Array.isArray(order.sellerPickups) || order.sellerPickups.length === 0) {
      if (sellerId) {
        const cleanSellerId = sellerId.toString();
        const belongsToOrder =
          (order.sellerId && order.sellerId.toString() === cleanSellerId) ||
          (Array.isArray(order.items) && order.items.some(item => item.seller?.sellerId?.toString() === cleanSellerId));
        if (!belongsToOrder) {
          return res.status(400).json({ message: 'Seller ID does not belong to this order.' });
        }
      }
      if (order.pickupCodeVerifiedAt) {
        return res.status(400).json({ message: 'Pickup OTP has already been verified.' });
      }
      if (!order.pickupCode || String(order.pickupCode).trim() !== cleanOtp) {
        return res.status(400).json({ message: 'Invalid Seller Pickup OTP.' });
      }
      const prevStatus = order.orderStatus;
      order.orderStatus = 'Picked Up';
      order.pickupCode = null; // Invalidate to prevent reuse
      order.pickupCodeVerifiedAt = new Date();
      await order.save();
      await recordSellerHistoryEvent(req, order, {
        activityType: 'pickups',
        activity: 'Pickup Completed',
        fromStatus: prevStatus,
        status: 'Picked Up',
        occurredAt: new Date(),
        description: 'Seller pickup OTP verified and package collected'
      });
      emitOrderRealtimeUpdate(order, 'update');
      return res.json({ success: true, message: 'Seller pickup OTP verified', order });
    }

    // Multi-seller or single-seller sellerPickups array
    let sp = sellerId
      ? order.sellerPickups.find(p => p.sellerId && p.sellerId.toString() === sellerId.toString())
      : (order.sellerPickups.length === 1 ? order.sellerPickups[0] : null);

    if (!sp) {
      return res.status(400).json({ message: 'sellerId is required for multi-seller pickup verification, or seller pickup not found.' });
    }

    if (sp.pickupCode === null && ['Picked Up', 'Out for Delivery', 'Delivered'].includes(sp.status)) {
      return res.status(400).json({ message: 'Pickup OTP already verified for this seller.' });
    }

    const expectedOtp = String(sp.pickupCode || order.pickupCode || '').trim();
    if (!expectedOtp || expectedOtp !== cleanOtp) {
      return res.status(400).json({ message: 'Invalid Seller Pickup OTP.' });
    }

    const prevStatus = sp.status;
    sp.status = 'Picked Up';
    sp.pickupCode = null; // Invalidate to prevent reuse

    const allPickedUp = order.sellerPickups.every(p => ['Picked Up', 'Out for Delivery', 'Delivered'].includes(p.status));
    if (allPickedUp) {
      order.orderStatus = 'Picked Up';
    }

    await order.save();
    await recordSellerHistoryEvent(req, order, {
      sellerIds: sp.sellerId ? [sp.sellerId] : undefined,
      activityType: 'pickups',
      activity: 'Pickup Completed',
      fromStatus: prevStatus,
      status: 'Picked Up',
      occurredAt: new Date(),
      description: 'Seller pickup OTP verified and package collected from seller'
    });

    emitOrderRealtimeUpdate(order, 'update');
    res.json({ success: true, message: 'Seller pickup OTP verified', order });
  } catch (error) {
    console.error('Verify pickup OTP error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/bulk-print-status
// @desc    Update isPrinted status for multiple orders
// @access  Private
router.post('/bulk-print-status', protect, async (req, res) => {
  try {
    const { orderIds } = req.body;
    if (!orderIds || !Array.isArray(orderIds)) {
      return res.status(400).json({ message: 'orderIds array is required' });
    }
    const { Order: OrderModel } = getModels(req);
    await OrderModel.updateMany(
      { _id: { $in: orderIds } },
      { $set: { isPrinted: true } }
    );
    res.json({ message: 'Orders marked as printed' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/assigned-cash
// @desc    Get orders assigned to the logged-in cash collector
router.get('/assigned-cash', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const orders = await OrderModel.find({ cashPersonId: req.user._id })
      .populate('userId', 'name email phone businessName companyName')
      .populate('driverId', 'name phone vehicleNo vehicleDetails')
      .sort({ createdAt: -1 });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/driver/assigned
// @desc    Get orders assigned to the logged-in driver
router.get('/driver/assigned', protect, async (req, res) => {
  try {
    const { Order: OrderModel, User: UserModel } = getModels(req);
    const orders = await OrderModel.find({
      $or: [
        {
          driverId: req.user._id,
          orderStatus: { $in: ['Packed', 'Shipped', 'Picked Up', 'Out for Delivery', 'Confirmed', 'Accepted', 'Pending'] }
        },
        {
          returnDriverId: req.user._id,
          returnStatus: { $in: ['Requested', 'Approved'] }
        }
      ]
    })
      .populate('driverId', 'name phone vehicleNo vehicleDetails')
      .populate('returnDriverId', 'name phone vehicleNo vehicleDetails')
      .populate('cashPersonId', 'name phone')
      .sort({ createdAt: -1 });

    const customerIds = [...new Set(orders.map(order => order.userId?.toString()).filter(Boolean))];
    const customers = customerIds.length
      ? await UserModel.find({ _id: { $in: customerIds } }).select('businessName').lean()
      : [];
    const businessNames = new Map(customers.map(customer => [String(customer._id), customer.businessName]));

    // Map orderStatus for return orders so they don't get hidden by the 'delivered' filter in the app
    const modifiedOrders = orders.map(order => {
      const orderObj = order.toObject();
      orderObj.businessName = businessNames.get(String(order.userId)) ?? null;
      if (orderObj.returnDriverId && orderObj.returnDriverId._id.toString() === req.user._id.toString()) {
        if (orderObj.orderStatus === 'Delivered') {
          orderObj.orderStatus = 'Return Pickup';
        }

        // Flag for the Flutter app
        orderObj.isReturn = true;

        // 1. Show only returned items
        orderObj.items = orderObj.items.filter(i =>
          i.returnStatus === 'Return Requested' ||
          i.returnStatus === 'Return Approved' ||
          i.returnStatus === 'Picked Up from Customer'
        );

        if (orderObj.items.length > 0) {
          // 2. Swap addresses
          const originalCustomerAddress = orderObj.shippingAddress;
          const customerName = orderObj.userId?.name || 'Customer';
          const customerPhone = originalCustomerAddress?.phone || orderObj.userId?.phone;

          // In Mongoose, seller info is either in `item.seller` object or flat `item.sellerName`
          const firstItem = orderObj.items[0];
          const originalSeller = firstItem.seller || {
            name: firstItem.sellerName,
            address: firstItem.sellerAddress,
            phone: firstItem.sellerPhone,
            lat: firstItem.sellerLat,
            lng: firstItem.sellerLng
          };

          // Make the customer the "pickup location" (Seller list in app)
          orderObj.items.forEach(item => {
            item.seller = {
              sellerId: orderObj.userId?._id || 'customer-id',
              name: customerName,
              address: `${originalCustomerAddress?.address || ''}, ${originalCustomerAddress?.city || ''}, ${originalCustomerAddress?.state || ''} - ${originalCustomerAddress?.pincode || ''}`,
              phone: customerPhone,
              lat: originalCustomerAddress?.lat,
              lng: originalCustomerAddress?.lng
            };
          });

          // Make the seller the "delivery location" (shippingAddress in app)
          if (originalSeller) {
            orderObj.shippingAddress = {
              name: originalSeller.name || 'Seller',
              address: originalSeller.address || 'Seller Address',
              city: originalSeller.city || '',
              state: originalSeller.state || '',
              pincode: originalSeller.pincode || '',
              phone: originalSeller.phone || '',
              email: originalSeller.email || '',
              lat: originalSeller.lat,
              lng: originalSeller.lng
            };
            orderObj.userId = {
              name: originalSeller.name || 'Seller',
              phone: originalSeller.phone || ''
            };
          }
        }
      }
      if (req.user.role === 'driver') {
        // Driver must collect the 6-digit OTP from the customer directly; do not expose it in driver's query response!
        orderObj.deliveryOtp = undefined;
        orderObj.otpVerificationRequired = true;
      }
      return orderObj;
    });

    res.json(modifiedOrders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/driver/history
// @desc    Get order history for the logged-in driver
router.get('/driver/history', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const orders = await OrderModel.find({
      $or: [
        {
          driverId: req.user._id,
          orderStatus: 'Delivered'
        },
        {
          returnDriverId: req.user._id,
          returnStatus: 'Completed'
        }
      ]
    }).sort({ updatedAt: -1 });
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/:id
// @desc    Get single order details by ID (Customer owner, Admin, or assigned Driver/Cash Collector)
// @access  Private
router.get('/:id', protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid order ID' });
    }

    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id)
      .select('-sellerReturnPickups.returnOtp')
      .populate('userId', 'name email phone businessName companyName')
      .populate('driverId', 'name phone vehicleNo vehicleDetails currentLocation')
      .populate('returnDriverId', 'name phone vehicleNo vehicleDetails')
      .populate('cashPersonId', 'name phone');

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const ownerId = order.userId?._id ? order.userId._id.toString() : order.userId?.toString();
    const isOwner = ownerId === req.user._id.toString();
    const isAdmin = (!!req.admin && req.admin.role !== 'sales') || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    const isAssignedSales = req.user?.role === 'sales' && order.salesAssociateId?.toString() === req.user._id.toString();
    const isDriver = req.user?.role === 'driver' && (
      order.driverId?._id?.toString() === req.user._id.toString() ||
      order.driverId?.toString() === req.user._id.toString() ||
      order.returnDriverId?._id?.toString() === req.user._id.toString() ||
      order.returnDriverId?.toString() === req.user._id.toString()
    );
    const isCollector = order.cashPersonId?._id?.toString() === req.user._id.toString() || order.cashPersonId?.toString() === req.user._id.toString();

    if (!isOwner && !isAdmin && !isAssignedSales && !isDriver && !isCollector) {
      return res.status(403).json({ message: 'Not authorized to view this order' });
    }

    if (ensureReturnCustomerOtp(order)) {
      try {
        await order.save({ validateModifiedOnly: true });
      } catch (saveErr) {
        console.warn('[GET /api/orders/:id] Could not persist generated returnCustomerOtp:', saveErr.message);
      }
    }

    const obj = order.toObject ? order.toObject() : { ...order };
    if (isDriver && !isAdmin && !isOwner) {
      obj.deliveryOtp = undefined;
      obj.returnCustomerOtp = undefined;
    } else {
      obj.deliveryOtp = obj.deliveryOtp ?? null;
      obj.returnCustomerOtp = obj.returnCustomerOtp ?? null;
      obj.returnCustomerOtpExpiresAt = obj.returnCustomerOtpExpiresAt ?? null;
    }

    res.json(obj);
  } catch (error) {
    console.error('Get order by ID error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/ship
// @desc    Ship an order and assign driver
router.put('/:id/ship', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Only Admins have permission to assign drivers and dispatch orders.' });
    }

    const { Order: OrderModel, Driver: DriverModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    const previousDriverId = order.driverId?.toString() || '';
    const previousOrderStatus = order.orderStatus;

    if (['Delivered', 'Cancelled'].includes(order.orderStatus)) {
      return res.status(400).json({ message: `Cannot ship an order that is already ${order.orderStatus}.` });
    }

    // Status updates to Out for Delivery when admin dispatches, or Assigned when assigning for pickup
    order.driverId = req.body.driverId;
    if (req.body.outForDelivery === false) {
      if (['Pending', 'Confirmed', 'Accepted', 'Packed'].includes(order.orderStatus)) {
        order.orderStatus = 'Assigned';
      }
      if (order.sellerPickups && order.sellerPickups.length > 0) {
        order.sellerPickups.forEach(sp => {
          if (['Pending', 'Packed', 'Confirmed', 'Accepted', 'Processing'].includes(sp.status)) {
            sp.status = 'Assigned';
          }
        });
      }
    } else {
      order.orderStatus = 'Out for Delivery';
      if (order.sellerPickups && order.sellerPickups.length > 0) {
        order.sellerPickups.forEach(sp => {
          if (['Pending', 'Packed', 'Confirmed', 'Accepted', 'Processing', 'Assigned', 'Picked Up'].includes(sp.status)) {
            sp.status = 'Out for Delivery';
          }
        });
      }
      if (!order.salesDeliveryOtpIssued) {
        const otp = prepareOrderDeliveryOtp(order);
        await dispatchDeliveryOtpNotification({ order, otp, user: order.userId });
      }
    }
    await order.save();
    if (order.driverId && order.driverId.toString() !== previousDriverId) {
      const assignedDriver = await DriverModel.findById(order.driverId).select('name phone').lean();
      await recordSellerHistoryEvent(req, order, {
        activityType: 'pickups',
        activity: 'Driver Assigned',
        fromStatus: previousDriverId ? 'Assigned' : 'Not Assigned',
        status: 'Assigned',
        occurredAt: order.updatedAt || new Date(),
        description: assignedDriver?.name
          ? `Pickup assigned to ${assignedDriver.name}${assignedDriver.phone ? ` (${assignedDriver.phone})` : ''}`
          : 'Pickup assigned to the selected driver',
        metadata: assignedDriver ? {
          driverId: order.driverId.toString(),
          driverName: assignedDriver.name || '',
          driverPhone: assignedDriver.phone || ''
        } : { driverId: order.driverId.toString() }
      });
    }
    if (previousOrderStatus !== order.orderStatus && order.orderStatus === 'Out for Delivery') {
      await recordSellerHistoryEvent(req, order, {
        activityType: 'statusUpdates',
        activity: 'Order Out for Delivery',
        fromStatus: previousOrderStatus,
        status: order.orderStatus,
        occurredAt: order.updatedAt || new Date(),
        description: 'Order dispatched for delivery'
      });
    }
    emitOrderRealtimeUpdate(order, 'update');

    // Note: COD cash is credited to driver/collector wallet ONLY upon actual cash collection/delivery
    // (never prematurely at ship/dispatch time).
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/assign-cash
// @desc    Assign a cash member to an order (allowed at Packed, Out for Delivery, Delivered, etc.)
router.put('/:id/assign-cash', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Admin authorization required' });
    }

    const { Order: OrderModel, CashCollector: CashCollectorModel, Driver: DriverModel, Admin: AdminModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    if (order.orderStatus !== 'Delivered') {
      return res.status(400).json({ message: 'Cash Collector can be assigned only after order delivery.' });
    }

    const { cashPersonId } = req.body;
    if (!cashPersonId) {
      return res.status(400).json({ message: 'cashPersonId is required' });
    }

    order.cashPersonId = cashPersonId;
    order.codAssignedAt = new Date();
    if (!order.codCollectionStatus || order.codCollectionStatus === 'Not Collected') {
      order.codCollectionStatus = 'Pending';
    }
    await order.save();
    emitOrderRealtimeUpdate(order, 'update');

    const populatedOrder = await OrderModel.findById(order._id)
      .populate('userId', 'name email role businessName companyName')
      .populate('driverId', 'name phone vehicleNo vehicleDetails')
      .populate('cashPersonId', 'name phone')
      .lean();

    // Fallback lookup if cashPersonId is an Admin (cash_collector) or Driver rather than CashCollector doc
    if (populatedOrder && !populatedOrder.cashPersonId && order.cashPersonId) {
      const fallbackAdmin = await AdminModel.findById(order.cashPersonId).select('name phone').lean().catch(() => null);
      const fallbackDriver = !fallbackAdmin ? await DriverModel.findById(order.cashPersonId).select('name phone').lean().catch(() => null) : null;
      const resolved = fallbackAdmin || fallbackDriver;
      if (resolved) populatedOrder.cashPersonId = resolved;
    }

    res.json(populatedOrder);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/cancel
// @desc    Cancel an order
router.put('/:id/cancel', protect, async (req, res) => {
  try {
    const { Order: OrderModel, Product: ProductModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'role');
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const isCustomer = order.userId?._id?.toString() === req.user._id.toString();
    const isAdmin = !!req.admin || ['super_admin', 'normal_admin', 'manager', 'logistics', 'sales', 'b2b_admin', 'b2c_admin'].includes(req.user.role);
    const isDriver = req.user.role === 'driver' || order.driverId?.toString() === req.user._id.toString() || order.returnDriverId?.toString() === req.user._id.toString();

    // Drivers are strictly forbidden from cancelling orders
    if (isDriver && !isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Drivers are not permitted to cancel orders. Only Admins have permission to cancel orders.' });
    }

    if (!isAdmin && !isCustomer) {
      return res.status(403).json({ message: '403 Forbidden: Not authorized to cancel this order.' });
    }

    if (isCustomer && !isAdmin && order.orderStatus !== 'Pending') {
      return res.status(400).json({ message: 'Customers can only cancel orders in Pending status.' });
    }

    if (order.orderStatus === 'Cancelled') {
      return res.status(400).json({ message: 'Order is already cancelled' });
    }

    if (order.orderStatus === 'Delivered') {
      return res.status(400).json({ message: 'Delivered orders cannot be cancelled.' });
    }

    order.orderStatus = 'Cancelled';
    order.cancelledAt = new Date();
    const cancellationTimestamp = order.cancelledAt;
    if (req.body.cancellationReason) {
      order.cancellationReason = req.body.cancellationReason;
    }

    if (order.sellerPickups && order.sellerPickups.length > 0) {
      order.sellerPickups.forEach(sp => {
        sp.status = 'Cancelled';
      });
    }

    await order.save();
    await recordSellerHistoryEvent(req, order, {
      activityType: 'statusUpdates',
      activity: 'Order Cancelled',
      status: order.orderStatus,
      occurredAt: cancellationTimestamp,
      description: req.body.cancellationReason || 'Order cancelled'
    });
    emitOrderRealtimeUpdate(order, 'cancel');

    // Restore stock
    for (const item of order.items) {
      await adjustProductStock(ProductModel, item.productId, item.variantSize, item.quantity, order.userId?.role);
    }

    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT/POST /api/orders/:id/status
// @desc    Update order status
router.all('/:id/status', protect, async (req, res) => {
  try {
    let { status } = req.body;
    const { Order: OrderModel, Product: ProductModel } = getModels(req);

    if (!status) {
      return res.status(400).json({ message: 'Status is required' });
    }
    console.log(`[PUT /:id/status] Processing update for ID: ${req.params.id}`);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'name email role businessName companyName');
    console.log(`[PUT /:id/status] Order found: ${!!order}`);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // Authorization check
    const isCustomer = order.userId?._id?.toString() === req.user._id.toString();
    const isAdmin = !!req.admin || ['super_admin', 'normal_admin', 'manager', 'logistics', 'sales', 'b2b_admin', 'b2c_admin'].includes(req.user.role);
    const isDriver = req.user.role === 'driver' || order.driverId?.toString() === req.user._id.toString() || order.returnDriverId?.toString() === req.user._id.toString();
    const isCollector = order.cashPersonId?.toString() === req.user._id.toString();
    const isSeller = req.user.role === 'seller';

    if (!isCustomer && !isAdmin && !isDriver && !isCollector && !isSeller) {
      return res.status(403).json({ message: '403 Forbidden: Not authorized to update this order' });
    }

    // 1. Restrict already updated/locked statuses:
    // If order is already in Out for Delivery, Delivered, or Cancelled, lock from manual status changes
    const lockedCurrentStatuses = ['Out for Delivery', 'Delivered', 'Cancelled'];
    if (lockedCurrentStatuses.includes(order.orderStatus)) {
      const isReturnAction = status === 'Returned' && order.returnDriverId?.toString() === req.user._id.toString();
      if (!isReturnAction) {
        return res.status(403).json({
          message: `403 Forbidden: Order is currently '${order.orderStatus}' and is locked from manual status changes. Repeated status transitions are restricted.`
        });
      }
    }

    // 2. Drivers cannot manually update ANY order status via this endpoint
    if (isDriver && !isAdmin) {
      return res.status(403).json({
        message: '403 Forbidden: Drivers are not permitted to manually change order statuses. Delivery completion requires customer 6-digit OTP verification via /api/orders/:id/verify-delivery-otp.'
      });
    }

    // 3. Reject manual selection of Out for Delivery, Delivered, or Cancelled
    const normalizedTargetStatus = (status || '').trim();
    if (normalizedTargetStatus === 'Out for Delivery') {
      return res.status(403).json({
        message: "403 Forbidden: 'Out for Delivery' cannot be set manually. Please use the authorized Dispatch Hub / Assign Driver workflow."
      });
    }
    if (normalizedTargetStatus === 'Delivered') {
      return res.status(403).json({
        message: "403 Forbidden: 'Delivered' cannot be set manually. Orders must be completed through the customer 6-digit OTP verification workflow."
      });
    }
    if (normalizedTargetStatus === 'Cancelled') {
      return res.status(403).json({
        message: "403 Forbidden: 'Cancelled' cannot be set manually via status updates. Please use the authorized Cancel Order workflow."
      });
    }

    // 4. Allowed manual status options for Admin: Pending, Packed, and Rejected
    const allowedManualAdminStatuses = ['Pending', 'Packed', 'Rejected', 'Rejected by Seller'];
    if (isAdmin && !allowedManualAdminStatuses.includes(normalizedTargetStatus)) {
      return res.status(403).json({
        message: "403 Forbidden: Only 'Pending', 'Packed', and 'Rejected' statuses can be manually updated in the Orders panel."
      });
    }

    // 5. Customers can only cancel their own orders via the /cancel endpoint
    if (isCustomer && !isAdmin) {
      return res.status(403).json({
        message: '403 Forbidden: Customers must use the authorized Cancel Order endpoint.'
      });
    }

    // 6. Sellers can only mark Packed or Rejected by Seller for orders containing their own items
    if (isSeller && !isAdmin && !isCustomer && !isDriver) {
      const sellerIdStr = req.user._id.toString();
      const hasSellerProducts = (order.items || []).some(item => {
        const itemSellerId = item.seller?.sellerId || item.sellerId;
        return itemSellerId && itemSellerId.toString() === sellerIdStr;
      }) || (order.sellerPickups || []).some(sp => sp.sellerId && sp.sellerId.toString() === sellerIdStr);

      if (!hasSellerProducts) {
        const sellerProductCount = await ProductModel.countDocuments({
          _id: { $in: (order.items || []).map(i => i.productId).filter(Boolean) },
          $or: [{ sellerId: req.user._id }, { seller: req.user._id }]
        });
        if (sellerProductCount === 0) {
          return res.status(403).json({ message: '403 Forbidden: You do not have products in this order' });
        }
      }

      if (!['Packed', 'Rejected by Seller', 'Rejected'].includes(status)) {
        return res.status(403).json({ message: `403 Forbidden: Sellers are not permitted to set status to '${status}'.` });
      }

      // Ensure seller's specific pickup status is tracked
      if (!order.sellerPickups) order.sellerPickups = [];
      let currentSellerPickup = order.sellerPickups.find(sp => sp.sellerId?.toString() === sellerIdStr);
      if (!currentSellerPickup) {
        currentSellerPickup = {
          sellerId: req.user._id,
          status: status,
          pickupCode: order.pickupCode || generateOTP(6)
        };
        order.sellerPickups.push(currentSellerPickup);
      } else {
        currentSellerPickup.status = status;
      }
    }

    // Update returnStatus to Completed when return driver marks as Returned
    if (status === 'Returned' && order.returnDriverId?.toString() === req.user._id.toString()) {
      order.returnDriverId && (order.returnStatus = 'Completed');
    }

    const previousStatus = order.orderStatus;
    const pickupSellerId = isSeller ? req.user._id : (isDriver && req.body.sellerId ? req.body.sellerId : null);
    const previousSellerPickupStatus = pickupSellerId
      ? order.sellerPickups?.find(sp => sp.sellerId.toString() === pickupSellerId.toString())?.status
      : null;

    // Handle multi-seller pickup status logic
    let shouldUpdateGlobalStatus = true;

    if (order.sellerPickups && order.sellerPickups.length > 1) {
      if (isSeller && (status === 'Packed' || status === 'Rejected by Seller' || status === 'Rejected')) {
        const sellerPickup = order.sellerPickups.find(sp => sp.sellerId.toString() === req.user._id.toString());
        if (sellerPickup) {
          sellerPickup.status = status;

          // Only update global status if ALL sellers have processed (Packed/Rejected/Out for Delivery)
          const allProcessed = order.sellerPickups.every(sp =>
            sp.status === 'Packed' || sp.status === 'Rejected by Seller' || sp.status === 'Rejected' || sp.status === 'Out for Delivery'
          );
          if (!allProcessed) {
            shouldUpdateGlobalStatus = false;
          }
        }
      }

      if (isDriver && status === 'Out for Delivery' && req.body.sellerId) {
        const sellerPickup = order.sellerPickups.find(sp => sp.sellerId.toString() === req.body.sellerId);
        if (sellerPickup) {
          sellerPickup.status = 'Out for Delivery';

          // Only update global status if ALL sellers have been picked up
          const allPickedUp = order.sellerPickups.every(sp => sp.status === 'Out for Delivery');
          if (!allPickedUp) {
            shouldUpdateGlobalStatus = false;
          }
        }
      }
    }

    if (shouldUpdateGlobalStatus) {
      order.orderStatus = status;

      // Update status for all seller pickups to match the global order status
      if (order.sellerPickups && order.sellerPickups.length > 0) {
        order.sellerPickups.forEach(sp => {
          sp.status = status;
        });
      }
    }

    // If status is 'Returned', save reason and image
    if (req.body.status === 'Returned') {
      order.returnReason = req.body.returnReason || null;
      order.returnComment = req.body.returnComment || null;
      order.returnImage = req.body.returnImage || null;

      // Send email notification for Return Request
      try {
        const adminEmail = process.env.EMAIL_USER;
        const userEmail = order.userId ? order.userId.email : null;
        const customerName = order.userId ? order.userId.name : 'Valued Customer';
        const orderIdShort = order._id.toString().slice(-6).toUpperCase();

        // 1. Send to Admin
        await sendEmail({
          to: adminEmail,
          subject: `Return Request: Order #${orderIdShort}`,
          html: `
            <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 10px; overflow: hidden;">
              <div style="background-color: #f59e0b; color: white; padding: 20px; text-align: center;">
                <h1 style="margin: 0;">New Return Request</h1>
              </div>
              <div style="padding: 20px;">
                <p><strong>Order ID:</strong> #${order._id}</p>
                <p><strong>Customer:</strong> ${customerName} (${userEmail || 'N/A'})</p>
                <p><strong>Reason:</strong> ${order.returnReason}</p>
                <p><strong>Comment:</strong> ${order.returnComment || 'No comment'}</p>
                <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;" />
                ${order.returnImage ? `<p><strong>Evidence:</strong> <br/><img src="${order.returnImage.startsWith('http') ? order.returnImage : (process.env.BASE_URL || 'https://snbtradingco.in') + order.returnImage}" style="max-width: 100%; border-radius: 10px; margin-top: 10px;"/></p>` : ''}
              </div>
              <div style="background-color: #f4f4f4; padding: 10px; text-align: center; font-size: 12px; color: #777;">
                Sent from Zudo Admin Panel
              </div>
            </div>
          `
        });

        // 2. Send confirmation to User
        if (userEmail) {
          await sendEmail({
            to: userEmail,
            subject: `Return Request Received: Order #${orderIdShort}`,
            html: `
              <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 10px; overflow: hidden;">
                <div style="background-color: #059669; color: white; padding: 20px; text-align: center;">
                  <h1 style="margin: 0;">Hello ${customerName}!</h1>
                </div>
                <div style="padding: 20px;">
                  <p>We have received your return request for <strong>Order #${orderIdShort}</strong>.</p>
                  <p>Our team will review the details and evidence provided and get back to you shortly regarding the next steps.</p>
                  <div style="background-color: #f9f9f9; padding: 15px; border-radius: 5px; margin: 20px 0;">
                    <p style="margin: 0;"><strong>Reason:</strong> ${order.returnReason}</p>
                    <p style="margin: 0; font-size: 12px; color: #666; margin-top: 5px;">Your request is being processed.</p>
                  </div>
                  <p>Best regards,<br/><strong>Team Zudo</strong></p>
                </div>
                <div style="background-color: #f4f4f4; padding: 10px; text-align: center; font-size: 12px; color: #777;">
                  This is an automated response. Please do not reply directly to this email.
                </div>
              </div>
            `
          });
        }
      } catch (emailError) {
        console.error('Return request email notification failed:', emailError);
      }
    }

    // If cancelled, also update payment status if it was COD
    if (status === 'Cancelled' && (order.paymentMethod === 'COD' || order.paymentMethod === 'Cash at Delivery' || order.paymentMethod === 'UPI at Delivery')) {
      order.paymentStatus = 'Cancelled';
    }

    if (status === 'Delivered') {
      order.deliveredAt = order.deliveredAt || new Date();
      order.deliveryOtp = null; // Prevent OTP reuse!
      order.deliveryOtpExpiresAt = null;

      try {
        const { getIO } = require('../utils/socket');
        const io = getIO();
        if (io) {
          io.emit('order:delivered', { orderId: order._id.toString() });
          io.emit(`order:${order._id.toString()}`, { type: 'ORDER_DELIVERED', orderId: order._id.toString() });
        }
      } catch (e) { }
    }

    await order.save();
    const sellerPickupStatus = pickupSellerId
      ? order.sellerPickups?.find(sp => sp.sellerId.toString() === pickupSellerId.toString())?.status
      : null;
    const sellerPickupChanged = !!pickupSellerId && previousSellerPickupStatus !== sellerPickupStatus;
    const statusChanged = previousStatus !== order.orderStatus || sellerPickupChanged;
    if (statusChanged) {
      const eventSellerIds = sellerPickupChanged && !shouldUpdateGlobalStatus
        ? [pickupSellerId]
        : undefined;
      const effectiveStatus = sellerPickupChanged && !shouldUpdateGlobalStatus ? sellerPickupStatus : order.orderStatus;
      const occurredAt = order.updatedAt || new Date();
      await recordSellerHistoryEvent(req, order, {
        sellerIds: eventSellerIds,
        activityType: 'statusUpdates',
        activity: `Order ${effectiveStatus}`,
        fromStatus: previousStatus,
        status: effectiveStatus,
        occurredAt,
        description: `Order status changed from ${previousStatus} to ${effectiveStatus}`
      });
      if (effectiveStatus === 'Packed') {
        await recordSellerHistoryEvent(req, order, {
          sellerIds: eventSellerIds,
          activityType: 'pickups',
          activity: 'Pickup Ready',
          fromStatus: previousSellerPickupStatus || previousStatus,
          status: effectiveStatus,
          occurredAt,
          description: 'Order packed and ready for pickup'
        });
      } else if (['Picked Up', 'Out for Delivery'].includes(effectiveStatus)) {
        await recordSellerHistoryEvent(req, order, {
          sellerIds: eventSellerIds,
          activityType: 'pickups',
          activity: 'Pickup Completed',
          fromStatus: previousSellerPickupStatus || previousStatus,
          status: effectiveStatus,
          occurredAt,
          description: 'Order collected from the seller'
        });
      }
    }
    emitOrderRealtimeUpdate(order, 'update');

    // If status changed to Cancelled or Rejected, restore stock exactly once
    const isNowRejectedOrCancelled = ['Cancelled', 'Rejected', 'Rejected by Seller'].includes(status);
    const wasAlreadyRejectedOrCancelled = ['Cancelled', 'Rejected', 'Rejected by Seller'].includes(previousStatus);

    if (isNowRejectedOrCancelled && !wasAlreadyRejectedOrCancelled && !order.stockRestored) {
      for (const item of (order.items || [])) {
        await adjustProductStock(ProductModel, item.productId, item.variantSize, item.quantity, order.userId?.role);
      }
      order.stockRestored = true;
      await order.save();
    }

    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/payment
// @desc    Update payment info (screenshot and status)
// @access  Private (Admin or Assigned Driver; customers can only upload paymentScreenshot)
router.put('/:id/payment', protect, async (req, res) => {
  try {
    const { paymentScreenshot, paymentStatus, isCash } = req.body;
    const { Order: OrderModel, Driver: DriverModel, CashCollector: CashCollectorModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const isAdmin = !!req.admin || ['super_admin', 'normal_admin', 'manager', 'logistics', 'sales', 'b2b_admin', 'b2c_admin', 'cash_admin'].includes(req.user?.role);
    const isAssignedDriver = req.user?.role === 'driver' && order.driverId?.toString() === req.user._id.toString();
    const isOwningCustomer = order.userId?.toString() === req.user._id.toString();

    if (!isAdmin && !isAssignedDriver && !isOwningCustomer) {
      return res.status(403).json({ message: '403 Forbidden: Not authorized to update payment for this order' });
    }

    if ((isCash || paymentStatus) && !isAdmin && !isAssignedDriver) {
      return res.status(403).json({ message: '403 Forbidden: Only Admin or Assigned Driver can update payment status or record cash collection' });
    }

    if (typeof paymentStatus === 'string' && /^partial/i.test(paymentStatus.trim())) {
      return res.status(400).json({ message: 'Partial payments are no longer supported' });
    }
    if ((isCash || paymentStatus) && order.paymentMethod === 'Online' &&
        order.onlineTransactionId && order.onlinePaymentStatus !== 'Failed') {
      return res.status(409).json({ message: 'Use online payment verification for this transaction' });
    }
    if (isCash && !order.codCashCredited && order.codCollectedAmount > 0) {
      return res.status(409).json({ message: 'Use the cash collection route to record the remaining balance' });
    }

    const previousPaymentStatus = order.paymentStatus;

    if (paymentScreenshot) order.paymentScreenshot = paymentScreenshot;
    if (paymentStatus && (isAdmin || isAssignedDriver)) order.paymentStatus = paymentStatus;

    // Handle Cash Payment logic atomically (prevent duplicate credits)
    if (isCash) {
      const creditClaim = await OrderModel.findOneAndUpdate(
        {
          _id: order._id,
          codCashCredited: { $ne: true },
          $nor: [
            { codCollectedAmount: { $gt: 0 } },
            { paymentMethod: 'Online', onlineTransactionId: { $type: 'string', $ne: '' }, onlinePaymentStatus: { $ne: 'Failed' } }
          ]
        },
        { $set: { codCashCredited: true, codCashCreditedAt: new Date() } },
        { returnDocument: 'after' }
      );

      if (!creditClaim && !order.codCashCredited) {
        return res.status(409).json({ message: 'Payment was updated by another request. Refresh the order.' });
      }

      if (creditClaim) {
        if (order.cashPersonId) {
          await CashCollectorModel.findByIdAndUpdate(order.cashPersonId, {
            $inc: { amount: Number(order.totalAmount) || 0 }
          });
          order.codCollectionStatus = 'Collected';
          order.codCollectedAmount = Number(order.totalAmount) || 0;
          order.codCollectedAt = new Date();
        } else if (order.driverId) {
          const driver = await DriverModel.findById(order.driverId);
          if (driver && driver.cashManagement) {
            await DriverModel.findByIdAndUpdate(order.driverId, {
              $inc: { wallet: Number(order.totalAmount) || 0 }
            });
            order.codCollectionStatus = 'Collected';
            order.codCollectedAmount = Number(order.totalAmount) || 0;
            order.codCollectedAt = new Date();
          } else {
            order.codCollectionStatus = 'Disputed';
            order.codRemarks = 'WARNING: Cash collected by driver without Cash Management permission';
          }
        }
      }
      order.paymentMethod = 'Cash';
      order.paymentStatus = 'Completed';
      order.codCashCredited = true;
    }

    order.paidAt = Date.now();

    await order.save();
    if (previousPaymentStatus !== order.paymentStatus) {
      await recordSellerHistoryEvent(req, order, {
        activityType: 'payments',
        activity: ['Paid', 'Completed'].includes(order.paymentStatus) ? 'Payment Received' : `Payment ${order.paymentStatus}`,
        fromStatus: previousPaymentStatus,
        status: order.paymentStatus,
        occurredAt: order.paidAt,
        description: `${order.paymentMethod || 'Payment'} status changed from ${previousPaymentStatus || 'Unknown'} to ${order.paymentStatus}`
      });
    }
    res.json(order);
  } catch (error) {
    console.error('Update payment error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/:id/delivery-otp
// @desc    Generate/Regenerate 6-digit delivery OTP (Admin/Assigned Driver only)
router.post('/:id/delivery-otp', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'name email phone fcmToken role');
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    const isDriver = req.user?.role === 'driver' && order.driverId?.toString() === req.user._id.toString();
    if (!isAdmin && !isDriver) {
      return res.status(403).json({ message: '403 Forbidden: Only Admin or Assigned Driver can generate delivery OTP.' });
    }

    if (order.orderStatus === 'Delivered') {
      return res.status(400).json({ message: 'Order is already delivered' });
    }

    // Generate 6-digit OTP
    if (order.salesDeliveryOtpIssued) {
      return res.status(409).json({ message: 'Use the delivery OTP given to the customer when the Sales order was placed.' });
    }
    const newOtp = prepareOrderDeliveryOtp(order);
    await order.save();

    // Dispatch SMS, Push, Email notification to customer
    await dispatchDeliveryOtpNotification({ order, otp: newOtp, user: order.userId });

    res.json({
      success: true,
      message: '6-digit Delivery OTP generated and sent to customer',
      ...(isAdmin ? { deliveryOtp: newOtp } : {}),
      expiresAt: order.deliveryOtpExpiresAt
    });
  } catch (error) {
    console.error('OTP generation error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/:id/resend-delivery-otp
// @desc    Resend 6-digit delivery OTP to customer mobile (Driver/Customer/Admin)
// @access  Private
router.post('/:id/resend-delivery-otp', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'name email phone fcmToken role');
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Authorization check: User, Driver, or Admin
    const isCustomer = order.userId?._id?.toString() === req.user._id.toString();
    const isAdmin = !!req.admin || ['super_admin', 'normal_admin', 'manager', 'logistics', 'sales'].includes(req.user.role);
    const isDriver = order.driverId?.toString() === req.user._id.toString();

    if (!isCustomer && !isAdmin && !isDriver) {
      return res.status(403).json({ message: 'Not authorized to resend OTP for this order' });
    }

    // Check resend limits & cooldown
    if (order.salesDeliveryOtpIssued) {
      return res.status(409).json({ message: 'Use the delivery OTP given to the customer when the Sales order was placed.' });
    }
    const check = canResendDeliveryOtp(order);
    if (!check.allowed) {
      return res.status(429).json({ message: check.message, retryAfterSeconds: check.retryAfterSeconds });
    }

    // Generate fresh 6-digit OTP
    const otp = prepareOrderDeliveryOtp(order);
    order.deliveryOtpResendCount = (order.deliveryOtpResendCount || 0) + 1;
    order.deliveryOtpLastResentAt = new Date();
    await order.save();

    // Dispatch SMS, Push, Email
    await dispatchDeliveryOtpNotification({ order, otp, user: order.userId });

    res.json({
      success: true,
      message: '6-digit Delivery OTP has been resent to customer registered mobile number.',
      resendCount: order.deliveryOtpResendCount,
      expiresAt: order.deliveryOtpExpiresAt
    });
  } catch (error) {
    console.error('Resend delivery OTP error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/:id/verify-delivery-otp
// @desc    Verify customer 6-digit OTP and complete delivery (Driver/Admin)
// @access  Private (Driver or Admin)
router.post('/:id/verify-delivery-otp', protect, async (req, res) => {
  try {
    const { otp, paymentStatus, isCash } = req.body;
    const { Order: OrderModel, Driver: DriverModel, CashCollector: CashCollectorModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).select('+salesDeliveryOtpHash').populate('userId', 'name email role phone');
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Authorization check: Assigned Driver or Admin
    const isAdmin = !!req.admin || ['super_admin', 'normal_admin', 'manager', 'logistics', 'sales'].includes(req.user.role);
    const isDriver = order.driverId?.toString() === req.user._id.toString();

    if (!isAdmin && !isDriver) {
      return res.status(403).json({ message: 'Not authorized to verify delivery for this order' });
    }
    if (order.orderStatus === 'Delivered') {
      return res.status(400).json({ message: 'Order is already delivered' });
    }
    const previousOrderStatus = order.orderStatus;
    const previousPaymentStatus = order.paymentStatus;

    if (!otp) {
      return res.status(400).json({ message: 'Please provide the 6-digit Delivery OTP collected from the customer.' });
    }

    // Perform secure OTP verification
    let salesOtpMatches = null;
    if (order.salesDeliveryOtpIssued) {
      if (!isDriver && (!req.admin || ['sales', 'cash_collector'].includes(req.admin.role))) {
        return res.status(403).json({ message: 'Only the assigned driver or an admin can verify this Sales delivery' });
      }
      if (!['Out for Delivery', 'Shipped'].includes(order.orderStatus) || !order.salesDeliveryOtpHash) {
        return res.status(400).json({ message: 'There is no active Sales delivery OTP for this order at this stage.' });
      }
      const code = String(otp).trim();
      salesOtpMatches = /^\d{6}$/.test(code) && await bcrypt.compare(code, order.salesDeliveryOtpHash);
    }
    const verifyResult = verifyOrderDeliveryOtp(order, otp, salesOtpMatches);
    if (!verifyResult.success) {
      await order.save(); // Persist attempt counter
      return res.status(400).json({
        message: verifyResult.message,
        remainingAttempts: verifyResult.remainingAttempts,
        code: verifyResult.code
      });
    }

    // Handle multi-seller pickups status sync
    if (order.salesDeliveryOtpIssued) order.salesDeliveryOtpHash = undefined;
    if (order.sellerPickups && order.sellerPickups.length > 0) {
      order.sellerPickups.forEach(sp => {
        sp.status = 'Delivered';
      });
    }

    // Delivery OTP confirms physical delivery ONLY.
    // COD / Cash payment status must NOT be marked Completed automatically at delivery time;
    // it is updated to Completed / Cash only when the assigned Cash Collector confirms the collected amount.
    const isCodOrderMethod = ['cod', 'cash at delivery', 'cash', 'upi at delivery'].includes(String(order.paymentMethod || '').trim().toLowerCase());
    if (isCodOrderMethod && order.paymentStatus !== 'Completed') {
      order.paymentStatus = 'Pending';
      if (!order.codCollectionStatus || order.codCollectionStatus === 'Not Collected') {
        order.codCollectionStatus = 'Pending';
      }
    }

    await order.save();
    if (previousOrderStatus !== order.orderStatus) {
      await recordSellerHistoryEvent(req, order, {
        activityType: 'statusUpdates',
        activity: 'Order Delivered',
        fromStatus: previousOrderStatus,
        status: order.orderStatus,
        occurredAt: order.deliveredAt || order.updatedAt,
        description: 'Order delivery confirmed by delivery OTP'
      });
      await recordSellerHistoryEvent(req, order, {
        activityType: 'pickups',
        activity: 'Pickup Completed',
        fromStatus: previousOrderStatus,
        status: order.orderStatus,
        occurredAt: order.deliveredAt || order.updatedAt,
        description: 'Pickup and delivery flow completed'
      });
    }
    if (previousPaymentStatus !== order.paymentStatus) {
      await recordSellerHistoryEvent(req, order, {
        activityType: 'payments',
        activity: ['Paid', 'Completed'].includes(order.paymentStatus) ? 'Payment Received' : `Payment ${order.paymentStatus}`,
        fromStatus: previousPaymentStatus,
        status: order.paymentStatus,
        occurredAt: order.paidAt || order.updatedAt,
        description: `${order.paymentMethod || 'Payment'} status changed to ${order.paymentStatus}`
      });
    }
    emitOrderRealtimeUpdate(order, 'update');

    // Emit Socket.IO delivery event
    try {
      const { getIO } = require('../utils/socket');
      const io = getIO();
      if (io) {
        io.emit('order:delivered', { orderId: order._id.toString() });
        io.emit(`order:${order._id.toString()}`, { type: 'ORDER_DELIVERED', orderId: order._id.toString() });
      }
    } catch (e) { }

    // Send confirmation email
    if (order.userId?.email) {
      sendEmail({
        to: order.userId.email,
        subject: `Package Delivered! Order #${order._id.toString().slice(-6).toUpperCase()}`,
        html: `
          <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 12px; overflow: hidden;">
            <div style="background-color: #059669; color: white; padding: 24px; text-align: center;">
              <h1 style="margin: 0; font-size: 24px;">Order Delivered Successfully!</h1>
            </div>
            <div style="padding: 24px;">
              <p>Hello <strong>${order.userId?.name || 'Customer'}</strong>,</p>
              <p>Your order <strong>#${order._id.toString().slice(-6).toUpperCase()}</strong> has been delivered via verified OTP on ${new Date().toLocaleString('en-IN')}.</p>
              <p>Thank you for shopping with Zudo!</p>
            </div>
          </div>
        `
      }).catch(err => console.error('Delivery confirmation email failed:', err.message));
    }

    res.json({
      success: true,
      message: 'OTP verified successfully. Order marked as Delivered!',
      order
    });
  } catch (error) {
    console.error('Verify delivery OTP error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/orders/:id/track
// @desc    Get order tracking status and driver live location (User/Customer only)
// @access  Private (Customer only)
router.get('/:id/track', protect, async (req, res) => {
  try {
    const OrderModel = getModels(req).Order;
    const order = await OrderModel.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Verify this is the user's order or request is by an admin
    if (order.userId.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to track this order' });
    }

    if (ensureReturnCustomerOtp(order)) {
      await order.save();
    }

    const response = {
      orderId: order._id,
      orderStatus: order.orderStatus,
      returnStatus: order.returnStatus || 'None',
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      totalAmount: order.totalAmount,
      deliveryCharge: order.deliveryCharge ?? 0,
      shippingAddress: order.shippingAddress,
      deliveryOtp: order.orderStatus === 'Out for Delivery' ? order.deliveryOtp : null,
      deliveryOtpExpiresAt: order.orderStatus === 'Out for Delivery' ? order.deliveryOtpExpiresAt : null,
      returnCustomerOtp: order.returnCustomerOtp || null,
      returnCustomerOtpExpiresAt: order.returnCustomerOtpExpiresAt || null,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt
    };

    if (order.driverId && ['Picked Up', 'Out for Delivery'].includes(order.orderStatus)) {
      const DriverModel = getModels(req).Driver;
      const driver = await DriverModel.findById(order.driverId).select('name phone vehicleDetails currentLocation');
      if (driver) {
        response.driver = {
          name: driver.name,
          phone: driver.phone,
          vehicleDetails: driver.vehicleDetails,
          currentLocation: driver.currentLocation && driver.currentLocation.lat != null ? driver.currentLocation : null
        };
      }
    }

    res.json(response);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/admin/create
// @desc    Admin manually create order for a user
// @access  Private (Admin only)
router.post('/admin/create', protect, async (req, res) => {
  try {
    if (!req.admin) {
      return res.status(403).json({ message: 'Not authorized, admin only' });
    }

    const { userId, items, paymentMethod } = req.body;
    let { shippingAddress } = req.body;

    if (!userId) {
      return res.status(400).json({ message: 'User ID is required' });
    }
    if (!items || items.length === 0) {
      return res.status(400).json({ message: 'No items in order' });
    }

    const { User: UserModel, Order: OrderModel, Product: ProductModel, Seller: SellerModel } = getModels(req);
    const targetUser = await UserModel.findById(userId);
    if (!targetUser) {
      return res.status(404).json({ message: 'Customer not found' });
    }
    if (targetUser.role === 'b2b') {
      const delivery = resolveShippingAddress(targetUser, shippingAddress, { checkSnapshot: false });
      if (delivery.status) return res.status(delivery.status).json({ message: delivery.message });
      shippingAddress = delivery.shippingAddress;
    }

    // Validate stock, quantity, and seller maximum order quantity (MOQ)
    const adminCombinedQuantities = {};
    for (const item of items) {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      if (!pId || !mongoose.Types.ObjectId.isValid(pId)) {
        return res.status(400).json({ message: `Invalid Product ID in order items: "${pId || rawPid}"` });
      }
      const qty = parseInt(item.quantity, 10);
      if (pId) {
        adminCombinedQuantities[pId] = (adminCombinedQuantities[pId] || 0) + (isNaN(qty) ? 0 : qty);
      }
    }

    for (const item of items) {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      const productData = await ProductModel.findById(pId);
      if (!productData) {
        return res.status(404).json({ message: `Product not found: ${item.name || pId}` });
      }

      // Enforce positive integer quantity
      const qty = parseInt(item.quantity, 10);
      if (!qty || isNaN(qty) || qty <= 0 || Number(item.quantity) !== qty) {
        return res.status(400).json({
          message: `Invalid quantity for product "${productData.name}". Quantity must be a positive integer.`
        });
      }
      item.quantity = qty;

      // Validate Seller Maximum Order Quantity (MOQ) restriction
      const maxOrderLimit = productData.maxOrderQuantity !== undefined && productData.maxOrderQuantity !== null
        ? Number(productData.maxOrderQuantity)
        : (productData.moq !== undefined && productData.moq !== null ? Number(productData.moq) : null);

      if (maxOrderLimit && maxOrderLimit > 0) {
        const totalQtyForProduct = adminCombinedQuantities[pId.toString()] || qty;
        if (totalQtyForProduct > maxOrderLimit) {
          return res.status(400).json({
            message: `Maximum ${maxOrderLimit} units allowed per order for "${productData.name}". You requested ${totalQtyForProduct} units.`,
            maxOrderQuantity: maxOrderLimit,
            productId: pId
          });
        }
      }

      const targetSize = item.variantSize || item.selectedPacketSize || item.sizeName;
      const stockInfo = getProductStock(productData, targetSize, targetUser.role);
      if (targetSize && !stockInfo.hasVariant) {
        return res.status(400).json({
          message: `Variant "${item.variantSize}" not found for product "${productData.name}"`
        });
      }
      if (stockInfo.stock < item.quantity) {
        return res.status(400).json({
          message: `Insufficient stock for product "${productData.name}"${item.variantSize ? ` (${item.variantSize})` : ''}. Available: ${stockInfo.stock}, Requested: ${item.quantity}`
        });
      }
    }

    const { locationId: adminOrderLocationId, validatedPincode: validatedAdminOrderPincode } = await resolveOrderLocationAndPincode(req, shippingAddress?.pincode);
    let calculatedTotal = 0;
    let calculatedTotalWithoutCommissions = 0;
    let totalGstCollected = 0;
    let totalCommissionCollected = 0;
    const commissions = await loadCommissions(req);

    const enrichedItems = await Promise.all(items.map(async (item) => {
      const rawPid = item.productId || item.product || item.id || item._id;
      const pId = (rawPid && typeof rawPid === 'object' && rawPid._id) ? rawPid._id.toString() : rawPid?.toString();
      const productData = await ProductModel.findById(pId);
      if (!productData) {
        throw new Error(`Product not found: ${pId}`);
      }

      const pDataObj = productData.toObject ? productData.toObject() : productData;
      const enrichedProduct = applyCommission(pDataObj, commissions, validatedAdminOrderPincode, {
        strictPincode: true,
        locationId: adminOrderLocationId
      });

      let basePriceObj = enrichedProduct;
      let rawBasePriceObj = pDataObj;
      let name = item.name || enrichedProduct.name || productData.name;
      let gstPercent = productData.gstPercent || 0;

      const variantArray = targetUser.role === 'b2b' ? (enrichedProduct.b2b || []) : (enrichedProduct.b2c || []);
      const rawVariantArray = targetUser.role === 'b2b' ? (pDataObj.b2b || []) : (pDataObj.b2c || []);
      const targetSize = item.variantSize || item.selectedPacketSize || item.sizeName;

      if (targetSize && variantArray.length > 0) {
        const variant = variantArray.find(v => (v.packetSize || v.sizeName) === targetSize);
        const rawVariant = rawVariantArray.find(v => (v.packetSize || v.sizeName) === targetSize);
        if (variant) {
          basePriceObj = variant;
          if (rawVariant) rawBasePriceObj = rawVariant;
          const sizeStr = variant.packetSize || variant.sizeName;
          if (sizeStr && !name.includes(sizeStr)) {
            name = `${name} - ${sizeStr}`;
          }
        }
      } else if (targetSize && enrichedProduct.variants && enrichedProduct.variants.length > 0) {
        const variant = enrichedProduct.variants.find(v => v.sizeName === targetSize);
        const rawVariant = (pDataObj.variants || []).find(v => v.sizeName === targetSize);
        if (variant) {
          basePriceObj = variant;
          if (rawVariant) rawBasePriceObj = rawVariant;
          if (variant.sizeName && !name.includes(variant.sizeName)) {
            name = `${name} - ${variant.sizeName}`;
          }
        }
      }

      // Fallback to first variant if root price is 0 and no variant was specified
      if (!targetSize && (!basePriceObj.price || basePriceObj.price === 0)) {
        const fallbackArray = targetUser.role === 'b2b' ?
          (enrichedProduct.b2b?.length ? enrichedProduct.b2b : enrichedProduct.variants) :
          (enrichedProduct.b2c?.length ? enrichedProduct.b2c : enrichedProduct.variants);
        const rawFallbackArray = targetUser.role === 'b2b' ?
          (pDataObj.b2b?.length ? pDataObj.b2b : pDataObj.variants) :
          (pDataObj.b2c?.length ? pDataObj.b2c : pDataObj.variants);
        if (fallbackArray && fallbackArray.length > 0) {
          basePriceObj = fallbackArray[0];
          if (rawFallbackArray && rawFallbackArray.length > 0) {
            rawBasePriceObj = rawFallbackArray[0];
          }
        }
      }

      let rawPrice = targetUser.role === 'b2b'
        ? (rawBasePriceObj.sellerB2bPrice !== undefined && rawBasePriceObj.sellerB2bPrice !== null ? rawBasePriceObj.sellerB2bPrice : (rawBasePriceObj.b2bPrice || rawBasePriceObj.sellerPrice || rawBasePriceObj.price))
        : (rawBasePriceObj.sellerPrice !== undefined && rawBasePriceObj.sellerPrice !== null ? rawBasePriceObj.sellerPrice : rawBasePriceObj.price);

      if (targetUser.role === 'b2b' && basePriceObj.priceTiers && basePriceObj.priceTiers.length > 0) {
        const sortedTiers = [...basePriceObj.priceTiers].sort((a, b) => b.minQty - a.minQty);
        const applicableTier = sortedTiers.find(t => item.quantity >= t.minQty);
        if (applicableTier && rawBasePriceObj.priceTiers && rawBasePriceObj.priceTiers.length > 0) {
          const rawApplicableTier = rawBasePriceObj.priceTiers.find(t => t.minQty === applicableTier.minQty);
          if (rawApplicableTier) {
            rawPrice = rawApplicableTier.sellerPrice !== undefined ? rawApplicableTier.sellerPrice : rawApplicableTier.price;
          }
        }
      }

      const itemPackagingType = rawBasePriceObj?.packagingType || productData?.packagingType || productData?.unit || 'BAG';
      const itemMeasurementBasis = rawBasePriceObj?.measurementBasis || rawBasePriceObj?.measurementUnit || productData?.measurementBasis || productData?.measurementUnit || 'KG';
      const itemPriceBasis = rawBasePriceObj?.priceBasis || productData?.priceBasis || (rawBasePriceObj?.isPackagePrice ? 'per_package' : 'per_unit');
      const targetUnitSize = extractUnitSize(
        item.unitSize ||
        (rawBasePriceObj && rawBasePriceObj.unitSize) ||
        (basePriceObj && basePriceObj.unitSize) ||
        targetSize ||
        (productData && productData.unitSize),
        1
      );

      const commRule = productData ? findCategoryCommission(commissions, productData.categoryId, itemPackagingType, itemMeasurementBasis, validatedAdminOrderPincode, {
        strictPincode: true,
        locationId: adminOrderLocationId
      }) : null;
      const commType = commRule ? (commRule.commissionType || 'flat') : 'flat';
      const commVal = commRule ? (Number(commRule.commissionValue) || 0) : 0;
      const commUnit = commRule?.unit || itemMeasurementBasis;

      const breakdown = calculatePricingBreakdown({
        sellerUnitPrice: Number(rawPrice) || 0,
        sellerPrice: Number(rawPrice) || 0,
        sellerPricePerBaseUnit: rawBasePriceObj?.sellerPricePerBaseUnit,
        sellerPricePerProductUnit: rawBasePriceObj?.sellerPricePerProductUnit,
        priceBasis: itemPriceBasis,
        packagingType: itemPackagingType,
        measurementBasis: itemMeasurementBasis,
        unit: itemPackagingType,
        measurementUnit: itemMeasurementBasis,
        commissionUnit: commUnit,
        commissionType: commType,
        commissionValue: Number(commVal) || 0,
        unitSize: targetUnitSize,
        gstPercent: gstPercent,
        quantity: item.quantity,
        availableStock: productData ? (productData.stock || 0) : 0,
        isB2B: targetUser.role === 'b2b'
      });

      let sellerInfo = null;
      if (productData.sellerId) {
        const seller = await SellerModel.findById(productData.sellerId);
        if (seller) {
          sellerInfo = {
            sellerId: seller._id,
            name: seller.name || seller.storeName,
            phone: seller.phone,
            address: seller.pickupLocation?.address || seller.businessAddress,
            lat: seller.pickupLocation?.lat,
            lng: seller.pickupLocation?.lng,
            gstNumber: seller.gstNumber
          };
        }
      }

      calculatedTotal += breakdown.finalCustomerAmount;
      calculatedTotalWithoutCommissions += (breakdown.totalSellerAmount + breakdown.totalGst);
      totalGstCollected += breakdown.totalGst;
      totalCommissionCollected += breakdown.totalCommission;

      return {
        productId: pId,
        variantId: (basePriceObj && basePriceObj !== enrichedProduct) ? (basePriceObj._id || null) : null,
        variantSize: targetSize,
        name: name,
        quantity: item.quantity,
        orderedQuantity: item.quantity,
        packagingType: breakdown.packagingType,
        measurementBasis: breakdown.measurementBasis,
        productUnitSize: breakdown.unitSize,
        unitSize: breakdown.unitSize,
        sellerPriceBasis: breakdown.sellerPriceBasis,
        sellerPricePerBaseUnit: breakdown.sellerPricePerBaseUnit,
        sellerPricePerPackage: breakdown.sellerPricePerPackage,
        sellerPricePerProductUnit: breakdown.sellerPricePerProductUnit,
        adminCommissionRate: breakdown.adminCommissionRate,
        adminCommissionPerBaseUnit: breakdown.adminCommissionPerBaseUnit,
        commissionMeasurementUnit: breakdown.commissionMeasurementUnit,
        commissionPerPackage: breakdown.commissionPerPackage,
        commissionPerProductUnit: breakdown.commissionPerProductUnit,
        totalMeasurementQuantity: breakdown.totalMeasurementQuantity,
        totalProductWeight: breakdown.totalProductWeight,
        totalSellerAmount: breakdown.totalSellerAmount,
        totalSellerPrice: breakdown.totalSellerAmount,
        totalCommission: breakdown.totalCommission,
        subtotal: breakdown.subtotal,
        gstRate: breakdown.gstRate,
        gstPercent: breakdown.gstPercent,
        gstAmount: breakdown.totalGst,
        unitGstAmount: breakdown.unitGst,
        finalCustomerAmount: breakdown.finalCustomerAmount,
        price: breakdown.unitCustomerPrice,
        unitCustomerPrice: breakdown.unitCustomerPrice,
        normalPrice: breakdown.sellerPricePerPackage,
        sellerUnitPrice: breakdown.sellerPricePerPackage,
        unit: breakdown.packagingType,
        commissionType: breakdown.commissionType,
        commissionValue: breakdown.adminCommissionRate,
        commissionRate: breakdown.adminCommissionRate,
        commissionAmount: breakdown.commissionPerPackage,
        unitCommission: breakdown.commissionPerPackage,
        finalCustomerPrice: breakdown.finalCustomerAmount,
        availableStock: breakdown.availableStock,
        stockTotalCommission: breakdown.stockTotalCommission,
        image: productData.imageUrl || productData.image,
        seller: sellerInfo,
        product: {
          name: productData.name,
          image: productData.imageUrl || productData.image,
          imageUrl: productData.imageUrl || productData.image
        }
      };
    }));

    // Generate Pickup OTPs
    const globalPickupOtp = generateOTP(6);
    const uniqueSellerIds = [...new Set(enrichedItems.filter(i => i.seller?.sellerId).map(i => i.seller.sellerId.toString()))];
    const isMultiSeller = uniqueSellerIds.length > 1;

    const sellerPickups = uniqueSellerIds.map(id => ({
      sellerId: id,
      status: 'Pending',
      pickupCode: isMultiSeller ? generateOTP(6) : globalPickupOtp
    }));

    const pricing = await priceOrder(targetUser.role, shippingAddress, calculatedTotal);
    const calculatedTotalWithoutCommissionsRounded = round2(calculatedTotalWithoutCommissions);
    const totalCommissionCollectedRounded = round2(totalCommissionCollected);
    const totalGstCollectedRounded = round2(totalGstCollected);

    const CounterModel = scopedModels.Counter || getModels(req).Counter;
    const adminOrderNumber = await getNextOrderNumber(CounterModel, OrderModel);
    const { invoiceSequence: adminInvSeq, orderRef: adminOrdRef, invoiceNumber: adminInvNum } = await assignInvoiceDetails(OrderModel);

    const order = new OrderModel({
      orderNumber: adminOrderNumber,
      userId,
      type: targetUser.role === 'b2b' ? 'b2b' : 'b2c',
      items: enrichedItems,
      totalAmount: pricing.totalAmount,
      deliveryCharge: pricing.deliveryCharge,
      totalAmountWithoutCommissions: calculatedTotalWithoutCommissionsRounded,
      totalCommissionAmount: totalCommissionCollectedRounded,
      totalGstAmount: totalGstCollectedRounded,
      shippingAddress,
      paymentMethod,
      paymentStatus: paymentMethod === 'COD' ? 'Pending' : 'Completed',
      orderStatus: 'Pending',
      pickupCode: globalPickupOtp,
      sellerPickups: sellerPickups,
      deliveryOtp: null,
      invoiceSequence: adminInvSeq,
      orderRef: adminOrdRef,
      invoiceNumber: adminInvNum
    });

    const createdOrder = await order.save();

    // Decrease stock for each item now that the order is successfully created
    for (const item of enrichedItems) {
      const result = await adjustProductStock(ProductModel, item.productId, item.variantSize, -item.quantity, targetUser.role);
      await checkAndNotifyLowStock(result, item, req);
    }

    // Populate populated order
    const populated = await OrderModel.findById(createdOrder._id)
      .populate('userId', 'name email role businessName companyName')
      .populate('driverId', 'name phone vehicleNo vehicleDetails')
      .populate('cashPersonId', 'name phone');

    res.status(201).json(populated);
  } catch (error) {
    console.error('Admin manual order creation error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/admin/:id/items
// @desc    Admin update order items and/or consignee shipping address and recalculate total
// @access  Private (Admin only)
router.put('/admin/:id/items', protect, async (req, res) => {
  try {
    if (!req.admin) {
      return res.status(403).json({ message: 'Not authorized, admin only' });
    }

    const { items, shippingAddress } = req.body;
    if ((!items || items.length === 0) && !shippingAddress) {
      return res.status(400).json({ message: 'Items list or shipping address is required' });
    }

    const { Order: OrderModel, User: UserModel, Product: ProductModel, Seller: SellerModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    // Update consignee shipping address if provided
    if (shippingAddress && typeof shippingAddress === 'object') {
      order.shippingAddress = {
        name: shippingAddress.name || order.shippingAddress?.name || '',
        phone: shippingAddress.phone || order.shippingAddress?.phone || '',
        address: shippingAddress.address || order.shippingAddress?.address || '',
        city: shippingAddress.city || order.shippingAddress?.city || '',
        pincode: shippingAddress.pincode || order.shippingAddress?.pincode || '',
        state: shippingAddress.state || order.shippingAddress?.state || '',
        landmark: shippingAddress.landmark || order.shippingAddress?.landmark || ''
      };
    }

    if (items && Array.isArray(items) && items.length > 0) {
      const targetUser = await UserModel.findById(order.userId);
      const userRole = targetUser ? targetUser.role : 'b2c';

      const { locationId: editOrderLocationId, validatedPincode: validatedEditOrderPincode } = await resolveOrderLocationAndPincode(req, order.shippingAddress?.pincode);
      let calculatedTotal = 0;
      let calculatedTotalWithoutCommissions = 0;
      let totalGstCollected = 0;
      let totalCommissionCollected = 0;
      const commissions = await loadCommissions(req);

      const enrichedItems = await Promise.all(items.map(async (item) => {
        const pId = item.productId || item.product;
        const productData = await ProductModel.findById(pId);
        if (!productData) {
          throw new Error(`Product not found: ${pId}`);
        }

        // Enforce positive integer quantity
        const qty = parseInt(item.quantity, 10);
        if (!qty || isNaN(qty) || qty <= 0 || Number(item.quantity) !== qty) {
          throw new Error(`Invalid quantity for product "${productData.name}". Quantity must be a positive integer.`);
        }
        item.quantity = qty;

        const pDataObj = productData.toObject ? productData.toObject() : productData;
        const enrichedProduct = applyCommission(pDataObj, commissions, validatedEditOrderPincode, {
          strictPincode: true,
          locationId: editOrderLocationId
        });

        let basePriceObj = enrichedProduct;
        let rawBasePriceObj = pDataObj;
        let name = item.name || enrichedProduct.name || productData.name;
        let gstPercent = productData.gstPercent || 0;

        const variantArray = userRole === 'b2b' ? (enrichedProduct.b2b || []) : (enrichedProduct.b2c || []);
        const rawVariantArray = userRole === 'b2b' ? (pDataObj.b2b || []) : (pDataObj.b2c || []);
        const targetSize = item.variantSize || item.selectedPacketSize || item.sizeName;

        if (targetSize && variantArray.length > 0) {
          const variant = variantArray.find(v => (v.packetSize || v.sizeName) === targetSize);
          const rawVariant = rawVariantArray.find(v => (v.packetSize || v.sizeName) === targetSize);
          if (variant) {
            basePriceObj = variant;
            if (rawVariant) rawBasePriceObj = rawVariant;
            const sizeStr = variant.packetSize || variant.sizeName;
            if (sizeStr && !name.includes(sizeStr)) {
              name = `${name} - ${sizeStr}`;
            }
          }
        } else if (targetSize && enrichedProduct.variants && enrichedProduct.variants.length > 0) {
          const variant = enrichedProduct.variants.find(v => v.sizeName === targetSize);
          const rawVariant = (pDataObj.variants || []).find(v => v.sizeName === targetSize);
          if (variant) {
            basePriceObj = variant;
            if (rawVariant) rawBasePriceObj = rawVariant;
            if (variant.sizeName && !name.includes(variant.sizeName)) {
              name = `${name} - ${variant.sizeName}`;
            }
          }
        }

        if (!targetSize && (!basePriceObj.price || basePriceObj.price === 0)) {
          const fallbackArray = userRole === 'b2b' ?
            (enrichedProduct.b2b?.length ? enrichedProduct.b2b : enrichedProduct.variants) :
            (enrichedProduct.b2c?.length ? enrichedProduct.b2c : enrichedProduct.variants);
          const rawFallbackArray = userRole === 'b2b' ?
            (pDataObj.b2b?.length ? pDataObj.b2b : pDataObj.variants) :
            (pDataObj.b2c?.length ? pDataObj.b2c : pDataObj.variants);
          if (fallbackArray && fallbackArray.length > 0) {
            basePriceObj = fallbackArray[0];
            if (rawFallbackArray && rawFallbackArray.length > 0) {
              rawBasePriceObj = rawFallbackArray[0];
            }
          }
        }

        let rawPrice = userRole === 'b2b'
          ? (rawBasePriceObj.sellerB2bPrice !== undefined && rawBasePriceObj.sellerB2bPrice !== null ? rawBasePriceObj.sellerB2bPrice : (rawBasePriceObj.b2bPrice || rawBasePriceObj.sellerPrice || rawBasePriceObj.price))
          : (rawBasePriceObj.sellerPrice !== undefined && rawBasePriceObj.sellerPrice !== null ? rawBasePriceObj.sellerPrice : rawBasePriceObj.price);

        if (userRole === 'b2b' && basePriceObj.priceTiers && basePriceObj.priceTiers.length > 0) {
          const sortedTiers = [...basePriceObj.priceTiers].sort((a, b) => b.minQty - a.minQty);
          const applicableTier = sortedTiers.find(t => item.quantity >= t.minQty);
          if (applicableTier && rawBasePriceObj.priceTiers && rawBasePriceObj.priceTiers.length > 0) {
            const rawApplicableTier = rawBasePriceObj.priceTiers.find(t => t.minQty === applicableTier.minQty);
            if (rawApplicableTier) {
              rawPrice = rawApplicableTier.sellerPrice !== undefined ? rawApplicableTier.sellerPrice : rawApplicableTier.price;
            }
          }
        }

        // Check Maximum Order Quantity (MOQ) limit
        const maxOrderLimit = productData.maxOrderQuantity !== undefined && productData.maxOrderQuantity !== null
          ? Number(productData.maxOrderQuantity)
          : (productData.moq !== undefined && productData.moq !== null ? Number(productData.moq) : null);

        if (maxOrderLimit && maxOrderLimit > 0 && item.quantity > maxOrderLimit) {
          throw new Error(`Maximum ${maxOrderLimit} units allowed per order for "${productData.name}". Requested: ${item.quantity}`);
        }

        // Check stock limit
        const targetSizeCheck = item.variantSize || item.selectedPacketSize;
        const stockInfo = getProductStock(productData, targetSizeCheck, userRole);
        if (stockInfo.stock < item.quantity) {
          throw new Error(`Insufficient stock for product "${productData.name}"${targetSizeCheck ? ` (${targetSizeCheck})` : ''}. Available: ${stockInfo.stock}, Requested: ${item.quantity}`);
        }

        const itemPackagingType = rawBasePriceObj?.packagingType || productData?.packagingType || productData?.unit || 'BAG';
        const itemMeasurementBasis = rawBasePriceObj?.measurementBasis || rawBasePriceObj?.measurementUnit || productData?.measurementBasis || productData?.measurementUnit || 'KG';
        const itemPriceBasis = rawBasePriceObj?.priceBasis || productData?.priceBasis || (rawBasePriceObj?.isPackagePrice ? 'per_package' : 'per_unit');
        const commRule = findCategoryCommission(commissions, productData.categoryId, itemPackagingType, itemMeasurementBasis, validatedEditOrderPincode, {
          strictPincode: true,
          locationId: editOrderLocationId
        });
        const commType = commRule ? (commRule.commissionType || 'flat') : 'flat';
        const commVal = commRule ? (Number(commRule.commissionValue) || 0) : 0;
        const commUnit = commRule?.unit || itemMeasurementBasis;

        const targetUnitSize = extractUnitSize(
          item.unitSize ||
          (rawBasePriceObj && rawBasePriceObj.unitSize) ||
          (basePriceObj && basePriceObj.unitSize) ||
          targetSizeCheck ||
          (productData && productData.unitSize),
          1
        );

        const breakdown = calculatePricingBreakdown({
          sellerUnitPrice: Number(rawPrice) || 0,
          sellerPrice: Number(rawPrice) || 0,
          sellerPricePerBaseUnit: rawBasePriceObj?.sellerPricePerBaseUnit,
          sellerPricePerProductUnit: rawBasePriceObj?.sellerPricePerProductUnit,
          priceBasis: itemPriceBasis,
          packagingType: itemPackagingType,
          measurementBasis: itemMeasurementBasis,
          unit: itemPackagingType,
          measurementUnit: itemMeasurementBasis,
          commissionUnit: commUnit,
          commissionType: commType,
          commissionValue: Number(commVal) || 0,
          unitSize: targetUnitSize,
          gstPercent: gstPercent,
          quantity: item.quantity,
          availableStock: productData ? (productData.stock || 0) : 0,
          isB2B: userRole === 'b2b'
        });

        let sellerInfo = null;
        if (productData.sellerId) {
          const seller = await SellerModel.findById(productData.sellerId);
          if (seller) {
            sellerInfo = {
              sellerId: seller._id,
              name: seller.name || seller.storeName,
              phone: seller.phone,
              address: seller.pickupLocation?.address || seller.businessAddress,
              lat: seller.pickupLocation?.lat,
              lng: seller.pickupLocation?.lng
            };
          }
        }

        calculatedTotal += breakdown.finalCustomerAmount;
        calculatedTotalWithoutCommissions += (breakdown.totalSellerAmount + breakdown.totalGst);
        totalGstCollected += breakdown.totalGst;
        totalCommissionCollected += breakdown.totalCommission;

        return {
          productId: pId,
          variantId: (basePriceObj && basePriceObj !== enrichedProduct) ? (basePriceObj._id || null) : null,
          variantSize: targetSize,
          name: name,
          quantity: item.quantity,
          orderedQuantity: item.quantity,
          packagingType: breakdown.packagingType,
          measurementBasis: breakdown.measurementBasis,
          productUnitSize: breakdown.unitSize,
          unitSize: breakdown.unitSize,
          sellerPriceBasis: breakdown.sellerPriceBasis,
          sellerPricePerBaseUnit: breakdown.sellerPricePerBaseUnit,
          sellerPricePerPackage: breakdown.sellerPricePerPackage,
          sellerPricePerProductUnit: breakdown.sellerPricePerProductUnit,
          adminCommissionRate: breakdown.adminCommissionRate,
          adminCommissionPerBaseUnit: breakdown.adminCommissionPerBaseUnit,
          commissionMeasurementUnit: breakdown.commissionMeasurementUnit,
          commissionPerPackage: breakdown.commissionPerPackage,
          commissionPerProductUnit: breakdown.commissionPerProductUnit,
          totalMeasurementQuantity: breakdown.totalMeasurementQuantity,
          totalProductWeight: breakdown.totalProductWeight,
          totalSellerAmount: breakdown.totalSellerAmount,
          totalSellerPrice: breakdown.totalSellerAmount,
          totalCommission: breakdown.totalCommission,
          subtotal: breakdown.subtotal,
          gstRate: breakdown.gstRate,
          gstPercent: breakdown.gstPercent,
          gstAmount: breakdown.totalGst,
          unitGstAmount: breakdown.unitGst,
          finalCustomerAmount: breakdown.finalCustomerAmount,
          price: breakdown.unitCustomerPrice,
          unitCustomerPrice: breakdown.unitCustomerPrice,
          normalPrice: breakdown.sellerPricePerPackage,
          sellerUnitPrice: breakdown.sellerPricePerPackage,
          unit: breakdown.packagingType,
          commissionType: breakdown.commissionType,
          commissionValue: breakdown.adminCommissionRate,
          commissionRate: breakdown.adminCommissionRate,
          commissionAmount: breakdown.commissionPerPackage,
          unitCommission: breakdown.commissionPerPackage,
          finalCustomerPrice: breakdown.finalCustomerAmount,
          availableStock: breakdown.availableStock,
          stockTotalCommission: breakdown.stockTotalCommission,
          image: productData.imageUrl || productData.image,
          seller: sellerInfo,
          product: {
            name: productData.name,
            image: productData.imageUrl || productData.image,
            imageUrl: productData.imageUrl || productData.image
          }
        };
      }));

      order.items = enrichedItems;
      order.totalAmount = round2(calculatedTotal + (order.deliveryCharge ?? 0));
      order.totalAmountWithoutCommissions = round2(calculatedTotalWithoutCommissions);
      order.totalCommissionAmount = round2(totalCommissionCollected);
      order.totalGstAmount = round2(totalGstCollected);
    }

    await order.save();

    const populated = await OrderModel.findById(order._id)
      .populate('userId', 'name email role businessName companyName')
      .populate('driverId', 'name phone vehicleNo vehicleDetails')
      .populate('cashPersonId', 'name phone');

    emitOrderRealtimeUpdate(populated, 'update');

    res.json(populated);
  } catch (error) {
    console.error('Admin order items update error:', error);
    res.status(500).json({ message: error.message });
  }
});


// --------------------------------------------------------
// REVERSE LOGISTICS: INDIVIDUAL PRODUCT RETURN ENDPOINTS
// --------------------------------------------------------

// @route   POST /api/orders/:id/items/:itemId/return
// @desc    Customer requests a return for a specific item
router.post('/:id/items/:itemId/return', protect, async (req, res) => {
  try {
    const { returnReason, returnComment, returnImage } = req.body;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    if (order.orderStatus !== 'Delivered' && order.orderStatus !== 'Partially Returned') {
      return res.status(400).json({ message: 'Can only return items from delivered orders' });
    }

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ message: 'Item not found in order' });

    if (item.returnStatus !== 'None' && item.returnStatus !== 'Return Rejected') {
      return res.status(400).json({ message: 'Return already requested for this item' });
    }

    item.returnStatus = 'Return Requested';
    item.returnReason = returnReason || null;
    item.returnComment = returnComment || null;
    item.returnImage = returnImage || null;
    item.refundAccountName = req.body.refundAccountName || null;
    item.refundBankName = req.body.refundBankName || null;
    item.refundAccountNumber = req.body.refundAccountNumber || null;
    item.refundIfscCode = req.body.refundIfscCode || null;

    order.returnStatus = 'Requested';

    if (order.orderStatus === 'Delivered') {
      order.orderStatus = 'Return Requested';
    }

    ensureReturnCustomerOtp(order);

    const returnRequestedAt = new Date();
    await order.save();
    await recordSellerHistoryEvent(req, order, {
      sellerIds: item.seller?.sellerId ? [item.seller.sellerId] : undefined,
      activityType: 'returns',
      activity: 'Return Requested',
      status: item.returnStatus,
      occurredAt: returnRequestedAt,
      description: item.returnReason || 'Return requested for an order item',
      metadata: { itemId: item._id?.toString(), itemName: item.name || '' }
    });
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/orders/:id/return-request
// @desc    Customer submits a return request for the order
// @access  Private (Customer only)
router.post('/:id/return-request', protect, async (req, res) => {
  try {
    const { returnReason, returnComment, returnImage, returnImages, refundAccountName, refundBankName, refundAccountNumber, refundIfscCode } = req.body;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'name email phone');
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // Validate ownership
    const isOwner = order.userId?._id?.toString() === req.user._id.toString();
    const isAdmin = !!req.admin || ['super_admin', 'normal_admin', 'manager', 'logistics', 'sales'].includes(req.user.role);
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Not authorized to request return for this order' });
    }

    if (order.orderStatus !== 'Delivered' && order.orderStatus !== 'Partially Returned') {
      return res.status(400).json({ message: 'Returns can only be requested for delivered orders.' });
    }

    if (['Pending', 'Requested', 'Approved'].includes(order.returnStatus)) {
      return res.status(400).json({ message: 'A return request is already active for this order.' });
    }

    order.returnStatus = 'Pending';
    order.orderStatus = 'Return Requested';
    order.returnReason = returnReason || 'Return Requested by Customer';
    order.returnComment = returnComment || null;
    order.returnImage = returnImage || (Array.isArray(returnImages) && returnImages[0]) || null;
    if (Array.isArray(returnImages)) {
      order.returnImages = returnImages;
    }
    order.returnRequestedAt = new Date();
    order.refundAccountName = refundAccountName || null;
    order.refundBankName = refundBankName || null;
    order.refundAccountNumber = refundAccountNumber || null;
    order.refundIfscCode = refundIfscCode || null;

    if (order.items && order.items.length > 0) {
      order.items.forEach(item => {
        item.returnStatus = 'Return Requested';
        item.returnReason = returnReason || null;
        item.returnComment = returnComment || null;
        item.returnImage = returnImage || null;
      });
    }

    ensureReturnCustomerOtp(order);

    await order.save();
    await recordSellerHistoryEvent(req, order, {
      activityType: 'returns',
      activity: 'Return Requested',
      status: order.returnStatus,
      occurredAt: order.returnRequestedAt,
      description: order.returnReason || 'Return requested by customer'
    });
    emitOrderRealtimeUpdate(order, 'update');

    res.json({
      success: true,
      message: 'Return request submitted successfully. Waiting for admin approval.',
      order
    });
  } catch (error) {
    console.error('[POST /api/orders/:id/return-request] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/return-approve
// @desc    Admin approves order return request
// @access  Private (Admin only)
router.put('/:id/return-approve', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Only authorized Admin users can approve returns.' });
    }

    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'name email phone');
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // Validate that order has a pending return request
    const isPending = ['Pending', 'Requested', 'Return Requested'].includes(order.returnStatus) ||
      (Array.isArray(order.items) && order.items.some(i => ['Return Requested', 'Requested', 'Pending'].includes(i.returnStatus))) ||
      order.orderStatus === 'Return Requested';

    if (!isPending) {
      return res.status(400).json({ message: 'This order does not have a pending return request awaiting approval.' });
    }

    if (order.returnStatus === 'Approved' || order.returnStatus === 'Return Approved') {
      return res.status(400).json({ message: 'Return request has already been approved.' });
    }

    // Update return status & metadata
    const adminUser = req.admin || req.user || {};
    const adminId = (adminUser._id && mongoose.Types.ObjectId.isValid(adminUser._id)) ? adminUser._id : undefined;

    order.returnStatus = 'Approved';
    order.returnApprovedAt = new Date();
    order.returnApprovedBy = {
      ...(adminId ? { id: adminId } : {}),
      name: adminUser.name || 'Admin',
      email: adminUser.email || ''
    };
    ensureReturnCustomerOtp(order);
    // Safely set orderStatus matching the running schema enum
    const validOrderStatuses = OrderModel.schema?.path('orderStatus')?.enumValues || [];
    if (validOrderStatuses.includes('Return Approved')) {
      order.orderStatus = 'Return Approved';
    } else {
      order.orderStatus = 'Return Requested';
    }

    // Update item return statuses
    const hasSpecificRequestedItems = order.items && order.items.some(i => ['Return Requested', 'Requested', 'Pending'].includes(i.returnStatus));
    if (order.items && order.items.length > 0) {
      order.items.forEach(item => {
        if (['Return Requested', 'Requested', 'Pending'].includes(item.returnStatus)) {
          item.returnStatus = 'Return Approved';
        } else if (!hasSpecificRequestedItems && (item.returnStatus === 'None' || !item.returnStatus)) {
          item.returnStatus = 'Return Approved';
        }
      });
    }

    try {
      await order.save({ validateModifiedOnly: true });
    } catch (saveErr) {
      if (saveErr.name === 'ValidationError' && (saveErr.errors?.orderStatus || saveErr.message?.includes('orderStatus'))) {
        order.orderStatus = 'Return Requested';
        await order.save({ validateModifiedOnly: true });
      } else {
        throw saveErr;
      }
    }
    await recordSellerHistoryEvent(req, order, {
      activityType: 'returns',
      activity: 'Return Approved',
      status: order.returnStatus,
      occurredAt: order.returnApprovedAt,
      description: 'Return request approved'
    });
    emitOrderRealtimeUpdate(order, 'update');

    // Notify customer via email if available
    const customerEmail = order.userId?.email || order.shippingAddress?.email;
    const customerName = order.userId?.name || order.shippingAddress?.name || 'Customer';
    if (customerEmail) {
      sendEmail({
        to: customerEmail,
        subject: `Return Request Approved - Order #${order._id.toString().slice(-6).toUpperCase()}`,
        html: `
          <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 12px; overflow: hidden;">
            <div style="background-color: #10b981; color: white; padding: 24px; text-align: center;">
              <h1 style="margin: 0; font-size: 24px;">Return Request Approved</h1>
            </div>
            <div style="padding: 24px;">
              <p>Hello <strong>${customerName}</strong>,</p>
              <p>Your return request for Order <strong>#${order._id.toString().slice(-6).toUpperCase()}</strong> has been <strong>approved</strong> by our quality team on ${new Date().toLocaleDateString('en-IN')}.</p>
              <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; padding: 16px; border-radius: 8px; margin: 16px 0;">
                <p style="margin: 0; color: #166534; font-weight: bold;">Status: Approved for Return Pickup</p>
                <p style="margin: 8px 0 0; color: #166534; font-size: 15px;">Return Pickup OTP: <strong style="font-size: 18px; letter-spacing: 3px;">${order.returnCustomerOtp}</strong></p>
                <p style="margin: 4px 0 0; color: #15803d; font-size: 13px;">Our delivery associate will be assigned shortly for reverse pickup. Share this OTP with the driver when handing over the package.</p>
              </div>
              <p>Thank you for shopping with Zudo!</p>
            </div>
          </div>
        `
      }).catch(err => console.error('Return approval email failed:', err.message));
    }

    res.json({
      success: true,
      message: 'Return request approved successfully',
      order
    });
  } catch (error) {
    console.error('[PUT /api/orders/:id/return-approve] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/return-reject
// @desc    Admin rejects order return request
// @access  Private (Admin only)
router.put('/:id/return-reject', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Only authorized Admin users can reject returns.' });
    }

    const { rejectionReason, reason } = req.body;
    const finalReason = rejectionReason || reason;
    if (!finalReason || !finalReason.trim()) {
      return res.status(400).json({ message: 'Rejection reason is required to reject a return request.' });
    }

    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id).populate('userId', 'name email phone');
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // Validate that order has a pending return request
    const isPending = ['Pending', 'Requested', 'Return Requested'].includes(order.returnStatus) ||
      (Array.isArray(order.items) && order.items.some(i => ['Return Requested', 'Requested', 'Pending'].includes(i.returnStatus))) ||
      order.orderStatus === 'Return Requested';

    if (!isPending) {
      return res.status(400).json({ message: 'This order does not have a pending return request awaiting approval/rejection.' });
    }

    if (order.returnStatus === 'Rejected' || order.returnStatus === 'Return Rejected') {
      return res.status(400).json({ message: 'Return request has already been rejected.' });
    }

    // Update return status & metadata
    const adminUser = req.admin || req.user || {};
    const adminId = (adminUser._id && mongoose.Types.ObjectId.isValid(adminUser._id)) ? adminUser._id : undefined;

    order.returnStatus = 'Rejected';
    order.returnRejectedAt = new Date();
    order.returnRejectedBy = {
      ...(adminId ? { id: adminId } : {}),
      name: adminUser.name || 'Admin',
      email: adminUser.email || ''
    };
    order.returnRejectionReason = finalReason.trim();

    // If order was marked as Return Requested, revert to Delivered
    const validOrderStatuses = OrderModel.schema?.path('orderStatus')?.enumValues || [];
    if (order.orderStatus === 'Return Requested') {
      order.orderStatus = 'Delivered';
    } else if (validOrderStatuses.includes('Return Rejected')) {
      order.orderStatus = 'Return Rejected';
    } else {
      order.orderStatus = 'Delivered';
    }

    // Update item return statuses
    if (order.items && order.items.length > 0) {
      order.items.forEach(item => {
        if (['Return Requested', 'Requested', 'Pending'].includes(item.returnStatus)) {
          item.returnStatus = 'Return Rejected';
        }
      });
    }

    try {
      await order.save({ validateModifiedOnly: true });
    } catch (saveErr) {
      if (saveErr.name === 'ValidationError' && (saveErr.errors?.orderStatus || saveErr.message?.includes('orderStatus'))) {
        order.orderStatus = 'Delivered';
        await order.save({ validateModifiedOnly: true });
      } else {
        throw saveErr;
      }
    }
    await recordSellerHistoryEvent(req, order, {
      activityType: 'returns',
      activity: 'Return Rejected',
      status: order.returnStatus,
      occurredAt: order.returnRejectedAt,
      description: finalReason
    });
    emitOrderRealtimeUpdate(order, 'update');

    // Notify customer via email if available
    const customerEmail = order.userId?.email || order.shippingAddress?.email;
    const customerName = order.userId?.name || order.shippingAddress?.name || 'Customer';
    if (customerEmail) {
      sendEmail({
        to: customerEmail,
        subject: `Update on Return Request - Order #${order._id.toString().slice(-6).toUpperCase()}`,
        html: `
          <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; border-radius: 12px; overflow: hidden;">
            <div style="background-color: #ef4444; color: white; padding: 24px; text-align: center;">
              <h1 style="margin: 0; font-size: 24px;">Return Request Declined</h1>
            </div>
            <div style="padding: 24px;">
              <p>Hello <strong>${customerName}</strong>,</p>
              <p>Your return request for Order <strong>#${order._id.toString().slice(-6).toUpperCase()}</strong> has been reviewed and could not be approved at this time.</p>
              <div style="background-color: #fef2f2; border: 1px solid #fecaca; padding: 16px; border-radius: 8px; margin: 16px 0;">
                <p style="margin: 0; color: #991b1b; font-weight: bold;">Reason for Rejection:</p>
                <p style="margin: 4px 0 0; color: #b91c1c; font-size: 14px;">${finalReason.trim()}</p>
              </div>
              <p>If you have any questions or require further clarification, please feel free to reach out to our support team.</p>
              <p>Best regards,<br/><strong>Team Zudo</strong></p>
            </div>
          </div>
        `
      }).catch(err => console.error('Return rejection email failed:', err.message));
    }

    res.json({
      success: true,
      message: 'Return request rejected successfully',
      order
    });
  } catch (error) {
    console.error('[PUT /api/orders/:id/return-reject] Error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/items/:itemId/return-status
// @desc    Admin/Seller approves or rejects a return request
router.put('/:id/items/:itemId/return-status', protect, async (req, res) => {
  try {
    const { status } = req.body;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const item = order.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ message: 'Item not found in order' });

    if (item.returnStatus !== 'Return Requested') {
      return res.status(400).json({ message: 'Item is not awaiting return approval' });
    }

    const previousReturnStatus = item.returnStatus;
    item.returnStatus = status;

    const validOrderStatuses = OrderModel.schema?.path('orderStatus')?.enumValues || [];
    if (status === 'Return Approved') {
      order.returnStatus = 'Approved';
      if (validOrderStatuses.includes('Return Approved')) {
        order.orderStatus = 'Return Approved';
      }
      ensureReturnCustomerOtp(order);
    } else if (status === 'Return Rejected') {
      const anyStillRequested = order.items.some(i => i.returnStatus === 'Return Requested');
      const anyApproved = order.items.some(i => ['Return Approved', 'Picked Up from Customer', 'Returned to Seller'].includes(i.returnStatus));
      if (!anyStillRequested && !anyApproved) {
        order.orderStatus = 'Delivered';
        order.returnStatus = 'Rejected';
      }
    }

    try {
      await order.save({ validateModifiedOnly: true });
    } catch (saveErr) {
      if (saveErr.name === 'ValidationError' && (saveErr.errors?.orderStatus || saveErr.message?.includes('orderStatus'))) {
        order.orderStatus = 'Delivered';
        await order.save({ validateModifiedOnly: true });
      } else {
        throw saveErr;
      }
    }
    if (previousReturnStatus !== item.returnStatus) {
      await recordSellerHistoryEvent(req, order, {
        sellerIds: item.seller?.sellerId ? [item.seller.sellerId] : undefined,
        activityType: 'returns',
        activity: item.returnStatus,
        fromStatus: previousReturnStatus,
        status: item.returnStatus,
        occurredAt: order.updatedAt || new Date(),
        description: item.returnReason || `Return item status changed to ${item.returnStatus}`,
        metadata: { itemId: item._id?.toString(), itemName: item.name || '' }
      });
    }
    emitOrderRealtimeUpdate(order, 'update');
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/assign-return-driver
// @desc    Admin assigns a driver for return pickup and generates OTPs
router.put('/:id/assign-return-driver', protect, async (req, res) => {
  try {
    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    if (!isAdmin) {
      return res.status(403).json({ message: '403 Forbidden: Only Admins can assign return drivers.' });
    }

    const { driverId } = req.body;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const approvedItems = order.items.filter(i => i.returnStatus === 'Return Approved');
    if (approvedItems.length === 0) {
      return res.status(400).json({ message: 'No items are approved for return' });
    }

    order.returnDriverId = driverId;
    order.orderStatus = 'Return Driver Assigned';
    ensureReturnCustomerOtp(order);

    const uniqueSellerIds = [...new Set(approvedItems.map(i => i.seller.sellerId.toString()))];
    order.sellerReturnPickups = uniqueSellerIds.map(sId => ({
      sellerId: sId,
      status: 'Pending',
      returnOtp: null, // Generated only after customer return pickup OTP is verified
      returnOtpExpiresAt: null,
      returnOtpAttempts: 0,
      returnOtpVerifiedAt: null
    }));

    await order.save();

    const populated = await OrderModel.findById(order._id)
      .populate('userId', 'name email phone businessName companyName')
      .populate('returnDriverId', 'name phone vehicleNo vehicleDetails');

    emitOrderRealtimeUpdate(populated, 'update');
    res.json(populated);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/return-pickup
// @desc    Driver picks up items from customer (Assigned Return Driver or Admin)
router.put('/:id/return-pickup', protect, async (req, res) => {
  try {
    const otp = req.body.otp ?? req.body.returnCustomerOtp ?? req.body.pickupOtp ?? req.body.code;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    const isAssignedReturnDriver = req.user?.role === 'driver' && order.returnDriverId?.toString() === req.user._id.toString();
    if (!isAdmin && !isAssignedReturnDriver) {
      return res.status(403).json({ message: '403 Forbidden: Not authorized to execute return pickup for this order.' });
    }

    if (!order.returnCustomerOtp) {
      return res.status(400).json({ message: 'Return customer OTP is missing or has already been verified.' });
    }
    if (order.returnCustomerOtpExpiresAt && new Date() > new Date(order.returnCustomerOtpExpiresAt)) {
      return res.status(400).json({ message: 'Return customer OTP has expired. Please reassign return driver to generate a new OTP.' });
    }
    if ((order.returnCustomerOtpAttempts || 0) >= 5) {
      return res.status(429).json({ message: 'Too many invalid OTP attempts. Return customer OTP is locked.' });
    }
    if (!otp || String(order.returnCustomerOtp).trim() !== String(otp).trim()) {
      order.returnCustomerOtpAttempts = (order.returnCustomerOtpAttempts || 0) + 1;
      await order.save();
      const remaining = Math.max(0, 5 - order.returnCustomerOtpAttempts);
      return res.status(400).json({ message: `Invalid customer return OTP. ${remaining} attempt(s) remaining.` });
    }

    const usedCustomerOtp = String(order.returnCustomerOtp).trim();
    let updatedCount = 0;
    order.items.forEach(item => {
      if (item.returnStatus === 'Return Approved') {
        item.returnStatus = 'Picked Up from Customer';
        updatedCount++;
      }
    });

    if (updatedCount > 0) {
      order.orderStatus = 'Out for Return';
      order.returnCustomerOtp = null; // Invalidate after single use
      order.returnCustomerOtpVerifiedAt = new Date();
      const RETURN_OTP_EXPIRY_MS = 24 * 60 * 60 * 1000;
      const expiresAt = new Date(Date.now() + RETURN_OTP_EXPIRY_MS);
      if (Array.isArray(order.sellerReturnPickups)) {
        order.sellerReturnPickups.forEach(sp => {
          if (sp.status !== 'Returned to Seller') {
            let sellerOtp = generateOTP(6);
            while (sellerOtp === usedCustomerOtp) {
              sellerOtp = generateOTP(6);
            }
            sp.returnOtp = sellerOtp;
            sp.returnOtpExpiresAt = expiresAt;
            sp.returnOtpAttempts = 0;
            sp.returnOtpVerifiedAt = null;
          }
        });
      }
    }

    await order.save();
    if (updatedCount > 0) {
      await recordSellerHistoryEvent(req, order, {
        activityType: 'returns',
        activity: 'Return Pickup Completed',
        status: order.orderStatus,
        occurredAt: order.updatedAt || new Date(),
        description: `${updatedCount} return item${updatedCount === 1 ? '' : 's'} collected from customer`
      });
    }
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/return-delivery
// @desc    Driver drops off items to a specific seller (Assigned Return Driver or Admin)
router.put('/:id/return-delivery', protect, async (req, res) => {
  try {
    const { sellerId } = req.body;
    const otp = req.body.otp ?? req.body.returnOtp ?? req.body.sellerReturnOtp ?? req.body.code;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    const isAdmin = !!req.admin || ['super_admin', 'superadmin', 'normal_admin', 'manager', 'logistics', 'sales', 'accounting', 'b2b_admin', 'b2c_admin'].includes(req.user?.role);
    const isAssignedReturnDriver = req.user?.role === 'driver' && order.returnDriverId?.toString() === req.user._id.toString();
    if (!isAdmin && !isAssignedReturnDriver) {
      return res.status(403).json({ message: '403 Forbidden: Not authorized to complete return drop-off for this order.' });
    }

    const requestedSellerId = sellerId ? String(sellerId).trim() : '';
    const pickups = Array.isArray(order.sellerReturnPickups) ? order.sellerReturnPickups : [];
    const pendingPickups = pickups.filter(sp => sp.status !== 'Returned to Seller');

    let sellerPickup = requestedSellerId
      ? pickups.find(sp => sp.sellerId && sp.sellerId.toString() === requestedSellerId)
      : null;

    // Driver app's /driver/assigned swaps item.seller.sellerId with customer userId,
    // so sellerId sent by the driver app may be the customer ID or omitted.
    if (!sellerPickup && pendingPickups.length > 0) {
      const cleanOtp = otp ? String(otp).trim() : '';
      if (cleanOtp) {
        sellerPickup = pendingPickups.find(sp => sp.returnOtp && String(sp.returnOtp).trim() === cleanOtp) || null;
      }
      if (!sellerPickup && pendingPickups.length === 1) {
        sellerPickup = pendingPickups[0];
      }
    }

    if (!sellerPickup) {
      if (pickups.length > 0 && pendingPickups.length === 0) {
        return res.status(400).json({ message: 'Return drop-off OTP has already been verified for this order' });
      }
      return res.status(400).json({ message: 'Seller return info not found' });
    }

    const resolvedSellerId = sellerPickup.sellerId ? sellerPickup.sellerId.toString() : requestedSellerId;

    const hasPickedUpItems = order.items.some(
      item => item.returnStatus === 'Picked Up from Customer' && item.seller?.sellerId?.toString() === resolvedSellerId
    );
    if (!hasPickedUpItems && order.orderStatus !== 'Out for Return') {
      return res.status(400).json({ message: 'Cannot verify seller handover before customer return pickup is completed.' });
    }

    if (sellerPickup.status === 'Returned to Seller' || !sellerPickup.returnOtp) {
      return res.status(400).json({ message: 'Return drop-off OTP has already been verified for this seller' });
    }
    if (sellerPickup.returnOtpExpiresAt && new Date() > new Date(sellerPickup.returnOtpExpiresAt)) {
      return res.status(400).json({ message: 'Seller return handover OTP has expired.' });
    }
    if ((sellerPickup.returnOtpAttempts || 0) >= 5) {
      return res.status(429).json({ message: 'Too many invalid OTP attempts. Seller handover OTP is locked.' });
    }
    if (!otp || String(sellerPickup.returnOtp).trim() !== String(otp).trim()) {
      sellerPickup.returnOtpAttempts = (sellerPickup.returnOtpAttempts || 0) + 1;
      await order.save();
      const remaining = Math.max(0, 5 - sellerPickup.returnOtpAttempts);
      return res.status(400).json({ message: `Invalid seller return OTP. ${remaining} attempt(s) remaining.` });
    }

    sellerPickup.status = 'Returned to Seller';
    sellerPickup.returnOtp = null; // Invalidate after single use
    sellerPickup.returnOtpVerifiedAt = new Date();

    order.items.forEach(item => {
      if (item.returnStatus === 'Picked Up from Customer' && item.seller?.sellerId?.toString() === resolvedSellerId) {
        item.returnStatus = 'Returned to Seller';
      }
    });

    // Restore variant stock when returned to seller
    try {
      const { Product: ProductModel } = getModels(req);
      for (const item of order.items) {
        if (item.returnStatus === 'Returned to Seller' && item.seller?.sellerId?.toString() === resolvedSellerId) {
          await adjustProductStock(ProductModel, item.productId, item.variantSize, item.quantity, order.userId?.role);
        }
      }
    } catch (stockErr) {
      console.error('Failed to restore variant stock on return-delivery:', stockErr.message);
    }

    const allReturnsComplete = order.sellerReturnPickups.every(sp => sp.status === 'Returned to Seller');
    if (allReturnsComplete) {
      const totalItems = order.items.length;
      const returnedItemsCount = order.items.filter(i => i.returnStatus === 'Returned to Seller').length;

      if (returnedItemsCount === totalItems) {
        order.orderStatus = 'Returned';
      } else {
        order.orderStatus = 'Partially Returned';
      }
    }

    await order.save();
    await recordSellerHistoryEvent(req, order, {
      sellerIds: resolvedSellerId ? [resolvedSellerId] : undefined,
      activityType: 'returns',
      activity: 'Returned to Seller',
      status: sellerPickup.status,
      occurredAt: order.updatedAt || new Date(),
      description: 'Returned items delivered to seller'
    });
    emitOrderRealtimeUpdate(order, 'update');
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/orders/admin/:id
// @desc    Admin deletes an order (completely cleans up order and associated seller history records)
router.delete('/admin/:id', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const orderId = req.params.id;
    const order = await OrderModel.findById(orderId);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    // 1. Delete the order document itself
    await OrderModel.findByIdAndDelete(orderId);

    const activeDb = req.db || OrderModel.db || mongoose.connection;
    const orderObjId = mongoose.Types.ObjectId.isValid(orderId) ? new mongoose.Types.ObjectId(orderId) : order._id;
    const orderIdStr = orderId.toString();

    // 2. Cascade delete corresponding SellerHistoryEvent records to prevent orphaned records in seller history
    try {
      const SellerHistoryEventModel = activeDb.models?.SellerHistoryEvent ||
        (activeDb.model ? activeDb.model('SellerHistoryEvent', require('../models/SellerHistoryEvent').schema) : require('../models/SellerHistoryEvent'));
      await SellerHistoryEventModel.deleteMany({
        $or: [
          { orderId: orderObjId },
          { orderId: orderIdStr },
          { eventKey: { $regex: `^${orderIdStr}:` } },
          { 'metadata.orderId': orderObjId },
          { 'metadata.orderId': orderIdStr }
        ]
      });
    } catch (cleanErr) {
      console.error('[Order Delete] Failed to clean up SellerHistoryEvent:', cleanErr.message);
    }

    // 3. Cascade delete corresponding PaymentAuditLog records for this order
    try {
      const PaymentAuditModel = activeDb.models?.PaymentAuditLog ||
        (activeDb.model ? activeDb.model('PaymentAuditLog', require('../models/PaymentAuditLog').schema) : require('../models/PaymentAuditLog'));
      await PaymentAuditModel.deleteMany({
        $or: [
          { orderId: orderObjId },
          { orderId: orderIdStr },
          { 'metadata.orderId': orderObjId },
          { 'metadata.orderId': orderIdStr }
        ]
      });
    } catch (cleanErr) {
      console.error('[Order Delete] Failed to clean up PaymentAuditLog:', cleanErr.message);
    }

    // 4. Cascade delete/update corresponding SellerInvoice records
    try {
      const SellerInvoiceModel = activeDb.models?.SellerInvoice ||
        (activeDb.model ? activeDb.model('SellerInvoice', require('../models/SellerInvoice').schema) : require('../models/SellerInvoice'));
      await SellerInvoiceModel.deleteMany({
        $or: [
          { orderId: orderObjId },
          { orderId: orderIdStr },
          ...(order.orderNumber ? [{ orderNumber: order.orderNumber }] : [])
        ]
      });
      await SellerInvoiceModel.updateMany(
        { orderIds: { $in: [orderObjId, orderIdStr] } },
        { $pull: { orderIds: { $in: [orderObjId, orderIdStr] } } }
      );
    } catch (cleanErr) {
      console.error('[Order Delete] Failed to clean up SellerInvoice:', cleanErr.message);
    }

    // 5. Emit real-time notification to sync connected seller panels
    try {
      emitOrderRealtimeUpdate(order, 'delete');
      const { getIO } = require('../utils/socket');
      const io = getIO();
      if (io) {
        io.emit('order:deleted', { orderId: orderIdStr, orderNumber: order.orderNumber });
        io.emit('history:refresh', { orderId: orderIdStr });
        io.emit('data_updated', { type: 'order_deleted', orderId: orderIdStr });
      }
    } catch (socketErr) {
      // Socket not initialized or client offline
    }

    res.json({ message: 'Order and associated history removed successfully', orderId: order._id });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/qrcode
// @desc    Update order QR Code (Seller)
// @access  Private (Seller/Admin)
router.put('/:id/qrcode', protect, async (req, res) => {
  const { qrCodeDoc, qrOption } = req.body;
  try {
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    if (qrCodeDoc !== undefined) order.qrCodeDoc = qrCodeDoc;
    if (qrOption !== undefined) order.qrOption = qrOption;

    const updatedOrder = await order.save();
    res.json(updatedOrder);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/orders/:id/routes
// @desc    Update order route assignments (Route 1, Route 2, Route 3)
router.put('/:id/routes', protect, async (req, res) => {
  try {
    const { route1, route2, route3 } = req.body;
    const { Order: OrderModel } = getModels(req);
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });

    if (route1 !== undefined) order.route1 = route1;
    if (route2 !== undefined) order.route2 = route2;
    if (route3 !== undefined) order.route3 = route3;

    await order.save();
    res.json({ message: 'Order routes updated successfully', order });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});


// @route   PUT /api/orders/:id/invoice-number
// @desc    Update custom invoice number and order ref for an order
// @access  Private
router.put('/:id/invoice-number', protect, async (req, res) => {
  try {
    const { Order: OrderModel } = getModels(req);
    const { invoiceNumber, orderRef } = req.body;
    const order = await OrderModel.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    if (invoiceNumber) order.invoiceNumber = invoiceNumber;
    if (orderRef) order.orderRef = orderRef;
    await order.save();
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

router.handleCreateOrder = handleCreateOrder;
module.exports = router;
