const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Admin = require('../models/Admin');
const User = require('../models/User');
const Driver = require('../models/Driver');
const CashCollector = require('../models/CashCollector');
const Location = require('../models/Location');
const Pincode = require('../models/Pincode');
const { protect, superAdmin } = require('../middleware/auth');
const { connectDBByLocation, getCentralConn } = require('../utils/db_manager');
const { seedLocationDB } = require('../utils/db_seeder');
const { getModel } = require('../utils/model_loader');
const { parseAddress, parsePhone, getDeliveryAddress } = require('../utils/b2bDeliveryAddress');

const formatSavedAddresses = (user) => {
  if (user.role !== 'b2b') return user.savedAddresses || [];
  const { address } = getDeliveryAddress(user);
  return address ? [address] : [];
};

// Helper to format user response
const formatUser = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  phone: user.phone,
  profilePicture: user.profilePicture,
  isVerified: user.isVerified,
  isWaitingApproval: user.isWaitingApproval,
  gstPdf: user.gstPdf,
  storePic: user.storePic,
  gstNumber: user.gstNumber,
  panNumber: user.panNumber,
  aadhaarNumber: user.aadhaarNumber,
  savedAddresses: formatSavedAddresses(user),
  businessName: user.businessName,
  businessAddress: user.businessAddress,
  pincode: user.pincode,
  locationId: user.locationId || null,
  locationName: user.locationName || null,
  dbName: user.dbName || null,
  bankDetails: user.bankDetails
});

const resolveUserAuthLocation = async (req, existingUser = null) => {
  const { resolveLocationContext } = require('../utils/aggregator');
  const rawLoc = req.body?.locationId || req.body?.dbName || req.body?.location
    || req.query?.locationId || req.query?.dbName || req.query?.location
    || (!req.isGlobalAccess ? (req.headers['x-tenant-id'] || req.headers['x-location'] || req.headers['x-location-id'] || req.headers['x-db-name'] || req.locationId || req.dbName) : null)
    || existingUser?.locationId || existingUser?.dbName || null;
  if (!rawLoc || ['global', 'all', 'null', 'undefined'].includes(String(rawLoc).toLowerCase())) {
    return null;
  }
  return resolveLocationContext(rawLoc).catch(() => null);
};

const signUserToken = (user, locCtx = null, sourceDbName = null) => {
  const finalLocId = user.locationId ? String(user.locationId) : null;
  const finalDbName = user.dbName || sourceDbName || null;
  const homeDbName = sourceDbName || user.constructor?.db?.name || finalDbName || null;
  const homeLocationId = (user.locationId ? String(user.locationId) : null) || finalLocId || null;
  return jwt.sign(
    {
      id: user._id,
      role: user.role,
      tokenVersion: user.tokenVersion,
      ...(homeLocationId ? { homeLocationId } : {}),
      ...(homeDbName ? { homeDbName } : {}),
      ...(finalLocId ? { locationId: finalLocId } : {}),
      ...(finalDbName ? { dbName: finalDbName } : {})
    },
    process.env.JWT_SECRET,
    { expiresIn: '30d' }
  );
};

const getCustomerUserModel = (req) => {
  if (req.userDb) {
    return req.userDb.models?.User || req.userDb.model('User', User.schema);
  }
  return req.models?.User || User;
};

const findUserAcrossTenantsByEmail = async (emailQuery, role, primaryUserModel) => {
  const checkedDbs = new Set();
  if (primaryUserModel?.db?.name) checkedDbs.add(primaryUserModel.db.name);

  if (mongoose.connection?.readyState === 1 && !checkedDbs.has(mongoose.connection.name)) {
    checkedDbs.add(mongoose.connection.name);
    const DefUser = mongoose.models.User || mongoose.model('User', User.schema);
    const found = await DefUser.findOne({ email: emailQuery, role });
    if (found) return { user: found, sourceDbName: mongoose.connection.name };
  }

  try {
    const { resolveLocationDbName } = require('../utils/aggregator');
    const centralConn = await getCentralConn();
    const CentralLocation = centralConn.models.Location || centralConn.model('Location', Location.schema);
    const activeLocs = await CentralLocation.find({ isActive: { $ne: false } }).lean();
    for (const loc of activeLocs) {
      const dbName = resolveLocationDbName(loc);
      if (!dbName || checkedDbs.has(dbName)) continue;
      checkedDbs.add(dbName);
      try {
        const tenantConn = await connectDBByLocation(loc._id.toString(), dbName);
        const TenantUser = tenantConn.models.User || tenantConn.model('User', User.schema);
        const found = await TenantUser.findOne({ email: emailQuery, role });
        if (found) return { user: found, sourceDbName: tenantConn.name };
      } catch (e) {}
    }
  } catch (e) {}

  return null;
};

const getSalesAssociateForUser = async (req, user) => {
  if (!user || user.role !== 'b2b') return null;
  try {
    const PincodeModel = req.models?.Pincode || Pincode;
    const activeDb = req.db || mongoose.connection;
    const SalesModel = activeDb.models.Sales || activeDb.model('Sales', Admin.schema, 'sales');

    let salesAssociate = null;
    if (user.pincode) {
      const pincodeDoc = await PincodeModel.findOne({ code: user.pincode.trim() });
      if (pincodeDoc && pincodeDoc.locationId) {
        salesAssociate = await SalesModel.findOne({
          role: 'sales',
          locationId: pincodeDoc.locationId
        }).select('name email phone');
      }
    }

    if (!salesAssociate) {
      salesAssociate = await SalesModel.findOne({ role: 'sales' }).select('name email phone');
    }

    return salesAssociate;
  } catch (error) {
    console.error('Error fetching sales associate:', error);
    return null;
  }
};

// @route   GET /api/auth/login-logs
// @desc    View temporary login debug logs
router.get('/login-logs', (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const logPath = path.join(__dirname, '../login-debug.txt');

    if (req.query.clear === 'true') {
      if (fs.existsSync(logPath)) {
        fs.unlinkSync(logPath);
      }
      return res.send('Logs cleared.');
    }

    if (!fs.existsSync(logPath)) {
      return res.send('No logs available yet.');
    }
    const logs = fs.readFileSync(logPath, 'utf8');
    res.setHeader('Content-Type', 'text/plain');
    res.send(logs);
  } catch (error) {
    res.status(500).send(error.message);
  }
});

