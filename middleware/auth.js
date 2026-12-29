const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Driver = require('../models/Driver');
const Seller = require('../models/Seller');
const CashCollector = require('../models/CashCollector');
const Category = require('../models/Category');
const SubCategory = require('../models/SubCategory');
const Product = require('../models/Product');
const Order = require('../models/Order');
const Location = require('../models/Location');
const DeliverySlot = require('../models/DeliverySlot');
const Notification = require('../models/Notification');
const PopupAd = require('../models/PopupAd');
const Banner = require('../models/Banner');
const { connectDBByLocation, getCentralConn } = require('../utils/db_manager');

const findCustomerAccount = async (decoded, req) => {
  if (!decoded?.id || !mongoose.Types.ObjectId.isValid(decoded.id)) return null;
  const checkedDbNames = new Set();

  const tryFindInConn = async (conn, explicitModel = null) => {
    if (!conn && !explicitModel) return null;
    const dbKey = explicitModel?.db?.name || conn?.name;
    if (dbKey && checkedDbNames.has(dbKey)) return null;
    if (dbKey) checkedDbNames.add(dbKey);

    try {
      const UserModel = explicitModel || conn.models.User || conn.model('User', User.schema);
      const doc = await UserModel.findById(decoded.id).select('-password');
      if (doc) {
        return { account: doc, sourceConn: explicitModel?.db || conn || mongoose.connection };
      }
    } catch (e) { }
    return null;
  };

  // 2. Check customer's home DB / location from JWT (supports cross-location switching)
  const homeLoc = decoded.homeDbName || decoded.homeLocationId || decoded.dbName || decoded.locationId;
  if (homeLoc && !['global', 'all', 'null', 'undefined'].includes(String(homeLoc).toLowerCase())) {
    try {
      const homeConn = await connectDBByLocation(decoded.homeLocationId || decoded.locationId || homeLoc, decoded.homeDbName || decoded.dbName || null);
      const homeFound = await tryFindInConn(homeConn);
      if (homeFound) return homeFound;
    } catch (e) { }
  }

  if (decoded.homeDbName) return null;
  const activeFound = await tryFindInConn(req.db || mongoose.connection, req.models?.User || User);
  if (activeFound) return activeFound;

  // 3. Check default mongoose connection if not already checked
  const defFound = await tryFindInConn(mongoose.connection, User);
  if (defFound) return defFound;

  // 4. Fallback scan across active tenant DBs (for legacy JWTs without homeDbName)
  try {
    const { resolveLocationDbName } = require('../utils/aggregator');
    const centralConn = await getCentralConn();
    const CentralLocation = centralConn.models.Location || centralConn.model('Location', Location.schema);
    const activeLocs = await CentralLocation.find({ isActive: { $ne: false } }).lean();
    for (const loc of activeLocs) {
      const tenantDbName = resolveLocationDbName(loc);
      if (!tenantDbName || checkedDbNames.has(tenantDbName)) continue;
      try {
        const tenantConn = await connectDBByLocation(loc._id.toString(), tenantDbName);
        const found = await tryFindInConn(tenantConn);
        if (found) return found;
      } catch (e) { }
    }
  } catch (e) { }

  return null;
};