// @route   POST /api/auth/login
// @desc    Admin/Employee Login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  const fs = require('fs');
  const path = require('path');
  const logPath = path.join(__dirname, '../login-debug.txt');
  const logToFile = (msg) => {
    const timestampedMsg = `[${new Date().toISOString()}] ${msg}`;
    console.log(timestampedMsg);
    try {
      fs.appendFileSync(logPath, timestampedMsg + '\n');
    } catch (err) {
      console.error('Failed to write login log to file:', err);
    }
  };

  try {
    const emailToSearch = (email || '').trim().toLowerCase();
    logToFile(`Login attempt for: "${emailToSearch}"`);

    const resolveLocationById = async (locId) => {
      if (!locId || !mongoose.Types.ObjectId.isValid(locId)) return null;
      let loc = null;
      try {
        const centralConn = await getCentralConn();
        const CentralLocation = centralConn.models.Location || centralConn.model('Location', Location.schema);
        loc = await CentralLocation.findById(locId);
      } catch (e) { /* fallback to default DB */ }
      if (!loc) {
        loc = await Location.findById(locId).catch(() => null);
      }
      return loc;
    };

    const getLocationDbName = (loc) => {
      if (!loc) return null;
      if (loc.dbName && String(loc.dbName).trim()) return String(loc.dbName).trim().toLowerCase();
      if (loc.name && String(loc.name).trim().toLowerCase().startsWith('zudo-')) {
        const nameLower = String(loc.name).trim().toLowerCase();
        return nameLower === 'zudo-bangalore' ? 'zudo-bengaluru' : nameLower;
      }
      const citySlug = String(loc.city || '').trim().toLowerCase().replace(/\s+/g, '-');
      const derived = citySlug ? `zudo-${citySlug}` : null;
      return derived === 'zudo-bangalore' ? 'zudo-bengaluru' : derived;
    };

    const { locationId } = req.body;
    logToFile(`Request body locationId: ${locationId}`);

    let selectedLocation = null;
    if (locationId && locationId !== 'global' && locationId !== 'null' && locationId !== 'undefined') {
      if (!mongoose.Types.ObjectId.isValid(locationId)) {
        return res.status(400).json({ message: 'Invalid branch/location selected.' });
      }
      selectedLocation = await resolveLocationById(locationId);
      if (!selectedLocation) {
        return res.status(404).json({ message: 'Selected branch/location not found.' });
      }
      if (selectedLocation.isActive === false) {
        return res.status(403).json({ message: 'Selected branch/location is currently inactive.' });
      }
    }

    // 1. Check Global DB Admin & Sales, then Central DB (zudo-central) Admin & Sales
    let admin = await Admin.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
    logToFile(`Checked Global Admin collection. Found: ${!!admin}`);
    if (!admin) {
      const GlobalSalesModel = mongoose.models.Sales || mongoose.model('Sales', Admin.schema, 'sales');
      admin = await GlobalSalesModel.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
      logToFile(`Checked Global Sales collection. Found: ${!!admin}`);
    }
    if (!admin) {
      try {
        const centralConn = await getCentralConn();
        const CentralAdmin = centralConn.models.Admin || centralConn.model('Admin', Admin.schema);
        admin = await CentralAdmin.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
        logToFile(`Checked Central Admin collection. Found: ${!!admin}`);
        if (!admin) {
          const CentralSales = centralConn.models.Sales || centralConn.model('Sales', Admin.schema, 'sales');
          admin = await CentralSales.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
          logToFile(`Checked Central Sales collection. Found: ${!!admin}`);
        }
      } catch (e) { /* ignore central admin lookup error */ }
    }

    // If not in Global DB, check active req.models (if request had tenant context)
    if (!admin && req.isTenant && req.models?.Admin) {
      admin = await req.models.Admin.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
      logToFile(`Checked active tenant Admin collection. Found: ${!!admin}`);
      if (!admin && req.db) {
        const SalesModel = req.db.models.Sales || req.db.model('Sales', Admin.schema, 'sales');
        admin = await SalesModel.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
        logToFile(`Checked active tenant Sales collection. Found: ${!!admin}`);
      }
    }

    let tenantDbName = null;
    let isTenantAdmin = false;

    if (admin) {
      logToFile(`Admin found. Role: ${admin.role}, assigned locationId: ${admin.locationId}`);
      if (selectedLocation) {
        tenantDbName = getLocationDbName(selectedLocation);
        isTenantAdmin = true;
        logToFile(`Resolved location from context locationId: ${tenantDbName}`);
      } else if (admin.locationId) {
        const assignedLoc = await resolveLocationById(admin.locationId);
        if (assignedLoc) {
          if (assignedLoc.isActive === false) {
            return res.status(403).json({ message: 'Your assigned branch/location is currently inactive.' });
          }
          tenantDbName = getLocationDbName(assignedLoc);
          isTenantAdmin = true;
          logToFile(`Resolved location from global admin's assigned locationId: ${tenantDbName}`);
        }
      } else if (req.isTenant) {
        isTenantAdmin = true;
        tenantDbName = req.dbName;
        logToFile(`Admin operates in tenant context: ${tenantDbName}`);
      }
    } else if (selectedLocation) {
      // 2. Check if the user exists in the selected location's tenant database
      tenantDbName = getLocationDbName(selectedLocation);
      const tenantConn = await connectDBByLocation(selectedLocation._id.toString(), tenantDbName);
      const TenantAdmin = tenantConn.models.Admin || tenantConn.model('Admin', Admin.schema);
      admin = await TenantAdmin.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
      logToFile(`Checked tenant Admin collection (${tenantDbName}). Found: ${!!admin}`);
      if (!admin) {
        const TenantSales = tenantConn.models.Sales || tenantConn.model('Sales', Admin.schema, 'sales');
        admin = await TenantSales.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
        logToFile(`Checked tenant Sales collection (${tenantDbName}). Found: ${!!admin}`);
      }
      if (admin) isTenantAdmin = true;
    } else {
      // 3. Scan all active central/default tenant databases if admin not found globally and no locationId provided
      logToFile(`Scanning all tenant DBs for user...`);
      let locations = [];
      try {
        const centralConn = await getCentralConn();
        const CentralLocation = centralConn.models.Location || centralConn.model('Location', Location.schema);
        locations = await CentralLocation.find({ isActive: true }).lean();
      } catch (e) {
        const LocationModel = req.models?.Location || Location;
        locations = await LocationModel.find({ isActive: true }).lean();
      }
      for (const loc of locations) {
        const tempDbName = getLocationDbName(loc);
        if (!tempDbName) continue;
        const tenantConn = await connectDBByLocation(loc._id.toString(), tempDbName);
        const TenantAdmin = tenantConn.models.Admin || tenantConn.model('Admin', Admin.schema);
        admin = await TenantAdmin.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
        if (!admin) {
          const TenantSales = tenantConn.models.Sales || tenantConn.model('Sales', Admin.schema, 'sales');
          admin = await TenantSales.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });
        }
        if (admin) {
          tenantDbName = tempDbName;
          isTenantAdmin = true;
          logToFile(`Found user in tenant DB during scan: ${tenantDbName}`);
          break;
        }
      }
    }

    if (!admin) {
      logToFile(`Authentication failed: User "${emailToSearch}" not found in any collection.`);
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    if (admin) {
      const isMatch = await admin.comparePassword(password);
      logToFile(`User found: ${admin.email} (Role: ${admin.role}). Password comparison result: ${isMatch}`);
      if (isMatch) {
        // Increment tokenVersion atomically so legacy role docs never fail full-doc validation
        const nextTokenVersion = (admin.tokenVersion || 0) + 1;
        await admin.constructor.updateOne({ _id: admin._id }, { $set: { tokenVersion: nextTokenVersion } });
        admin.tokenVersion = nextTokenVersion;

        // For Super Admins switching context, we use the selected locationId
        const isSuperRole = ['super_admin', 'superadmin'].includes(String(admin.role || '').toLowerCase());
        const effectiveLocationId = (isSuperRole && !admin.locationId && locationId)
          ? locationId
          : admin.locationId;

        const resolvedDbName = isTenantAdmin ? (admin.dbName || tenantDbName) : null;
        const token = jwt.sign(
          {
            id: admin._id,
            locationId: effectiveLocationId,
            dbName: resolvedDbName,
            tokenVersion: admin.tokenVersion
          },
          process.env.JWT_SECRET,
          { expiresIn: '30d' }
        );

        return res.json({
          _id: admin._id,
          name: admin.name,
          email: admin.email,
          role: admin.role,
          locationId: effectiveLocationId,
          dbName: resolvedDbName,
          targetSegment: admin.targetSegment || 'Both',
          permissions: admin.permissions,
          token,
          isTenantAdmin
        });
      }
    }

    res.status(401).json({ message: 'Invalid email or password' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/auth/register
router.post('/register', async (req, res) => {
  try {
    const { name, email, password, role, phone, businessName, gstNumber, panNumber, aadhaarNumber, gstPdf, storePic, pincode } = req.body;
    const locCtx = await resolveUserAuthLocation(req);
    const UserModel = (!req.isTenant && locCtx?.conn)
      ? (locCtx.conn.models.User || locCtx.conn.model('User', User.schema))
      : req.models.User;
    const deliveryAddress = role === 'b2b' ? parseAddress(req.body.deliveryAddress) : null;
    const deliveryPhone = role === 'b2b' ? parsePhone(phone) : null;
    if (deliveryAddress) {
      const scope = await require('../middleware/deliveryScope').addressScope(deliveryAddress);
      if (!scope || scope.locationId !== locCtx?.locationId || (req.branch && req.locationId !== scope.locationId)) {
        return res.status(400).json({ message: 'Select the active branch serving your delivery address' });
      }
    }
    if (role === 'b2b' && (!deliveryAddress || !deliveryPhone)) {
      return res.status(400).json({ message: 'B2B signup requires a delivery address with a six-digit pincode and a valid contact phone' });
    }

    const userExists = await UserModel.findOne({ email, role: role || 'b2c' });
    if (userExists) return res.status(400).json({ message: 'Account already exists' });

    const user = await UserModel.create({
      name, email, password, role: role || 'b2c', phone,
      businessName: businessName || '', gstNumber: gstNumber || '',
      panNumber: panNumber || '', aadhaarNumber: aadhaarNumber || '',
      gstPdf: gstPdf || '', storePic: storePic || '',
      pincode: deliveryAddress?.pincode || pincode || '',
      ...(locCtx ? {
        locationId: locCtx.locationId,
        locationName: locCtx.location?.city || null,
        dbName: locCtx.dbName
      } : {}),
      ...(deliveryAddress ? {
        businessAddress: deliveryAddress.address,
        city: deliveryAddress.city,
        state: deliveryAddress.state,
        b2bDeliveryAddress: deliveryAddress,
        b2bDeliveryPhone: deliveryPhone
      } : {}),
      isWaitingApproval: role === 'b2b'
    });

    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    const token = signUserToken(user, locCtx, UserModel.db?.name || locCtx?.dbName || null);
    const salesAssociate = await getSalesAssociateForUser(req, user);
    res.status(201).json({
      token,
      user: {
        ...formatUser(user),
        salesAssociate
      }
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   POST /api/auth/user-login
router.post('/user-login', async (req, res) => {
  const { email, password, role } = req.body;
  try {
    const targetRole = role || 'b2c';
    const locCtx = await resolveUserAuthLocation(req);
    const UserModel = (!req.isTenant && locCtx?.conn)
      ? (locCtx.conn.models.User || locCtx.conn.model('User', User.schema))
      : req.models.User;
    const emailToSearch = email.trim().toLowerCase();

    console.log(`[User Login] Role: ${targetRole}, Email: ${emailToSearch}`);
    const emailRegex = new RegExp(`^${emailToSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    let user = await UserModel.findOne({
      email: emailRegex,
      role: targetRole
    });
    let userSourceDbName = UserModel.db?.name || null;

    if (!user) {
      const crossFound = await findUserAcrossTenantsByEmail(emailRegex, targetRole, UserModel);
      if (crossFound) {
        user = crossFound.user;
        userSourceDbName = crossFound.sourceDbName;
      }
    }

    if (user && (await user.comparePassword(password))) {
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      await user.save();
      const token = signUserToken(user, locCtx, userSourceDbName);
      const salesAssociate = await getSalesAssociateForUser(req, user);
      res.json({
        token,
        user: {
          ...formatUser(user),
          salesAssociate
        }
      });
    } else {
      res.status(401).json({ message: 'Invalid email or password' });
    }
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   GET /api/auth/profile
router.get('/profile', protect, async (req, res) => {
  try {
    let account = null;
    if (req.user.role === 'driver') {
      account = await req.models.Driver.findById(req.user._id).select('-password');
      if (account) return res.json(account);
    } else if (req.user.role === 'cash_collector') {
      account = await req.models.CashCollector.findById(req.user._id).select('-password');
      if (!account && req.models.Admin) {
        account = await req.models.Admin.findById(req.user._id).select('-password');
      }
      if (account) return res.json(account);
    } else if (req.user.role === 'seller') {
      account = await req.models.Seller.findById(req.user._id).select('-password');
      if (account) return res.json(account);
    } else {
      const UserModel = getCustomerUserModel(req);
      account = await UserModel.findById(req.user._id).select('-password');
      if (account) {
        const formatted = formatUser(account);
        const salesAssociate = await getSalesAssociateForUser(req, account);
        return res.json({
          ...formatted,
          salesAssociate
        });
      }
    }

    res.status(404).json({ message: 'User not found' });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   GET /api/auth/users
// @desc    Get all users (for Admin Directory)
// @access  Private/Admin
router.get('/users', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const filter = {};
    if (req.portal === 'B2B') filter.role = 'b2b';
    if (req.portal === 'B2C') filter.role = 'b2c';

    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const users = await aggregateGET('User', req, filter, [], '-password');
      res.json(users);
    } else {
      const UserModel = getModel('User', req);
      const users = await UserModel.find(filter).select('-password');
      res.json(users);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Helper to resolve phone number for B2B users with fallback lookups
const resolveUserPhone = async (user, req) => {
  if (user.phone && String(user.phone).trim() !== '') return String(user.phone).trim();

  // 1. Check saved addresses
  if (user.savedAddresses && user.savedAddresses.length > 0) {
    const addr = user.savedAddresses.find(a => a && a.phone && String(a.phone).trim() !== '');
    if (addr) return String(addr.phone).trim();
  }

  const UserModel = getModel('User', req);

  // 2. Check other user accounts with same email
  if (user.email && UserModel) {
    try {
      const sameEmailUser = await UserModel.findOne({
        email: user.email,
        phone: { $exists: true, $nin: [null, ''] }
      });
      if (sameEmailUser?.phone) return String(sameEmailUser.phone).trim();
    } catch (e) { }
  }

  // 3. Check seller profiles
  try {
    const SellerModel = getModel('Seller', req);
    if (SellerModel) {
      const seller = await SellerModel.findOne({
        $or: [
          ...(user.email ? [{ email: user.email }] : []),
          ...(user.name ? [{ name: user.name }] : [])
        ],
        phone: { $exists: true, $nin: [null, ''] }
      });
      if (seller?.phone) return String(seller.phone).trim();
    }
  } catch (e) { }

  // 4. Check sales profiles
  try {
    const activeDb = req.db || mongoose.connection;
    const SalesModel = activeDb.models?.Sales || activeDb.model('Sales', Admin.schema, 'sales');
    if (SalesModel) {
      const sales = await SalesModel.findOne({
        $or: [
          ...(user.email ? [{ email: user.email }] : []),
          ...(user.name ? [{ name: user.name }] : [])
        ],
        phone: { $exists: true, $nin: [null, ''] }
      });
      if (sales?.phone) return String(sales.phone).trim();
    }
  } catch (e) { }

  // 5. Check order history
  try {
    const OrderModel = getModel('Order', req);
    if (OrderModel) {
      const order = await OrderModel.findOne({
        $or: [
          ...(user.email ? [{ 'customerDetails.email': user.email }, { 'customer.email': user.email }] : []),
          { user: user._id }
        ]
      }).sort('-createdAt');
      const orderPhone = order?.customerDetails?.phone || order?.shippingAddress?.phone || order?.customer?.phone;
      if (orderPhone) return String(orderPhone).trim();
    }
  } catch (e) { }

  return null;
};

const resolveModelForAction = async (modelName, id, req) => {
  const DirectModel = getModel(modelName, req);
  if (req.locationId) {
    const doc = DirectModel ? await DirectModel.findById(id) : null;
    return { Model: DirectModel, doc, conn: req.db || mongoose.connection };
  }
  const { findDocAcrossTenants } = require('../utils/aggregator');
  const found = await findDocAcrossTenants(modelName, id, req);
  if (found) return { Model: found.Model, doc: found.doc, conn: found.conn };
  return { Model: DirectModel, doc: null, conn: req.db || mongoose.connection };
};

// @route   GET /api/auth/b2b-pending
// @desc    Get pending B2B users
router.get('/b2b-pending', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    let users;
    let tenantUserModel = getModel('User', req);
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      users = await aggregateGET('User', req, { role: 'b2b', isVerified: false }, [], '-password', { createdAt: -1 });
    } else {
      users = await tenantUserModel.find({ role: 'b2b', isVerified: false }).sort('-createdAt');
    }

    const enrichedUsers = await Promise.all((users || []).map(async (u) => {
      const uObj = u.toObject ? u.toObject() : { ...u };
      if (!uObj.phone || String(uObj.phone).trim() === '') {
        const foundPhone = await resolveUserPhone(uObj, req);
        if (foundPhone) {
          uObj.phone = foundPhone;
          if (req.locationId && tenantUserModel) {
            tenantUserModel.updateOne({ _id: u._id }, { $set: { phone: foundPhone } }).catch(() => { });
          }
        }
      }
      return uObj;
    }));
    res.json(enrichedUsers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/auth/b2b-verified
// @desc    Get verified B2B users
router.get('/b2b-verified', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    let users;
    let tenantUserModel = getModel('User', req);
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      users = await aggregateGET('User', req, { role: 'b2b', isVerified: true }, [], '-password', { createdAt: -1 });
    } else {
      users = await tenantUserModel.find({ role: 'b2b', isVerified: true }).sort('-createdAt');
    }

    const enrichedUsers = await Promise.all((users || []).map(async (u) => {
      const uObj = u.toObject ? u.toObject() : { ...u };
      if (!uObj.phone || String(uObj.phone).trim() === '') {
        const foundPhone = await resolveUserPhone(uObj, req);
        if (foundPhone) {
          uObj.phone = foundPhone;
          if (req.locationId && tenantUserModel) {
            tenantUserModel.updateOne({ _id: u._id }, { $set: { phone: foundPhone } }).catch(() => { });
          }
        }
      }
      return uObj;
    }));
    res.json(enrichedUsers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/auth/b2b-verify-submit
// @desc    Submit B2B verification documents and details
router.post('/b2b-verify-submit', protect, async (req, res) => {
  try {
    const UserModel = getModel('User', req);
    const userId = req.user._id;
    const { gstPdf, storePic, gstNumber, panNumber, aadhaarNumber, pincode, businessName, phone } = req.body;

    const updateFields = {
      isWaitingApproval: true
    };
    if (gstPdf) updateFields.gstPdf = gstPdf;
    if (storePic) updateFields.storePic = storePic;
    if (gstNumber) updateFields.gstNumber = gstNumber;
    if (panNumber) updateFields.panNumber = panNumber;
    if (aadhaarNumber) updateFields.aadhaarNumber = aadhaarNumber;
    if (pincode && req.user.role !== 'b2b') updateFields.pincode = pincode;
    if (businessName) updateFields.businessName = businessName;
    if (phone) updateFields.phone = phone;

    const user = await UserModel.findByIdAndUpdate(userId, updateFields, { returnDocument: 'after' });
    if (!user) return res.status(404).json({ message: 'User not found' });

    res.json(formatUser(user));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/verify-b2b/:id
// @desc    Verify a B2B user
router.put('/verify-b2b/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { Model: UserModel, doc: existing, conn } = await resolveModelForAction('User', req.params.id, req);
    if (!existing || !UserModel) return res.status(404).json({ message: 'User not found' });

    const user = await UserModel.findByIdAndUpdate(req.params.id, {
      isVerified: true,
      isWaitingApproval: false,
      isBlocked: false
    }, { returnDocument: 'after' });
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Send notification to the user
    try {
      const NotificationModel = conn?.models?.Notification || conn?.model('Notification', require('../models/Notification').schema) || getModel('Notification', req);
      if (NotificationModel) {
        await NotificationModel.create({
          userId: user._id,
          title: 'Account Verified 🎉',
          message: 'Your B2B account has been verified by the admin. You can now access all B2B features!',
          type: 'success'
        });
      }
    } catch (notifErr) {
      console.error('Failed to send verification notification', notifErr);
    }

    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/reject-b2b/:id
// @desc    Reject a B2B user
router.put('/reject-b2b/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { Model: UserModel, doc: existing, conn } = await resolveModelForAction('User', req.params.id, req);
    if (!existing || !UserModel) return res.status(404).json({ message: 'User not found' });

    const user = await UserModel.findByIdAndUpdate(req.params.id, {
      isWaitingApproval: false,
      isVerified: false,
      isBlocked: false
    }, { returnDocument: 'after' });
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Send notification to the user
    try {
      const NotificationModel = conn?.models?.Notification || conn?.model('Notification', require('../models/Notification').schema) || getModel('Notification', req);
      if (NotificationModel) {
        await NotificationModel.create({
          userId: user._id,
          title: 'Account Rejected ❌',
          message: 'Your B2B account application has been rejected. Please contact support for more details.',
          type: 'system'
        });
      }
    } catch (notifErr) {
      console.error('Failed to send rejection notification', notifErr);
    }

    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/block-b2b/:id
// @desc    Block a B2B user
router.put('/block-b2b/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { Model: UserModel, doc: existing, conn } = await resolveModelForAction('User', req.params.id, req);
    if (!existing || !UserModel) return res.status(404).json({ message: 'User not found' });

    const user = await UserModel.findByIdAndUpdate(req.params.id, {
      isVerified: false,
      isWaitingApproval: false,
      isBlocked: true
    }, { returnDocument: 'after' });
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Send notification to the user
    try {
      const NotificationModel = conn?.models?.Notification || conn?.model('Notification', require('../models/Notification').schema) || getModel('Notification', req);
      if (NotificationModel) {
        await NotificationModel.create({
          userId: user._id,
          title: 'Account Blocked 🚫',
          message: 'Your B2B account has been blocked due to policy violations. Please contact support.',
          type: 'system'
        });
      }
    } catch (notifErr) {
      console.error('Failed to send blocking notification', notifErr);
    }

    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/auth/users/:id
// @desc    Delete a user
router.delete('/users/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { Model: UserModel, doc: existing } = await resolveModelForAction('User', req.params.id, req);
    if (!existing || !UserModel) return res.status(404).json({ message: 'User not found' });
    await UserModel.findByIdAndDelete(req.params.id);
    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Admin Management
router.post('/create-admin', protect, superAdmin, async (req, res) => {
  const { name, email, password, role, locationId, permissions, targetSegment, phone, pincodes } = req.body;
  try {
    let finalTargetSegment = targetSegment || 'Both';
    let finalPermissions = permissions || [];

    if (role === 'super_admin') {
      finalTargetSegment = 'Both';
      finalPermissions = [
        'view_dashboard', 'manage_products', 'manage_categories', 'manage_subcategories',
        'manage_orders', 'manage_drivers', 'manage_sellers', 'manage_users',
        'manage_cash', 'manage_b2b_verification', 'manage_deliveries', 'manage_reviews',
        'manage_bulk_upload', 'manage_admins', 'manage_locations', 'manage_profile', 'manage_invoices'
      ];
    } else if (role === 'b2b_admin') {
      finalTargetSegment = 'B2B';
    } else if (role === 'b2c_admin') {
      finalTargetSegment = 'B2C';
    }

    let newAdmin;
    if (locationId) {
      const location = await Location.findById(locationId);
      if (!location) return res.status(404).json({ message: 'Location not found' });

      const cityClean = location.city.toLowerCase().replace(/\s+/g, '-');
      const branchDbName = `zudo-${cityClean}`;
      const tenantConn = await connectDBByLocation(locationId, branchDbName);

      const TenantAdminModel = tenantConn.models.Admin || tenantConn.model('Admin', Admin.schema);

      // Check if admin already exists in this specific location
      const adminExists = await TenantAdminModel.findOne({ email });
      if (adminExists) return res.status(400).json({ message: 'Admin already exists in this location' });

      newAdmin = await TenantAdminModel.create({
        name, email, password, role, locationId,
        permissions: finalPermissions,
        phone: phone || '',
        pincodes: pincodes || [],
        targetSegment: finalTargetSegment
      });
    } else {
      // Check Global Admin (in main DB)
      const adminExists = await Admin.findOne({ email });
      if (adminExists) return res.status(400).json({ message: 'Global Admin already exists' });

      newAdmin = await Admin.create({
        name, email, password, role,
        locationId: null,
        phone: phone || '',
        pincodes: pincodes || [],
        permissions: finalPermissions,
        targetSegment: finalTargetSegment
      });
    }

    res.status(201).json({ _id: newAdmin._id, name: newAdmin.name, email: newAdmin.email });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.get('/admins', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    if (req.admin.role !== 'super_admin' && req.admin.role !== 'manager') {
      return res.status(403).json({ message: 'Access denied' });
    }
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const admins = await aggregateGET('Admin', req, {}, ['locationId'], '-password');
      res.json(admins);
    } else {
      const AdminModel = getModel('Admin', req);
      const admins = await AdminModel.find().populate('locationId', 'city pincode').select('-password');
      res.json(admins);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/admins/:id
// @desc    Update admin account
router.put('/admins/:id', protect, superAdmin, async (req, res) => {
  try {
    const { doc: admin } = await resolveModelForAction('Admin', req.params.id, req);
    if (!admin) return res.status(404).json({ message: 'Admin not found' });

    admin.name = req.body.name || admin.name;
    admin.email = req.body.email || admin.email;
    admin.phone = req.body.phone || admin.phone;
    admin.role = req.body.role || admin.role;
    admin.locationId = (req.body.locationId === '') ? null : (req.body.locationId || admin.locationId);
    admin.targetSegment = req.body.targetSegment || admin.targetSegment;
    admin.permissions = req.body.permissions || admin.permissions;

    if (req.body.pincodes !== undefined) {
      admin.pincodes = req.body.pincodes;
      admin.markModified('pincodes');
    }

    if (req.body.password) {
      admin.password = req.body.password;
    }

    await admin.save();
    res.json({ message: 'Admin updated successfully', admin: { _id: admin._id, name: admin.name, email: admin.email } });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   DELETE /api/auth/admins/:id
// @desc    Delete admin account
router.delete('/admins/:id', protect, superAdmin, async (req, res) => {
  try {
    const { doc: admin } = await resolveModelForAction('Admin', req.params.id, req);
    if (!admin) return res.status(404).json({ message: 'Admin not found' });

    if (admin._id.toString() === req.admin._id.toString()) {
      return res.status(400).json({ message: 'You cannot delete your own account' });
    }

    await admin.deleteOne();
    res.json({ message: 'Admin removed successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/change-password
// @desc    Change logged in admin's password
router.put('/change-password', protect, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  try {
    // For change password, we always use the model the user was found with
    const AdminModel = getModel('Admin', req);
    const admin = await AdminModel.findById(req.admin._id);

    if (!admin) return res.status(404).json({ message: 'Admin not found' });

    const isMatch = await admin.comparePassword(currentPassword);
    if (!isMatch) return res.status(400).json({ message: 'Invalid current password' });

    admin.password = newPassword;
    await admin.save();
    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   PUT /api/auth/profile
router.put('/profile', protect, async (req, res) => {
  try {
    if (req.user.role === 'driver') {
      const DriverModel = req.models.Driver;
      const driver = await DriverModel.findById(req.user._id);
      if (driver) {
        driver.name = req.body.name || driver.name;
        driver.phone = req.body.phone || driver.phone;
        if (req.body.password) driver.password = req.body.password;
        const updatedDriver = await driver.save();
        return res.json(updatedDriver);
      }
    } else if (req.admin) {
      const AdminModel = getModel('Admin', req);
      const admin = await AdminModel.findById(req.admin._id);
      if (admin) {
        admin.name = req.body.name || admin.name;
        admin.email = req.body.email || admin.email;
        admin.phone = req.body.phone || admin.phone;
        if (req.globalAdmin) admin.locationId = (req.body.locationId === '') ? null : (req.body.locationId || admin.locationId);

        if (req.body.pincodes !== undefined) {
          admin.pincodes = req.body.pincodes;
          admin.markModified('pincodes');
        }

        if (req.body.password) admin.password = req.body.password;
        const updatedAdmin = await admin.save();
        return res.json({
          _id: updatedAdmin._id,
          name: updatedAdmin.name,
          email: updatedAdmin.email,
          phone: updatedAdmin.phone,
          locationId: updatedAdmin.locationId,
          pincodes: updatedAdmin.pincodes,
          role: updatedAdmin.role,
          permissions: updatedAdmin.permissions
        });
      }
    } else {
      const UserModel = getCustomerUserModel(req);
      const user = await UserModel.findById(req.user._id);
      if (user) {
        if (user.role === 'b2b' && req.body.savedAddresses !== undefined) {
          return res.status(403).json({ message: 'Request admin approval to change your B2B delivery address' });
        }
        user.name = req.body.name || user.name;
        user.phone = req.body.phone || user.phone;
        user.profilePicture = req.body.profilePicture || user.profilePicture;
        if (req.body.savedAddresses) {
          user.savedAddresses = req.body.savedAddresses;
        }
        if (req.body.bankDetails) {
          user.bankDetails = req.body.bankDetails;
        }
        if (req.body.password) {
          user.password = req.body.password;
        }
        let updatedLocCtx = null;
        if (req.body.locationId || req.body.dbName || req.body.location) {
          updatedLocCtx = await resolveUserAuthLocation(req, user);
          if (updatedLocCtx) {
            user.locationId = updatedLocCtx.locationId;
            user.locationName = updatedLocCtx.location?.city || user.locationName || null;
            user.dbName = updatedLocCtx.dbName;
          }
        }

        const updatedUser = await user.save();
        const formatted = formatUser(updatedUser);
        const salesAssociate = await getSalesAssociateForUser(req, updatedUser);
        return res.json({
          ...formatted,
          ...(updatedLocCtx ? { token: signUserToken(updatedUser, updatedLocCtx, UserModel.db?.name || null) } : {}),
          salesAssociate
        });
      }
    }
    res.status(404).json({ message: 'User not found' });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   POST /api/auth/google-login
router.post('/google-login', async (req, res) => {
  const { name, email, profilePicture, role } = req.body;
  const targetRole = role || 'b2c';
  try {
    const locCtx = await resolveUserAuthLocation(req);
    const UserModel = (!req.isTenant && locCtx?.conn)
      ? (locCtx.conn.models.User || locCtx.conn.model('User', User.schema))
      : req.models.User;
    let user = await UserModel.findOne({ email, role: targetRole });
    let userSourceDbName = UserModel.db?.name || null;

    if (!user) {
      const crossFound = await findUserAcrossTenantsByEmail(
        new RegExp(`^${String(email || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
        targetRole,
        UserModel
      );
      if (crossFound) {
        user = crossFound.user;
        userSourceDbName = crossFound.sourceDbName;
      }
    }

    if (!user) {
      if (targetRole === 'b2b') {
        return res.json({ newUser: true, email, name });
      }

      user = await UserModel.create({
        name,
        email,
        profilePicture,
        role: targetRole,
        password: Math.random().toString(36).slice(-10),
        isWaitingApproval: false,
        ...(locCtx ? {
          locationId: locCtx.locationId,
          locationName: locCtx.location?.city || null,
          dbName: locCtx.dbName
        } : {})
      });
      userSourceDbName = UserModel.db?.name || locCtx?.dbName || null;
    }

    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    const token = signUserToken(user, locCtx, userSourceDbName);
    const salesAssociate = await getSalesAssociateForUser(req, user);
    res.json({
      token,
      user: {
        ...formatUser(user),
        salesAssociate
      }
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// @route   GET /api/auth/addresses
router.get('/addresses', protect, async (req, res) => {
  try {
    const UserModel = getCustomerUserModel(req);
    const user = await UserModel.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json(formatSavedAddresses(user));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/auth/addresses
router.post('/addresses', protect, async (req, res) => {
  try {
    const UserModel = getCustomerUserModel(req);
    const user = await UserModel.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.role === 'b2b') {
      return res.status(403).json({ message: 'Request admin approval to change your B2B delivery address' });
    }

    const newAddress = req.body;
    if (!user.savedAddresses) user.savedAddresses = [];

    if (newAddress.isDefault) {
      user.savedAddresses.forEach(addr => addr.isDefault = false);
    }

    user.savedAddresses.push(newAddress);
    await user.save();
    res.status(201).json(user.savedAddresses);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/auth/addresses/:id
router.delete('/addresses/:id', protect, async (req, res) => {
  try {
    const UserModel = getCustomerUserModel(req);
    const user = await UserModel.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.role === 'b2b') {
      return res.status(403).json({ message: 'Request admin approval to change your B2B delivery address' });
    }

    user.savedAddresses = user.savedAddresses.filter(
      addr => addr._id.toString() !== req.params.id
    );
    await user.save();
    res.json(user.savedAddresses);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/auth/driver-login
// @desc    Driver Login
router.post('/driver-login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const DriverModel = req.models.Driver;
    const emailToSearch = email.trim().toLowerCase();
    console.log(`[Driver Login] DB: ${req.headers['x-tenant-id']}, Email: ${emailToSearch}`);

    const driver = await DriverModel.findOne({ email: new RegExp(`^${emailToSearch}$`, 'i') });

    if (!driver) {
      console.log(`[Driver Login] Driver not found: ${emailToSearch}`);
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const isMatch = await driver.comparePassword(password);
    if (isMatch) {
      console.log(`[Driver Login] Success: ${emailToSearch}`);

      const nextVersion = (driver.tokenVersion || 0) + 1;
      await DriverModel.updateOne({ _id: driver._id }, { $set: { tokenVersion: nextVersion } });
      driver.tokenVersion = nextVersion;

      const token = jwt.sign({ id: driver._id, role: 'driver', tokenVersion: driver.tokenVersion }, process.env.JWT_SECRET, { expiresIn: '30d' });
      res.json({
        token,
        _id: driver._id,
        name: driver.name,
        email: driver.email,
        role: 'driver',
        phone: driver.phone,
        type: driver.type,
        wallet: driver.wallet
      });
    } else {
      res.status(401).json({ message: 'Invalid email or password' });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/auth/cash-collector-login
// @desc    Cash Collector Login (supports email or phone)
router.post('/cash-collector-login', async (req, res) => {
  const { email, phone, password } = req.body;

  try {
    const emailIdentifier = typeof email === 'string' ? email.trim() : '';
    const phoneIdentifier = typeof phone === 'string' ? phone.trim() : '';

    if ((!emailIdentifier && !phoneIdentifier) || !password) {
      return res.status(400).json({
        message: 'Email/phone and password are required'
      });
    }

    const CashCollectorModel = getModel('CashCollector', req);
    const identifierQueries = [];

    if (emailIdentifier) {
      const escapedEmail = emailIdentifier.replace(
        /[.*+?^${}()|[\]\\]/g,
        '\\$&'
      );

      identifierQueries.push({
        email: new RegExp(`^\\s*${escapedEmail}\\s*$`, 'i')
      });
    }

    if (phoneIdentifier) {
      identifierQueries.push({ phone: phoneIdentifier });
    }

    const query =
      identifierQueries.length === 1
        ? identifierQueries[0]
        : { $or: identifierQueries };

    let collector = await CashCollectorModel.findOne(query);
    let resolvedLocId = req.locationId || req.body?.locationId || null;
    let resolvedDbName = req.dbName || null;

    if (!collector) {
      const AdminModel = getModel('Admin', req);
      collector = await AdminModel.findOne({ ...query, role: 'cash_collector' });
    }

    // Fallback: search across active tenant DBs if not found and no explicit location was set
    if (!collector && !req.locationId && !req.body?.locationId) {
      try {
        const URI = process.env.MONGODB_URI;
        const lastSlash = URI.lastIndexOf('/');
        const lastQ = URI.indexOf('?', lastSlash);
        const CENTRAL_URI = URI.substring(0, lastSlash + 1) + 'zudo-central' + (lastQ !== -1 ? URI.substring(lastQ) : '');
        const centralConn = await mongoose.createConnection(CENTRAL_URI).asPromise();
        const LocModel = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
        const locations = await LocModel.find({ isActive: true }).lean();
        await centralConn.close().catch(() => {});

        for (const loc of locations) {
          const cityClean = loc.city.toLowerCase().replace(/\s+/g, '-');
          const dbName = loc.dbName || `zudo-${cityClean}`;
          const conn = await connectDBByLocation(loc._id.toString(), dbName);
          const TenantCC = conn.models.CashCollector || conn.model('CashCollector', CashCollector.schema);
          let found = await TenantCC.findOne(query);
          if (!found) {
            const TenantAdmin = conn.models.Admin || conn.model('Admin', Admin.schema);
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
        console.warn('[CashCollector Auth Login] Multi-tenant search error:', searchErr.message);
      }
    }

    if (!collector || !(await collector.comparePassword(password))) {
      return res.status(401).json({
        message: 'Invalid email/phone or password'
      });
    }

    if (collector.status === 'inactive') {
      return res.status(403).json({
        message: 'Account is inactive. Please contact admin.'
      });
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
        status: collector.status || 'active',
        locationId: resolvedLocId || undefined,
        wallet: collector.amount || 0
      }
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/auth/sales
// @desc    Get all sales associates
router.get('/sales', protect, async (req, res) => {
  try {
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const sales = await aggregateGET('Sales', req, { role: 'sales' }, [], '-password');
      const enriched = sales.map((s) => ({
        ...s,
        branchName: s.locationName || s.location?.city || 'Global',
        locationId: s.location && s.location._id ? s.location : s.locationId
      }));
      return res.json(enriched);
    }

    const activeDb = req.db || mongoose.connection;
    const SalesModel = activeDb.models.Sales || activeDb.model('Sales', Admin.schema, 'sales');
    const sales = await SalesModel.find({ role: 'sales' }).select('-password');
    res.json(sales);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/users/:id
// @desc    Edit user details
// @access  Private/Admin
router.put('/users/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  console.log(`[DEBUG] PUT /users/:id hit with id: ${req.params.id}`);
  try {
    const { doc: user } = await resolveModelForAction('User', req.params.id, req);
    if (!user) {
      console.log(`[DEBUG] User not found for id: ${req.params.id}`);
      return res.status(404).json({ message: 'User not found' });
    }

    user.name = req.body.name || user.name;
    user.email = req.body.email || user.email;
    user.phone = req.body.phone !== undefined ? req.body.phone : user.phone;

    if (req.body.password) {
      user.password = req.body.password;
    }

    await user.save();
    console.log(`[DEBUG] User updated successfully: ${user._id}`);
    res.json(user);
  } catch (error) {
    console.error(`[DEBUG] Error in PUT /users/:id:`, error);
    res.status(400).json({ message: error.message });
  }
});

// @route   DELETE /api/auth/users/:id
// @desc    Delete a user
// @access  Private/Admin
router.delete('/users/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { doc: user } = await resolveModelForAction('User', req.params.id, req);
    if (!user) return res.status(404).json({ message: 'User not found' });

    await user.deleteOne();
    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/auth/users/:id/block
// @desc    Toggle block status for a user
// @access  Private/Admin
router.put('/users/:id/block', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { doc: user } = await resolveModelForAction('User', req.params.id, req);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.isBlocked = !user.isBlocked;
    await user.save();
    res.json({ message: user.isBlocked ? 'User blocked' : 'User unblocked', user });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Sales Management
router.post('/sales', protect, superAdmin, async (req, res) => {
  const { name, email, password, phone, pincodes, locationId } = req.body;
  try {
    let newSales;
    if (locationId && locationId !== 'global') {
      let location = null;
      if (mongoose.Types.ObjectId.isValid(locationId)) {
        try {
          const centralConn = await getCentralConn();
          const CentralLocation = centralConn.models.Location || centralConn.model('Location', Location.schema);
          location = await CentralLocation.findById(locationId);
        } catch (e) { /* fallback to default DB */ }
        if (!location) {
          location = await Location.findById(locationId).catch(() => null);
        }
      }
      if (!location) return res.status(404).json({ message: 'Location not found' });

      const cityClean = (location.city || '').trim().toLowerCase().replace(/\s+/g, '-');
      let branchDbName = location.dbName || (location.name && location.name.toLowerCase().startsWith('zudo-') ? location.name.toLowerCase() : `zudo-${cityClean}`);
      if (branchDbName === 'zudo-bangalore') branchDbName = 'zudo-bengaluru';

      const tenantConn = await connectDBByLocation(locationId, branchDbName);
      const TenantSales = tenantConn.models.Sales || tenantConn.model('Sales', Admin.schema, 'sales');

      const salesExists = await TenantSales.findOne({ email });
      if (salesExists) return res.status(400).json({ message: 'Sales account already exists in this location' });

      newSales = await TenantSales.create({
        name, email, password, role: 'sales', locationId: location._id,
        phone: phone || '',
        pincodes: pincodes || []
      });
    } else {
      const activeDb = req.db || mongoose.connection;
      const SalesModel = activeDb.models.Sales || activeDb.model('Sales', Admin.schema, 'sales');
      const salesExists = await SalesModel.findOne({ email });
      if (salesExists) return res.status(400).json({ message: 'Global Sales account already exists' });

      newSales = await SalesModel.create({
        name, email, password, role: 'sales', locationId: null,
        phone: phone || '',
        pincodes: pincodes || []
      });
    }
    res.status(201).json(newSales);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.put('/sales/:id', protect, superAdmin, async (req, res) => {
  try {
    let salesAccount = null;
    if (req.locationId) {
      const activeDb = req.db || mongoose.connection;
      const SalesModel = activeDb.models.Sales || activeDb.model('Sales', Admin.schema, 'sales');
      salesAccount = await SalesModel.findById(req.params.id);
    } else {
      const found = await resolveModelForAction('Sales', req.params.id, req);
      salesAccount = found.doc;
    }
    if (!salesAccount) return res.status(404).json({ message: 'Sales account not found' });

    salesAccount.name = req.body.name || salesAccount.name;
    salesAccount.email = req.body.email || salesAccount.email;
    salesAccount.phone = req.body.phone || salesAccount.phone;
    salesAccount.locationId = (req.body.locationId === '') ? null : (req.body.locationId || salesAccount.locationId);

    if (req.body.pincodes !== undefined) {
      salesAccount.pincodes = req.body.pincodes;
      salesAccount.markModified('pincodes');
    }

    if (req.body.password) {
      salesAccount.password = req.body.password;
    }

    await salesAccount.save();
    res.json({ message: 'Sales account updated successfully', salesAccount });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.delete('/sales/:id', protect, superAdmin, async (req, res) => {
  try {
    let salesAccount = null;
    if (req.locationId) {
      const activeDb = req.db || mongoose.connection;
      const SalesModel = activeDb.models.Sales || activeDb.model('Sales', Admin.schema, 'sales');
      salesAccount = await SalesModel.findById(req.params.id);
    } else {
      const found = await resolveModelForAction('Sales', req.params.id, req);
      salesAccount = found.doc;
    }
    if (!salesAccount) return res.status(404).json({ message: 'Sales account not found' });

    if (salesAccount._id.toString() === req.admin._id.toString()) {
      return res.status(400).json({ message: 'You cannot delete your own account' });
    }

    await salesAccount.deleteOne();
    res.json({ message: 'Sales account removed successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