const protect = async (req, res, next) => {
  if (req.user) return next();
  req.portal = req.headers['x-portal'] || 'Super Admin';
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    try {
      token = req.headers.authorization.split(' ')[1];
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      let locationId = req.isGlobalAccess ? null : (req.locationId || decoded.locationId);
      const dbName = req.isGlobalAccess ? null : (req.dbName || decoded.dbName);
      let account;

      // If role is known from token, check targeted model first to avoid unnecessary queries
      if (decoded.role === 'seller') {
        const SellerModel = req.models?.Seller || Seller;
        account = SellerModel ? await SellerModel.findById(decoded.id).select('-password') : null;
        if (!account && decoded.homeDbName) {
          try {
            const homeConn = await connectDBByLocation(decoded.homeDbName, decoded.homeDbName);
            const HomeSeller = homeConn.models.Seller || homeConn.model('Seller', Seller.schema);
            account = await HomeSeller.findById(decoded.id).select('-password');
          } catch (e) {}
        }
        if (!account) {
          account = await Seller.findById(decoded.id).select('-password');
        }
        if (account) {
          if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
            return res.status(401).json({ message: 'Session expired, logged in from another device', code: 'SESSION_INVALIDATED' });
          }
          req.user = account;
          req.user.role = 'seller';
          req.sellerDb = account.constructor?.db || req.db || mongoose.connection;
          return next();
        }
      } else if (decoded.role === 'driver') {
        const DriverModel = req.models?.Driver || Driver;
        account = DriverModel ? await DriverModel.findById(decoded.id).select('-password') : null;
        if (account) {
          if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
            return res.status(401).json({ message: 'Session expired, logged in from another device', code: 'SESSION_INVALIDATED' });
          }
          req.user = account;
          req.user.role = 'driver';
          return next();
        }
      } else if (decoded.role === 'cash_collector') {
        const CashCollectorModel = req.models?.CashCollector || CashCollector;
        account = CashCollectorModel ? await CashCollectorModel.findById(decoded.id).select('-password') : null;
        if (account) {
          if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
            return res.status(401).json({ message: 'Session expired, logged in from another device', code: 'SESSION_INVALIDATED' });
          }
          req.user = account;
          req.user.role = 'cash_collector';
          return next();
        }
      } else if (decoded.role === 'user' || decoded.role === 'b2c' || decoded.role === 'b2b') {
        const foundCust = await findCustomerAccount(decoded, req);
        if (foundCust) {
          account = foundCust.account;
          if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
            return res.status(401).json({ message: 'Session expired, logged in from another device', code: 'SESSION_INVALIDATED' });
          }
          req.user = account;
          req.userDb = foundCust.sourceConn;
          return next();
        }
      }

      // 1. Try finding in Global DB first, then Central DB (zudo-central)
      account = await Admin.findById(decoded.id).select('-password');
      if (!account) {
        const SalesModel = mongoose.models.Sales || mongoose.model('Sales', Admin.schema, 'sales');
        account = await SalesModel.findById(decoded.id).select('-password');
      }
      if (!account) {
        try {
          const centralConn = await getCentralConn();
          const CentralAdmin = centralConn.models.Admin || centralConn.model('Admin', Admin.schema);
          account = await CentralAdmin.findById(decoded.id).select('-password');
          if (!account) {
            const CentralSales = centralConn.models.Sales || centralConn.model('Sales', Admin.schema, 'sales');
            account = await CentralSales.findById(decoded.id).select('-password');
          }
        } catch (e) { /* ignore central lookup error */ }
      }

      // 2. If not in Global, and it's a tenant session, try finding in Tenant DB
      if (!account && locationId) {
        const tenantConn = await connectDBByLocation(locationId, dbName);
        const TenantAdmin = tenantConn.models.Admin || tenantConn.model('Admin', Admin.schema);
        account = await TenantAdmin.findById(decoded.id).select('-password');
        if (!account) {
          const TenantSales = tenantConn.models.Sales || tenantConn.model('Sales', Admin.schema, 'sales');
          account = await TenantSales.findById(decoded.id).select('-password');
        }
      }

      if (account) {
        req.globalAdmin = ['super_admin', 'superadmin'].includes(account.role) && !account.locationId;
        if (!req.globalAdmin && (!account.locationId || String(account.locationId) !== String(locationId))) {
          return res.status(403).json({ message: 'Select your assigned branch' });
        }
      }
      // 3. If account found, and we have a locationId, set up tenant models
      if (account && locationId) {
        const tenantConn = await connectDBByLocation(locationId, dbName);
        const TenantAdmin = tenantConn.models.Admin || tenantConn.model('Admin', Admin.schema);
        const TenantSales = tenantConn.models.Sales || tenantConn.model('Sales', Admin.schema, 'sales');
        const CorrectAdminModel = account.role === 'sales' ? TenantSales : TenantAdmin;

        const tenantModels = {
          Admin: CorrectAdminModel,
          Category: tenantConn.models.Category || tenantConn.model('Category', Category.schema),
          SubCategory: tenantConn.models.SubCategory || tenantConn.model('SubCategory', SubCategory.schema),
          Product: tenantConn.models.Product || tenantConn.model('Product', Product.schema),
          Order: tenantConn.models.Order || tenantConn.model('Order', Order.schema),
          User: tenantConn.models.User || tenantConn.model('User', User.schema),
          Driver: tenantConn.models.Driver || tenantConn.model('Driver', Driver.schema),
          Seller: tenantConn.models.Seller || tenantConn.model('Seller', Seller.schema),
          Location: tenantConn.models.Location || tenantConn.model('Location', Location.schema),
          DeliverySlot: tenantConn.models.DeliverySlot || tenantConn.model('DeliverySlot', DeliverySlot.schema),
          Notification: tenantConn.models.Notification || tenantConn.model('Notification', Notification.schema),
          PopupAd: tenantConn.models.PopupAd || tenantConn.model('PopupAd', PopupAd.schema),
          Banner: tenantConn.models.Banner || tenantConn.model('Banner', Banner.schema),
          Review: tenantConn.models.Review || tenantConn.model('Review', require('../models/Review').schema),
          Deposit: tenantConn.models.Deposit || tenantConn.model('Deposit', require('../models/Deposit').schema),
          SellerPayment: tenantConn.models.SellerPayment || tenantConn.model('SellerPayment', require('../models/SellerPayment').schema),
          CashCollector: tenantConn.models.CashCollector || tenantConn.model('CashCollector', require('../models/CashCollector').schema),
          Feed: tenantConn.models.Feed || tenantConn.model('Feed', require('../models/Feed').schema),
          Attendance: tenantConn.models.Attendance || tenantConn.model('Attendance', require('../models/Attendance').schema),
          Commission: tenantConn.models.Commission || tenantConn.model('Commission', require('../models/Commission').schema),
          SellerInvoice: tenantConn.models.SellerInvoice || tenantConn.model('SellerInvoice', require('../models/SellerInvoice').schema),
          InvoiceImage: tenantConn.models.InvoiceImage || tenantConn.model('InvoiceImage', require('../models/InvoiceImage').schema)
        };

        req.tenantModels = tenantModels;
        req.models = tenantModels; // Inject into req.models for route compatibility
        req.isTenant = true;
      } else if (account) {
        req.isTenant = false;
        if (req.isGlobalAccess) {
          req.locationId = null;
          req.dbName = null;
        }
      }

      if (account) {
        if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
          return res.status(401).json({ message: 'Session expired, logged in from another device' });
        }
        req.admin = account;
        req.user = account;
        req.dbName = req.isGlobalAccess ? null : (req.dbName || decoded.dbName);
        req.locationId = req.isGlobalAccess ? null : (req.locationId || decoded.locationId);
        return next();
      }

      // Check User (including cross-tenant lookup when customer switches location)
      const foundCustomer = await findCustomerAccount(decoded, req);
      if (foundCustomer) {
        account = foundCustomer.account;
        if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
          return res.status(401).json({ message: 'Session expired, logged in from another device', code: 'SESSION_INVALIDATED' });
        }
        req.user = account;
        req.userDb = foundCustomer.sourceConn;
        return next();
      }

      // Check Seller
      const SellerModel = req.models?.Seller || Seller;
      account = SellerModel ? await SellerModel.findById(decoded.id).select('-password') : null;
      if (account) {
        if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
          return res.status(401).json({ message: 'Session expired, logged in from another device' });
        }
        req.user = account;
        req.user.role = 'seller';
        return next();
      }

      // Check Driver
      const DriverModel = req.models?.Driver || Driver;
      account = DriverModel ? await DriverModel.findById(decoded.id).select('-password') : null;
      if (account) {
        if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
          return res.status(401).json({ message: 'Session expired, logged in from another device' });
        }
        req.user = account;
        req.user.role = 'driver';
        return next();
      }

      // Check CashCollector
      const CashCollectorModel = req.models?.CashCollector || CashCollector;
      account = CashCollectorModel ? await CashCollectorModel.findById(decoded.id).select('-password') : null;
      if (account) {
        if (account.tokenVersion !== undefined && decoded.tokenVersion !== account.tokenVersion) {
          return res.status(401).json({ message: 'Session expired, logged in from another device' });
        }
        req.user = account;
        req.user.role = 'cash_collector';
        return next();
      }

      return res.status(401).json({ message: 'Not authorized, account not found' });
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        return res.status(401).json({ message: 'Session expired. Please log in again.', code: 'TOKEN_EXPIRED' });
      }
      if (error.name === 'JsonWebTokenError') {
        return res.status(401).json({ message: 'Invalid session token. Please log in again.', code: 'TOKEN_INVALID' });
      }
      console.error('[Protect Middleware Error]:', error.message || error);
      return res.status(401).json({ message: 'Not authorized, token failed' });
    }
  }

  if (!token) {
    return res.status(401).json({ message: 'Not authorized, no token' });
  }
};

const superAdmin = (req, res, next) => {
  if (req.admin && req.admin.role === 'super_admin') {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as super admin' });
  }
};

const hasPermission = (permission) => {
  return (req, res, next) => {
    if (req.admin) {
      if (req.admin.role === 'super_admin') return next();
      if (req.admin.permissions && req.admin.permissions.includes(permission)) {
        return next();
      }
    }
    res.status(403).json({ message: `Access denied: missing permission ${permission}` });
  };
};

module.exports = { protect, superAdmin, hasPermission };
