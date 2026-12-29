const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { protect } = require('../middleware/auth');

const User = require('../models/User');
const Seller = require('../models/Seller');
const Product = require('../models/Product');
const Order = require('../models/Order');

const hasPickupCoordinates = (location) => {
  const { lat, lng } = location || {};
  return Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
};

// Helper to get models from req with fallback to global imports
const getModels = (req) => {
  return {
    User: req.models?.User || User,
    Seller: req.models?.Seller || Seller,
    Product: req.models?.Product || Product,
    Order: req.models?.Order || Order
  };
};

// Helper to gather all database connections in cluster
const getAllDbConnections = async (req = null) => {
  const mongoose = require('mongoose');
  const { connectDBByLocation, getTenantConnections } = require('../utils/db_manager');
  
  const connectionsMap = new Map();

  // 1. Add current default mongoose connection
  if (mongoose.connection && mongoose.connection.readyState === 1) {
    connectionsMap.set(mongoose.connection.name || 'default', mongoose.connection);
  }

  // 2. Add currently scoped connection from req if available
  if (req?.db && req.db.readyState === 1) {
    connectionsMap.set(req.db.name || 'scoped', req.db);
  }

  // 3. Add all cached tenant connections from db_manager
  const cachedConns = getTenantConnections();
  for (const [key, conn] of Object.entries(cachedConns)) {
    if (conn && conn.readyState === 1) {
      connectionsMap.set(conn.name || key, conn);
    }
  }

  // 4. Ensure known tenant databases are connected
  const baseTenants = ['zudo-bengaluru', 'zudo-bangalore', 'zudo-central', 'zudodb'];
  for (const name of baseTenants) {
    try {
      const conn = await connectDBByLocation(name, name);
      if (conn && conn.readyState === 1) {
        connectionsMap.set(conn.name || name, conn);
      }
    } catch (e) {}
  }

  // 5. Discover additional tenant databases from central location documents if any
  try {
    const centralConn = connectionsMap.get('zudo-central') || connectionsMap.get('zudo-bengaluru');
    if (centralConn) {
      const LocationModel = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
      const locs = await LocationModel.find({ isActive: true }).lean();
      for (const l of locs) {
        if (l.city) {
          const dbName = `zudo-${l.city.toLowerCase().replace(/\s+/g, '-')}`;
          if (!connectionsMap.has(dbName)) {
            try {
              const conn = await connectDBByLocation(l._id ? l._id.toString() : dbName, dbName);
              if (conn && conn.readyState === 1) {
                connectionsMap.set(conn.name || dbName, conn);
              }
            } catch (ce) {}
          }
        }
      }
    }
  } catch (e) {}

  return Array.from(connectionsMap.values());
};

// @route   GET /api/sellers
// @desc    Get all sellers (Admin)
router.get('/', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const { aggregateGET } = require('../utils/aggregator');
    if (!req.locationId) {
      const sellers = await aggregateGET('Seller', req, {}, [], '-password');
      return res.json(sellers);
    } else {
      const { Seller: SellerModel } = getModels(req);
      const { isSellerAssignedToLocation } = require('../utils/sellerLocation');
      const locInfo = req.branch?.location ? {
        _id: req.branch.location._id,
        city: req.branch.location.city,
        name: req.branch.location.name || req.dbName,
        state: req.branch.location.state
      } : null;
      const sellers = (await SellerModel.find().select('-password').lean())
        .filter(seller => isSellerAssignedToLocation(seller, req.branch, { sellerSourceDbName: req.dbName }))
        .map(seller => {
          const assigned = Array.isArray(seller.assignedLocations) && seller.assignedLocations.length > 0
            ? seller.assignedLocations
            : null;
          const branchNames = assigned
            ? [...new Set(assigned.map(l => l?.locationName || l?.city).filter(Boolean))]
            : (locInfo?.city ? [locInfo.city] : []);
          const enrichedLocations = assigned
            ? assigned.map(l => ({
                _id: l?.locationId || l?._id || null,
                city: l?.locationName || l?.city || '',
                name: l?.dbName || l?.name || '',
                dbName: l?.dbName || l?.name || ''
              }))
            : (locInfo ? [locInfo] : []);
          return {
            ...seller,
            locationId: seller.locationId || req.branch?.locationId || null,
            locationName: seller.locationName || req.branch?.location?.city || null,
            dbName: seller.dbName || req.dbName || null,
            ...(locInfo ? {
              location: seller.location || locInfo,
              locations: enrichedLocations,
              branchNames
            } : {})
          };
        });
      return res.json(sellers);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// Helper to resolve a Location document and target tenant DB info from central DB
const resolveLocationTarget = async (locationInput) => {
  if (!locationInput) return null;
  const raw = String(locationInput).trim();
  if (!raw || raw === 'global' || raw === 'null' || raw === 'undefined') return null;

  const mongoose = require('mongoose');
  const { getCentralConn } = require('../utils/db_manager');
  const centralConn = await getCentralConn();
  const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);

  let locDoc = null;
  if (mongoose.Types.ObjectId.isValid(raw) && raw.length === 24) {
    locDoc = await CentralLocation.findById(raw).lean();
  }
  if (!locDoc) {
    const normalized = raw.toLowerCase();
    const allLocs = await CentralLocation.find().lean();
    locDoc = allLocs.find((l) => {
      const cityClean = String(l.city || '').trim().toLowerCase().replace(/\s+/g, '-');
      const derivedDb = `zudo-${cityClean}`;
      return (
        String(l.dbName || '').trim().toLowerCase() === normalized ||
        String(l.name || '').trim().toLowerCase() === normalized ||
        String(l.city || '').trim().toLowerCase() === normalized ||
        derivedDb === normalized
      );
    }) || null;
  }

  if (!locDoc || locDoc.isActive === false) return null;
  const cityClean = String(locDoc.city || '').trim().toLowerCase().replace(/\s+/g, '-');
  let targetDbName = String(locDoc.dbName || (String(locDoc.name || '').toLowerCase().startsWith('zudo-') ? locDoc.name : `zudo-${cityClean}`)).trim().toLowerCase();
  if (targetDbName === 'zudo-bangalore') targetDbName = 'zudo-bengaluru';

  return {
    locationDoc: locDoc,
    locationId: locDoc._id.toString(),
    locationName: locDoc.city,
    dbName: targetDbName
  };
};

// @route   POST /api/sellers
// @desc    Create a new seller (Admin) - supports single, multiple, or all assigned locations
router.post('/', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  const {
    name, email, password, b2b, b2c, creditDays, businessName,
    status, isVerified, locationId, locationName, dbName,
    locationIds, locations: submittedLocations, isProductVisible
  } = req.body;
  try {
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!normalizedEmail) {
      return res.status(400).json({ message: 'Valid email is required' });
    }

    const mongoose = require('mongoose');
    const { connectDBByLocation } = require('../utils/db_manager');

    // Collect all requested location targets (supports multi-select array or single value)
    const rawInputs = [];
    if (Array.isArray(locationIds) && locationIds.length > 0) {
      rawInputs.push(...locationIds);
    }
    if (Array.isArray(submittedLocations) && submittedLocations.length > 0) {
      submittedLocations.forEach((loc) => {
        rawInputs.push(loc?.locationId || loc?._id || loc?.dbName || loc);
      });
    }
    if (rawInputs.length === 0 && (locationId || dbName || req.locationId || req.dbName)) {
      rawInputs.push(locationId || dbName || req.locationId || req.dbName);
    }

    const resolvedMap = new Map();
    for (const input of rawInputs) {
      const resolved = await resolveLocationTarget(input);
      if (resolved && !resolvedMap.has(resolved.dbName)) {
        resolvedMap.set(resolved.dbName, resolved);
      }
    }
    const targetLocations = Array.from(resolvedMap.values());

    if (!targetLocations.length || (!req.globalAdmin && targetLocations.some(loc => loc.locationId !== req.locationId))) {
      return res.status(400).json({ message: 'Select an authorized active seller location' });
    }
    if (targetLocations.length > 0) {
      // Check duplicate email across all target location DBs before writing
      const targetConnections = [];
      for (const loc of targetLocations) {
        const tenantConn = await connectDBByLocation(loc.locationId, loc.dbName);
        const TenantSeller = tenantConn.models.Seller || tenantConn.model('Seller', Seller.schema);
        const exists = await TenantSeller.findOne({ email: normalizedEmail });
        if (exists) {
          return res.status(400).json({ message: `Seller already exists with this email in ${loc.locationName}` });
        }
        targetConnections.push({ loc, TenantSeller });
      }

      const sharedSellerId = new mongoose.Types.ObjectId();
      const assignedLocationsPayload = targetLocations.map((l) => ({
        locationId: l.locationId,
        locationName: l.locationName,
        dbName: l.dbName
      }));

      let primaryCreatedSeller = null;
      for (const { loc, TenantSeller } of targetConnections) {
        const created = await TenantSeller.create({
          _id: sharedSellerId,
          name,
          email: normalizedEmail,
          password,
          b2b,
          b2c,
          creditDays,
          businessName,
          storeName: businessName,
          status,
          isVerified,
          locationId: loc.locationId,
          locationName: loc.locationName,
          dbName: loc.dbName,
          assignedLocations: assignedLocationsPayload,
          isProductVisible: isProductVisible !== undefined ? Boolean(isProductVisible) : true
        });
        if (!primaryCreatedSeller) primaryCreatedSeller = created;
      }

      return res.status(201).json(primaryCreatedSeller);
    }

    return res.status(400).json({ message: 'Seller location required' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

const buildEmailRegex = (email) => {
  const escaped = String(email || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*${escaped}\\s*$`, 'i');
};

const normalizeSellerDbAlias = (rawDbName) => {
  if (!rawDbName) return null;
  let db = String(rawDbName).trim().toLowerCase();
  if (!db) return null;
  if (db === 'zudo-bangalore') db = 'zudo-bengaluru';
  return db;
};

const deriveLocationDbName = (loc) => {
  if (!loc) return null;
  const cityClean = String(loc.city || '').trim().toLowerCase().replace(/\s+/g, '-');
  let dbName = loc.dbName
    || (loc.name && String(loc.name).toLowerCase().startsWith('zudo-') ? loc.name : null)
    || (cityClean ? `zudo-${cityClean}` : null);
  return normalizeSellerDbAlias(dbName);
};

// @route   POST /api/sellers/resolve-locations
// @desc    Resolve ONLY the assigned location(s) for a seller matching email + password
// @access  Public (Seller Login pre-check)
router.post('/resolve-locations', async (req, res) => {
  const normalizedEmail = String(req.body?.email || '').trim().toLowerCase();
  const rawPassword = String(req.body?.password || '');

  if (!normalizedEmail || !rawPassword) {
    return res.json({ verified: false, locations: [] });
  }

  try {
    const mongoose = require('mongoose');
    const { getCentralConn, connectDBByLocation } = require('../utils/db_manager');
    const centralConn = await getCentralConn();
    const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
    const activeLocations = await CentralLocation.find({ isActive: { $ne: false } }).lean();
    const emailQuery = { email: buildEmailRegex(normalizedEmail) };

    const matchedMap = new Map();
    const addMatchedLocation = (loc) => {
      if (!loc || !loc._id) return;
      const key = String(loc._id);
      if (!matchedMap.has(key)) {
        const normalizedDb = deriveLocationDbName(loc);
        matchedMap.set(key, {
          ...loc,
          dbName: normalizedDb || loc.dbName || loc.name
        });
      }
    };

    const findActiveLocationDoc = (locId, dbName, locationName = null) => {
      const idStr = locId ? String(locId).trim() : null;
      const dbStr = normalizeSellerDbAlias(dbName);
      const nameStr = locationName ? String(locationName).trim().toLowerCase() : null;
      if (!idStr && !dbStr && !nameStr) return null;
      return activeLocations.find((l) => {
        const cityLower = String(l.city || '').trim().toLowerCase();
        const lDb = deriveLocationDbName(l);
        const lName = String(l.name || '').trim().toLowerCase();
        return (
          (idStr && String(l._id) === idStr) ||
          (dbStr && (lDb === dbStr || lName === dbStr || (cityLower && `zudo-${cityLower.replace(/\s+/g, '-')}` === dbStr))) ||
          (nameStr && (cityLower === nameStr || lName === nameStr))
        );
      }) || null;
    };

    const collectAssignedLocations = (sellerDoc, fallbackLoc = null) => {
      let matchedAny = false;
      if (Array.isArray(sellerDoc?.assignedLocations) && sellerDoc.assignedLocations.length > 0) {
        sellerDoc.assignedLocations.forEach((entry) => {
          const found = findActiveLocationDoc(entry?.locationId, entry?.dbName, entry?.locationName);
          if (found) {
            addMatchedLocation(found);
            matchedAny = true;
          }
        });
        if (matchedAny) return;
      }
      const primaryFound = findActiveLocationDoc(sellerDoc?.locationId, sellerDoc?.dbName, sellerDoc?.locationName);
      if (primaryFound) {
        addMatchedLocation(primaryFound);
      } else if (fallbackLoc) {
        addMatchedLocation(fallbackLoc);
      }
    };

    const checkedDbNames = new Set();

    // 1. Check each active tenant database
    for (const loc of activeLocations) {
      const locId = loc._id.toString();
      const dbName = deriveLocationDbName(loc);
      if (!dbName || checkedDbNames.has(dbName)) continue;
      checkedDbNames.add(dbName);

      try {
        const tenantConn = await connectDBByLocation(locId, dbName);
        const TenantSeller = tenantConn.models.Seller || tenantConn.model('Seller', Seller.schema);
        const tenantUsers = await TenantSeller.find(emailQuery);
        for (const tenantUser of tenantUsers) {
          if (await tenantUser.comparePassword(rawPassword)) {
            collectAssignedLocations(tenantUser, loc);
          }
        }
      } catch (e) {
        console.error(`[Resolve Seller Locations] Error checking tenant ${dbName}:`, e.message);
      }
    }

    // 2. Also check default DB if not already scanned above
    const defaultDbName = mongoose.connection?.name;
    if (!defaultDbName || !checkedDbNames.has(defaultDbName)) {
      try {
        const defaultUsers = await Seller.find(emailQuery);
        const defaultLoc = defaultDbName ? findActiveLocationDoc(null, defaultDbName) : null;
        for (const defaultUser of defaultUsers) {
          if (await defaultUser.comparePassword(rawPassword)) {
            collectAssignedLocations(defaultUser, defaultLoc);
          }
        }
      } catch (e) {
        console.error('[Resolve Seller Locations] Error checking default DB:', e.message);
      }
    }

    const matchedLocations = Array.from(matchedMap.values());
    res.json({
      verified: matchedLocations.length > 0,
      locations: matchedLocations
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/sellers/login
// @desc    Seller Login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }

  try {
    const mongoose = require('mongoose');
    const { connectDBByLocation, getCentralConn } = require('../utils/db_manager');
    const emailQuery = { email: buildEmailRegex(normalizedEmail) };

    const requestedTarget = req.body.dbName || req.body.location || req.body.locationId || req.dbName || req.locationId || null;
    const resolvedReq = requestedTarget ? await resolveLocationTarget(requestedTarget) : null;
    const reqLocId = resolvedReq?.locationId || (req.locationId && mongoose.Types.ObjectId.isValid(String(req.locationId)) ? String(req.locationId) : null);
    const reqDb = resolvedReq?.dbName || normalizeSellerDbAlias(req.dbName || (typeof requestedTarget === 'string' && !mongoose.Types.ObjectId.isValid(requestedTarget) ? requestedTarget : null));

    const isSellerAllowedForRequest = (candidate, sourceLocId, sourceDbName) => {
      if (!requestedTarget) return true;
      const assignedList = Array.isArray(candidate.assignedLocations) && candidate.assignedLocations.length > 0
        ? candidate.assignedLocations
        : (candidate.locationId || candidate.dbName || sourceLocId || sourceDbName
          ? [{ locationId: candidate.locationId || sourceLocId, locationName: candidate.locationName, dbName: candidate.dbName || sourceDbName }]
          : []);

      if (assignedList.length === 0) return true;

      return assignedList.some((entry) => {
        const eId = entry?.locationId ? String(entry.locationId) : null;
        const eDb = normalizeSellerDbAlias(entry?.dbName);
        const eName = entry?.locationName ? String(entry.locationName).trim().toLowerCase() : null;
        const reqName = resolvedReq?.locationName ? String(resolvedReq.locationName).trim().toLowerCase() : null;
        return (
          (eId && reqLocId && eId === reqLocId) ||
          (eDb && reqDb && eDb === reqDb) ||
          (eName && reqName && eName === reqName)
        );
      });
    };

    const checkedDbNames = new Set();
    let matchedUser = null;
    let foundLocationId = req.locationId || null;
    let foundDbName = normalizeSellerDbAlias(req.dbName) || null;
    let userSourceDbName = null;
    let passwordMatchedButDisallowed = false;

    const tryCandidateDocs = async (Model, sourceLocId = null, sourceDbName = null) => {
      if (!Model) return false;
      const dbKey = Model.db?.name || sourceDbName;
      if (dbKey && checkedDbNames.has(dbKey)) return false;
      if (dbKey) checkedDbNames.add(dbKey);

      const candidates = await Model.find(emailQuery);
      for (const candidate of candidates) {
        if (await candidate.comparePassword(password)) {
          if (isSellerAllowedForRequest(candidate, sourceLocId, sourceDbName)) {
            matchedUser = candidate;
            foundLocationId = sourceLocId || foundLocationId;
            foundDbName = normalizeSellerDbAlias(sourceDbName) || foundDbName;
            userSourceDbName = Model.db?.name || normalizeSellerDbAlias(sourceDbName) || null;
            return true;
          }
          passwordMatchedButDisallowed = true;
        }
      }
      return false;
    };

    // 1. Check active/scoped Seller model first (tenant DB if x-location was sent, else default DB)
    const { Seller: ScopedSeller } = getModels(req);
    await tryCandidateDocs(ScopedSeller, req.locationId || null, req.dbName || ScopedSeller?.db?.name || null);

    // 2. Check default DB Seller model if scoped was a different DB
    if (!matchedUser) {
      await tryCandidateDocs(Seller, null, mongoose.connection?.name || null);
    }

    // 3. Fallback across all active tenant DBs from zudo-central (handles multi-location or default-DB sellers)
    if (!matchedUser) {
      const centralConn = await getCentralConn();
      const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
      const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();

      for (const loc of locations) {
        const locId = loc._id.toString();
        const dbName = deriveLocationDbName(loc);
        if (!dbName || checkedDbNames.has(dbName)) continue;

        try {
          const tenantConn = await connectDBByLocation(locId, dbName);
          const TenantSeller = tenantConn.models.Seller || tenantConn.model('Seller', require('../models/Seller').schema);
          if (await tryCandidateDocs(TenantSeller, locId, dbName)) {
            break;
          }
        } catch (e) {
          console.error(`Error checking tenant ${dbName} for seller login:`, e);
        }
      }
    }

    if (!matchedUser) {
      if (passwordMatchedButDisallowed) {
        return res.status(401).json({ message: 'Invalid location selected for this seller account' });
      }
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const user = matchedUser;
    const finalLocationId = resolvedReq?.locationId || (user.locationId ? String(user.locationId) : foundLocationId);
    const finalDbName = resolvedReq?.dbName || normalizeSellerDbAlias(user.dbName) || foundDbName;
    const finalLocationName = resolvedReq?.locationName || user.locationName || null;

    // Increment tokenVersion atomically so legacy seller docs never fail full-doc validation
    const nextTokenVersion = (user.tokenVersion || 0) + 1;
    await user.constructor.updateOne({ _id: user._id }, { $set: { tokenVersion: nextTokenVersion } });
    user.tokenVersion = nextTokenVersion;

    const token = jwt.sign(
      {
        id: user._id,
        role: 'seller',
        tokenVersion: user.tokenVersion,
        ...(userSourceDbName ? { homeDbName: userSourceDbName } : {}),
        locationId: finalLocationId,
        dbName: finalDbName
      },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    // Check if profile is complete
    const businessName = user.businessName || user.storeName;
    const businessAddress = user.businessAddress || user.billingAddress;
    const isProfileComplete = user.isProfileComplete || !!(businessName && businessAddress && user.phone && user.storePic);

    res.json({
      token,
      _id: user._id,
      name: user.name,
      email: user.email,
      isProfileComplete,
      businessName: businessName,
      phone: user.phone,
      storePic: user.storePic,
      locationId: finalLocationId,
      locationName: finalLocationName,
      dbName: finalDbName
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/me
// @desc    Get current seller profile
router.get('/me', protect, async (req, res) => {
  try {
    const { Seller: SellerModel } = getModels(req);
    let user = SellerModel ? await SellerModel.findById(req.user._id).select('-password') : null;
    if (!user && req.sellerDb) {
      const HomeSeller = req.sellerDb.models?.Seller || req.sellerDb.model('Seller', Seller.schema);
      user = await HomeSeller.findById(req.user._id).select('-password');
    }
    if (!user) {
      user = await Seller.findById(req.user._id).select('-password');
    }
    if (!user) return res.status(404).json({ message: 'Seller not found' });
    res.json(user);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/sellers/profile
// @desc    Update seller profile
router.put('/profile', protect, async (req, res) => {
  try {
    const { Seller: SellerModel } = getModels(req);
    const user = await SellerModel.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'Seller not found' });

    if (user.isVerified || user.isProfileComplete) {
      return res.status(403).json({ message: 'Seller profile details are locked and cannot be edited directly. Please contact admin to request changes.' });
    }

    user.$where = { isVerified: { $ne: true }, isProfileComplete: { $ne: true } };

    // Update fields
    user.name = req.body.name || user.name;
    user.phone = req.body.phone || user.phone;
    user.businessName = req.body.businessName || req.body.storeName || user.businessName;
    user.businessAddress = req.body.businessAddress || req.body.billingAddress || user.businessAddress;
    user.gstNumber = req.body.gstNumber || user.gstNumber;
    user.panNumber = req.body.panNumber || user.panNumber;
    
    // Onboarding can set the initial pin. A concurrent admin save takes precedence.
    if (req.body.pickupLocation && !hasPickupCoordinates(user.pickupLocation)) {
      user.$where['pickupLocation.lat'] = user.pickupLocation?.lat ?? null;
      user.$where['pickupLocation.lng'] = user.pickupLocation?.lng ?? null;
      user.pickupLocation = req.body.pickupLocation;
    }

    // Legal Documents
    user.storePic = req.body.storePic || user.storePic;
    user.profilePicture = req.body.storePic || req.body.profilePicture || user.profilePicture;
    user.gstDoc = req.body.gstDoc || user.gstDoc;
    user.panDoc = req.body.panDoc || user.panDoc;
    user.tradeLicenseDoc = req.body.tradeLicenseDoc || user.tradeLicenseDoc;
    user.rmcAmpcDoc = req.body.rmcAmpcDoc || user.rmcAmpcDoc;
    user.foodLicenseDoc = req.body.foodLicenseDoc || user.foodLicenseDoc;
    const branchName = String(req.body.branchName ?? user.branchName ?? '').trim();
    const accountHolderName = String(req.body.accountHolderName ?? user.accountHolderName ?? '').trim();
    const accountNumber = String(req.body.accountNumber ?? user.accountNumber ?? '').trim();
    const ifscCode = String(req.body.ifscCode ?? user.ifscCode ?? '').trim().toUpperCase();

    if (!branchName || !accountHolderName || !accountNumber || !ifscCode) {
      return res.status(400).json({ message: 'Bank details (Branch Name, Account Holder Name, Account No, and IFSC Code) are required.' });
    }

    user.branchName = branchName;
    user.accountHolderName = accountHolderName;
    user.accountNumber = accountNumber;
    user.ifscCode = ifscCode;
    
    // Mark profile as complete
    user.isProfileComplete = true;

    const updatedUser = await user.save();
    res.json(updatedUser);
  } catch (error) {
    if (error.name === 'DocumentNotFoundError' || error.name === 'VersionError') {
      return res.status(409).json({ message: 'Seller profile changed while saving. Please retry.' });
    }
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/products
// @desc    Get seller's products
router.get('/products', protect, async (req, res) => {
  if (req.user.role !== 'seller' || !req.branch) return res.status(403).json({ message: 'Seller required' });
  try {
    const { Product: ProductModel } = getModels(req);
    let products = await ProductModel.find({ 
        $or: [
            { sellerId: req.user._id.toString() },
            { seller: req.user._id }
        ]
    }).populate('categoryId subCategoryId').lean();

    const sellerName = req.user.businessName || req.user.storeName || req.user.name;

    products = products.map(p => {
      const sPrice = p.sellerB2bPrice !== undefined && p.sellerB2bPrice !== null
        ? p.sellerB2bPrice
        : (p.sellerPrice !== undefined && p.sellerPrice !== null ? p.sellerPrice : (p.b2bPrice || p.price || 0));

      const cleanB2b = (p.b2b || []).map(v => {
        const vSeller = v.sellerPrice !== undefined && v.sellerPrice !== null ? v.sellerPrice : (v.price || 0);
        return {
          ...v,
          sellerPrice: vSeller,
          price: vSeller
        };
      });

      return {
        ...p,
        sellerB2bPrice: sPrice,
        sellerPrice: sPrice,
        b2bPrice: sPrice,
        price: sPrice,
        commissionValue: 0,
        commissionAmount: 0,
        b2b: cleanB2b,
        sellerName: p.sellerName && p.sellerName !== 'Zudo Official' ? p.sellerName : sellerName,
        seller: {
          _id: req.user._id,
          name: sellerName
        }
      };
    });

    res.json(products);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/:id/products
// @desc    Get products uploaded by a specific seller (Admin)
router.get('/:id/products', protect, async (req, res) => {
  if (req.delivery) return require('./products').listProducts(req, res);
  if (!req.admin) return res.status(403).json({ message: 'Verified delivery location required' });
  try {
    const sellerId = req.params.id;
    const mongoose = require('mongoose');
    const sellerObjId = mongoose.Types.ObjectId.isValid(sellerId) ? new mongoose.Types.ObjectId(sellerId) : null;

    const query = {
      $or: [
        { sellerId: sellerId },
        ...(sellerObjId ? [{ sellerId: sellerObjId }] : []),
        { 'seller._id': sellerId },
        ...(sellerObjId ? [{ 'seller._id': sellerObjId }] : [])
      ]
    };

    let products = [];
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      products = await aggregateGET('Product', req, query, ['categoryId', 'subCategoryId']);
      if (!products || products.length === 0) {
        const { Product: ProductModel } = getModels(req);
        products = await ProductModel.find(query).populate('categoryId subCategoryId').lean();
      }
    } else {
      const { Product: ProductModel } = getModels(req);
      products = await ProductModel.find(query).populate('categoryId subCategoryId').lean();
    }

    res.json(products);
  } catch (error) {
    console.error('Error fetching seller products:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/orders
// @desc    Get seller's orders (Strict Isolation: Only this seller's products & pickup details)
router.get('/orders', protect, async (req, res) => {
  try {
    const sellerId = req.user._id;
    const sellerIdStr = sellerId.toString();
    const { Product: ProductModel, Order: OrderModel } = getModels(req);

    // 1. Find all products belonging to this seller
    const sellerProducts = await ProductModel.find({ 
        $or: [
            { sellerId: sellerId },
            { sellerId: sellerIdStr },
            { seller: sellerId }
        ]
    }).select('_id');
    
    const productIds = (sellerProducts || []).map(p => p._id);
    const sellerProductIds = new Set(productIds.map(p => p.toString()));

    // 2. Find orders containing ANY of this seller's products or pickups
    const orConditions = [
      { 'sellerPickups.sellerId': sellerId },
      { 'items.seller.sellerId': sellerId },
      { 'items.sellerId': sellerId }
    ];
    if (productIds.length > 0) {
      orConditions.push({ 'items.productId': { $in: productIds } });
    }

    const orders = await OrderModel.find({
      $and: [{ $or: [
        { placedBySalesAssociate: { $ne: true }, salesAssociateId: null },
        { placedBySalesAssociate: true, salesDeliveryOtpIssued: true, type: 'b2b' }
      ] }],
      $or: orConditions
    })
      .populate('userId', 'name email phone') // Populate customer info
      .populate('driverId', 'name phone email') // Populate driver info
      .sort({ createdAt: -1 });

    const modifiedOrders = orders.map(order => {
      const orderObj = order.toObject();

      // STRICT MULTI-SELLER ISOLATION: Keep ONLY the items belonging to THIS seller
      const sellerItems = (orderObj.items || []).filter(item => {
        const itemSellerId = item.seller?.sellerId || item.sellerId;
        const itemPid = item.productId?._id ? item.productId._id.toString() : item.productId?.toString();
        return (itemSellerId && itemSellerId.toString() === sellerIdStr) ||
               (itemPid && sellerProductIds.has(itemPid));
      });

      // If this order contains no items belonging to this seller, exclude it completely
      if (sellerItems.length === 0) {
        return null;
      }

      // Isolate seller pickup details (do not expose other sellers' pickup codes or statuses)
      const sellerPickup = orderObj.sellerPickups?.find(sp => sp.sellerId?.toString() === sellerIdStr);
      if (sellerPickup) {
        orderObj.pickupCode = sellerPickup.pickupCode;
        
        // Downstream global lifecycle statuses always take precedence over a stagnant pickup status
        const downstreamStatuses = ['Picked Up', 'Shipped', 'Out for Delivery', 'Delivered', 'Cancelled', 'Returned', 'Partially Returned', 'Return Requested', 'Return Approved', 'Return Rejected', 'Return Driver Assigned', 'Out for Return'];
        if (downstreamStatuses.includes(orderObj.orderStatus)) {
          orderObj.status = orderObj.orderStatus;
        } else if (sellerPickup.status) {
          orderObj.orderStatus = sellerPickup.status;
          orderObj.status = sellerPickup.status;
        } else {
          orderObj.status = orderObj.orderStatus;
        }
      } else {
        orderObj.status = orderObj.orderStatus;
      }
      if (orderObj.sellerPickups) {
        orderObj.sellerPickups = orderObj.sellerPickups.filter(sp => sp.sellerId?.toString() === sellerIdStr);
      }

      // Recalculate financial totals specifically for THIS seller's items only
      let sellerItemsNetTotal = 0;
      let sellerTotalCustomerAmount = 0;

      sellerItems.forEach(item => {
        const normalPrice = item.normalPrice !== undefined && item.normalPrice !== null
          ? Number(item.normalPrice)
          : (item.netPrice !== undefined && item.netPrice !== null ? Number(item.netPrice) : Number(item.price || 0));
        const qty = Number(item.quantity) || 1;
        
        const lineSellerTotal = item.totalSellerAmount !== undefined && item.totalSellerAmount !== null
          ? Number(item.totalSellerAmount)
          : (normalPrice * qty);
        sellerItemsNetTotal += lineSellerTotal;

        const lineCustomerTotal = item.finalCustomerAmount !== undefined && item.finalCustomerAmount !== null
          ? Number(item.finalCustomerAmount)
          : (Number(item.price || 0) * qty);
        sellerTotalCustomerAmount += lineCustomerTotal;
      });

      orderObj.items = sellerItems;
      orderObj.sellerItemsNetTotal = sellerItemsNetTotal;
      orderObj.sellerTotalCustomerAmount = sellerTotalCustomerAmount;
      // Source of truth: seller order total without commissions
      orderObj.totalAmountWithoutCommissions = sellerItemsNetTotal;
      orderObj.totalAmount = sellerItemsNetTotal;
      orderObj.sellerTotalAmount = sellerItemsNetTotal;

      return orderObj;
    }).filter(Boolean);

    res.json(modifiedOrders);
  } catch (error) {
    console.error('Seller orders fetch error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/stats
// @desc    Get dashboard stats
router.get('/stats', protect, async (req, res) => {
  try {
    const sellerId = req.user._id;
    const { Product: ProductModel, Order: OrderModel } = getModels(req);

    // Total Products
    const totalProducts = await ProductModel.countDocuments({ 
        $or: [
            { sellerId: sellerId.toString() },
            { seller: sellerId }
        ]
    });

    // Seller Products
    const sellerProducts = await ProductModel.find({ 
        $or: [
            { sellerId: sellerId.toString() },
            { seller: sellerId }
        ]
    }).select('_id name price imageUrl stock b2b b2c');
    const productIds = sellerProducts.map(p => p._id);

    // Helper to calculate stock using B2B variants as single source of truth
    const getProductStockSum = (p) => {
      if (Array.isArray(p.b2b) && p.b2b.length > 0) {
        return p.b2b.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);
      }
      return Number(p.stock) || 0;
    };

    // Low stock products (stock <= 5)
    const lowStockProducts = sellerProducts
      .map(p => ({
        _id: p._id,
        name: p.name,
        price: p.price,
        imageUrl: p.imageUrl,
        stock: getProductStockSum(p)
      }))
      .filter(p => p.stock <= 5);

    // Orders stats (Include orders matching this seller's products, pickups or items)
    const statsOrConditions = [
      { 'sellerPickups.sellerId': sellerId },
      { 'items.seller.sellerId': sellerId },
      { 'items.sellerId': sellerId }
    ];
    if (productIds.length > 0) {
      statsOrConditions.push({ 'items.productId': { $in: productIds } });
    }

    const orders = await OrderModel.find({
      placedBySalesAssociate: { $ne: true },
      salesAssociateId: null,
      $or: statsOrConditions
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const todayOrders = orders.filter(o => o.createdAt && new Date(o.createdAt) >= today).length;
    const activeOrders = orders.filter(o => ['Pending', 'Processing', 'Shipped', 'Packed'].includes(o.orderStatus)).length;

    let totalSales = 0;
    let outstandingPayments = 0;

    orders.forEach(curr => {
      const isCancelled = curr.orderStatus === 'Cancelled';
      const isPaid = curr.isSellerPaid || curr.paymentStatus === 'Paid';

      const sellerItems = (curr.items || []).filter(item => {
        const itemSellerId = item.seller?.sellerId || item.sellerId;
        const itemPid = item.productId?._id ? item.productId._id.toString() : item.productId?.toString();
        return (itemSellerId && itemSellerId.toString() === sellerId.toString()) ||
               (itemPid && productIds.some(pid => pid.toString() === itemPid));
      });

      const sellerOrderTotal = sellerItems.reduce((s, i) => s + ((i.normalPrice || i.price || 0) * (i.quantity || 1)), 0);
      
      if (!isCancelled) {
        totalSales += sellerOrderTotal;
        if (!isPaid) {
          outstandingPayments += sellerOrderTotal;
        }
      }
    });

    res.json({
      totalProducts,
      todayOrders,
      totalOrders: orders.length,
      activeOrders,
      totalSales,
      outstandingPayments,
      lowStockCount: lowStockProducts.length,
      lowStockProducts
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/pickups
// @desc    Get orders waiting for pickup from this seller
router.get('/pickups', protect, async (req, res) => {
  try {
    const sellerId = req.user._id;
    const { Product: ProductModel, Order: OrderModel } = getModels(req);

    // 1. Find all products belonging to this seller
    const sellerProducts = await ProductModel.find({
        $or: [
            { sellerId: sellerId.toString() },
            { seller: sellerId }
        ]
    }).select('_id');

    const productIds = (sellerProducts || []).map(product => product._id);
    const sellerProductIds = new Set(productIds.map(id => id.toString()));

    // Include orders linked directly to this seller as well as older product-only records.
    const orders = await OrderModel.find({
      $and: [{ $or: [
        { placedBySalesAssociate: { $ne: true }, salesAssociateId: null },
        { placedBySalesAssociate: true, salesDeliveryOtpIssued: true, type: 'b2b' }
      ] }],
      orderStatus: {
        $in: ['Pending', 'Packed', 'Confirmed', 'Accepted', 'Processing', 'Assigned', 'Out for Delivery', 'Picked Up', 'Shipped', 'Delivered', 'Partially Returned', 'Returned']
      },
      $or: [
        { 'sellerPickups.sellerId': sellerId },
        { 'items.seller.sellerId': sellerId },
        ...(productIds.length ? [{ 'items.productId': { $in: productIds } }] : [])
      ]
    })
    .populate('userId', 'name email phone')
    .populate('driverId', 'name phone vehicleNo vehicleDetails')
    .sort({ createdAt: -1 })
    .lean();

    const modifiedOrders = orders.map(order => {
      const orderObj = order;
      const originalOrderStatus = orderObj.orderStatus;
      const sellerPickup = orderObj.sellerPickups?.find(sp => sp.sellerId?.toString() === sellerId.toString());
      const downstreamStatuses = ['Picked Up', 'Shipped', 'Out for Delivery', 'Delivered', 'Cancelled', 'Returned', 'Partially Returned', 'Return Requested', 'Return Approved', 'Return Rejected', 'Return Driver Assigned', 'Out for Return'];
      const pickupStatus = downstreamStatuses.includes(orderObj.orderStatus)
        ? orderObj.orderStatus
        : (sellerPickup?.status || orderObj.orderStatus);
      if (['Cancelled', 'Rejected by Seller'].includes(pickupStatus)) return null;
      orderObj.pickupCode = sellerPickup?.pickupCode || orderObj.pickupCode;
      orderObj.orderStatus = pickupStatus;
      orderObj.status = pickupStatus;

      const shippingAddress = orderObj.shippingAddress || {};
      const customer = orderObj.userId || {};
      const driver = orderObj.driverId || null;
      const sellerItems = (orderObj.items || []).filter(item => {
        const itemSellerId = item.seller?.sellerId || item.sellerId;
        return itemSellerId?.toString() === sellerId.toString() ||
          sellerProductIds.has(item.productId?.toString());
      });
      if (!sellerItems.length) return null;

      const items = sellerItems.map(item => {
        const quantity = Number(item.quantity) || 0;
        const unitPrice = Number(item.price ?? item.unitCustomerPrice) || 0;
        const savedAmount = Number(
          item.finalCustomerAmount ??
          item.finalCustomerPrice
        );
        const amount = Number.isFinite(savedAmount) && savedAmount > 0
          ? savedAmount
          : unitPrice * quantity;

        return {
          ...item,
          name: item.name || item.product?.name || '',
          price: unitPrice,
          amount,
          unitLabel: [
            item.variantSize,
            item.productUnitSize && item.productUnitSize !== 1
              ? `${item.productUnitSize} ${item.measurementBasis || item.measurementUnit || ''}`.trim()
              : null,
            item.packagingType || item.unit || item.sellingUnit
          ].filter(Boolean).join(' · ')
        };
      });

      const taxAmount = items.reduce((sum, item) => {
        const itemTax = Number(item.gstAmount) || Number(item.totalGst) || 0;
        return sum + itemTax;
      }, 0);
      const itemAmounts = items.reduce((sum, item) => sum + item.amount, 0);
      const totalAmount = itemAmounts;
      const subtotal = Math.max(0, totalAmount - taxAmount);
      const assignmentStatus = driver
        ? 'Assigned'
        : originalOrderStatus === 'Assigned' || pickupStatus === 'Assigned'
          ? 'Assignment Pending'
          : 'Not Assigned';
      const pickupReference = sellerPickup?._id || orderObj._id;

      orderObj.pickupId = pickupReference?.toString() || '';
      orderObj.orderId = orderObj._id?.toString() || '';
      orderObj.customer = {
        name: shippingAddress.name?.trim() || customer.name?.trim() || '',
        phone: shippingAddress.phone?.trim() || customer.phone?.trim() || '',
        address: shippingAddress.address || '',
        city: shippingAddress.city || '',
        state: shippingAddress.state || '',
        pincode: shippingAddress.pincode || ''
      };
      orderObj.address = [
        orderObj.customer.address,
        orderObj.customer.city,
        orderObj.customer.state,
        orderObj.customer.pincode
      ].filter(Boolean).join(', ');
      orderObj.driver = driver;
      orderObj.assignmentStatus = assignmentStatus;
      orderObj.scheduledDate = sellerPickup?.scheduledDate ||
        sellerPickup?.pickupDate ||
        orderObj.scheduledDate ||
        orderObj.pickupDate ||
        sellerPickup?.pickedUpAt ||
        orderObj.pickedUpAt ||
        orderObj.outForDeliveryAt ||
        orderObj.deliveredAt ||
        orderObj.updatedAt ||
        orderObj.createdAt ||
        null;
      orderObj.items = items;
      orderObj.subtotal = subtotal;
      orderObj.taxAmount = taxAmount;
      orderObj.totalAmount = totalAmount;

      return orderObj;
    }).filter(Boolean);

    res.json(modifiedOrders);
  } catch (error) {
    console.error('Seller pickups fetch error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/sellers/:id/verify
// @desc    Verify/Approve a seller (Admin)
router.put('/:id/verify', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  if (req.user?.role === 'seller') {
    return res.status(403).json({ message: 'Sellers cannot verify accounts.' });
  }
  const { isVerified, status, creditDays } = req.body;
  try {
    const { Seller: SellerModel } = getModels(req);
    const seller = await SellerModel.findById(req.params.id);
    if (!seller) return res.status(404).json({ message: 'Seller not found' });

    if (isVerified !== undefined) seller.isVerified = isVerified;
    if (status) seller.status = status;
    if (creditDays !== undefined) seller.creditDays = creditDays;

    const updatedSeller = await seller.save();
    res.json(updatedSeller);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/sellers/:id
// @desc    Update a seller's details (Admin)
router.put('/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  if (req.user?.role === 'seller') {
    return res.status(403).json({ message: 'Sellers are not authorized to edit seller accounts.' });
  }
  const { 
    name, email, phone, password, businessName, businessAddress, 
    gstNumber, panNumber, branchName, accountHolderName, accountNumber, ifscCode,
    creditDays, status, isVerified, b2b, b2c,
    isProductVisible, pickupLocation,
    locationId, locationName, dbName, locationIds, locations: submittedLocations
  } = req.body;

  let confirmedPickupLocation;
  if (pickupLocation !== undefined) {
    const admin = req.admin;
    const canManageSellers = admin && (
      admin.role === 'super_admin' || admin.role === 'manager' || admin.permissions?.includes('manage_sellers')
    );
    if (!canManageSellers) {
      return res.status(403).json({ message: 'You are not authorized to change seller pickup locations.' });
    }

    const address = typeof pickupLocation?.address === 'string' ? pickupLocation.address.trim() : '';
    if (!address || !hasPickupCoordinates(pickupLocation)) {
      return res.status(400).json({ message: 'A pickup address and valid latitude and longitude are required.' });
    }
    confirmedPickupLocation = { address, lat: pickupLocation.lat, lng: pickupLocation.lng };
  }

  try {
    const mongoose = require('mongoose');
    const sellerIdStr = req.params.id;
    const sellerObjId = mongoose.Types.ObjectId.isValid(sellerIdStr) ? new mongoose.Types.ObjectId(sellerIdStr) : null;

    const allConns = req.globalAdmin ? await getAllDbConnections(req) : [req.db];
    let seller = null;
    let PrimarySellerModel = null;
    let targetConn = null;

    // 1. First check currently scoped model from req
    const { Seller: ScopedSeller } = getModels(req);
    try {
      seller = await ScopedSeller.findById(sellerIdStr);
      if (seller) {
        PrimarySellerModel = ScopedSeller;
        targetConn = ScopedSeller.db;
      }
    } catch (e) {}

    // 2. If not found in scoped model, search across all cluster databases
    if (!seller) {
      for (const conn of allConns) {
        try {
          const Model = conn.models.Seller || conn.model('Seller', require('../models/Seller').schema);
          const found = await Model.findById(sellerIdStr);
          if (found) {
            seller = found;
            PrimarySellerModel = Model;
            targetConn = conn;
            break;
          }
        } catch (e) {}
      }
    }

    if (!seller) return res.status(404).json({ message: 'Seller not found' });

    // Check if email is updated and is unique in primary database
    if (email && email !== seller.email && PrimarySellerModel) {
      const emailExists = await PrimarySellerModel.findOne({ email });
      if (emailExists) return res.status(400).json({ message: 'Another seller already exists with this email' });
      seller.email = email;
    }

    if (name !== undefined) seller.name = name;
    if (phone !== undefined) seller.phone = phone;
    if (password) seller.password = password; // pre-save hook handles hashing
    if (businessName !== undefined) {
      seller.businessName = businessName;
      seller.storeName = businessName;
    }
    if (businessAddress !== undefined) seller.businessAddress = businessAddress;
    if (confirmedPickupLocation) seller.pickupLocation = confirmedPickupLocation;
    if (gstNumber !== undefined) seller.gstNumber = gstNumber;
    if (panNumber !== undefined) seller.panNumber = panNumber;
    if (branchName !== undefined) seller.branchName = String(branchName).trim();
    if (accountHolderName !== undefined) seller.accountHolderName = String(accountHolderName).trim();
    if (accountNumber !== undefined) seller.accountNumber = String(accountNumber).trim();
    if (ifscCode !== undefined) seller.ifscCode = String(ifscCode).trim().toUpperCase();
    if (creditDays !== undefined) seller.creditDays = Number(creditDays) || 0;
    if (status !== undefined) seller.status = status;
    if (isVerified !== undefined) seller.isVerified = isVerified;
    if (b2b !== undefined) seller.b2b = b2b;
    if (b2c !== undefined) seller.b2c = b2c;
    
    let isVis = undefined;
    if (isProductVisible !== undefined) {
      isVis = Boolean(isProductVisible);
      seller.isProductVisible = isVis;
    }

    // Save seller model
    await seller.save();

    // Resolve updated assigned locations if provided in edit payload
    const requestedLocInputs = [];
    if (Array.isArray(locationIds) && locationIds.length > 0) {
      requestedLocInputs.push(...locationIds);
    }
    if (Array.isArray(submittedLocations) && submittedLocations.length > 0) {
      submittedLocations.forEach((loc) => {
        requestedLocInputs.push(loc?.locationId || loc?._id || loc?.dbName || loc);
      });
    }
    if (requestedLocInputs.length === 0 && (locationId || dbName)) {
      requestedLocInputs.push(locationId || dbName);
    }

    const resolvedTargetMap = new Map();
    for (const input of requestedLocInputs) {
      const resolved = await resolveLocationTarget(input);
      if (resolved && !resolvedTargetMap.has(resolved.dbName)) {
        resolvedTargetMap.set(resolved.dbName, resolved);
      }
    }
    const updatedTargetLocations = Array.from(resolvedTargetMap.values());
    if (requestedLocInputs.length && !updatedTargetLocations.length) return res.status(400).json({ message: 'Invalid location' });
    if (!req.globalAdmin && (targetConn?.name !== req.dbName || updatedTargetLocations.some(loc => loc.locationId !== req.locationId))) {
      return res.status(403).json({ message: 'Invalid seller location' });
    }
    const hasLocationAssignmentUpdate = req.globalAdmin && updatedTargetLocations.length > 0;
    const assignedLocationsPayload = updatedTargetLocations.map((l) => ({
      locationId: l.locationId,
      locationName: l.locationName,
      dbName: l.dbName
    }));

    // Define product matching criteria precisely:
    // 1. By sellerId (ObjectId and String)
    // 2. By nested seller._id (ObjectId and String)
    // 3. By seller (ObjectId and String)
    // 4. By sellerName matching businessName, storeName, or name (excluding generic fallback 'Zudo Official')
    const prodQuery = {
      $or: [
        { sellerId: sellerIdStr },
        ...(sellerObjId ? [{ sellerId: sellerObjId }] : []),
        { 'seller._id': sellerIdStr },
        ...(sellerObjId ? [{ 'seller._id': sellerObjId }] : []),
        { seller: sellerIdStr },
        ...(sellerObjId ? [{ seller: sellerObjId }] : [])
      ]
    };

    const businessNameToMatch = (seller.businessName || seller.storeName || '').trim();
    if (businessNameToMatch && businessNameToMatch !== 'Zudo Official' && businessNameToMatch.length > 1) {
      prodQuery.$or.push({ sellerName: businessNameToMatch });
    }
    const sellerNameToMatch = (seller.name || '').trim();
    if (sellerNameToMatch && sellerNameToMatch !== 'Zudo Official' && sellerNameToMatch !== businessNameToMatch && sellerNameToMatch.length > 1) {
      prodQuery.$or.push({ sellerName: sellerNameToMatch });
    }

    const sellerUpdateFields = {};
    if (name !== undefined) sellerUpdateFields.name = name;
    if (phone !== undefined) sellerUpdateFields.phone = phone;
    if (businessName !== undefined) {
      sellerUpdateFields.businessName = businessName;
      sellerUpdateFields.storeName = businessName;
    }
    if (businessAddress !== undefined) sellerUpdateFields.businessAddress = businessAddress;
    if (gstNumber !== undefined) sellerUpdateFields.gstNumber = gstNumber;
    if (panNumber !== undefined) sellerUpdateFields.panNumber = panNumber;
    if (branchName !== undefined) sellerUpdateFields.branchName = String(branchName).trim();
    if (accountHolderName !== undefined) sellerUpdateFields.accountHolderName = String(accountHolderName).trim();
    if (accountNumber !== undefined) sellerUpdateFields.accountNumber = String(accountNumber).trim();
    if (ifscCode !== undefined) sellerUpdateFields.ifscCode = String(ifscCode).trim().toUpperCase();
    if (creditDays !== undefined) sellerUpdateFields.creditDays = Number(creditDays) || 0;
    if (status !== undefined) sellerUpdateFields.status = status;
    if (isVerified !== undefined) sellerUpdateFields.isVerified = isVerified;
    if (b2b !== undefined) sellerUpdateFields.b2b = b2b;
    if (b2c !== undefined) sellerUpdateFields.b2c = b2c;
    if (isVis !== undefined) sellerUpdateFields.isProductVisible = isVis;
    if (password) sellerUpdateFields.password = seller.password;
    if (confirmedPickupLocation) sellerUpdateFields.pickupLocation = confirmedPickupLocation;
    if (hasLocationAssignmentUpdate) {
      sellerUpdateFields.assignedLocations = assignedLocationsPayload;
      sellerUpdateFields.locationId = updatedTargetLocations[0].locationId;
      sellerUpdateFields.locationName = updatedTargetLocations[0].locationName;
      sellerUpdateFields.dbName = updatedTargetLocations[0].dbName;
    }

    // Sync target locations when assigned locations were edited (upsert new branches, remove deselected ones)
    const activeBranchDbNames = new Set();
    if (hasLocationAssignmentUpdate) {
      const { connectDBByLocation, getCentralConn } = require('../utils/db_manager');
      const { resolveLocationDbName } = require('../utils/aggregator');
      try {
        const centralConn = await getCentralConn();
        const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
        const allLocs = await CentralLocation.find().lean();
        allLocs.forEach(l => {
          const resolvedName = resolveLocationDbName(l);
          if (resolvedName) activeBranchDbNames.add(resolvedName);
        });
      } catch (locErr) {
        console.error('Error loading active branch DB names:', locErr.message);
      }

      const savedPlain = seller.toObject ? seller.toObject() : { ...seller };
      const keptDbNames = new Set();
      let primaryAssignedConn = null;

      for (const loc of updatedTargetLocations) {
        try {
          const tenantConn = await connectDBByLocation(loc.locationId, loc.dbName);
          if (tenantConn?.name) {
            keptDbNames.add(tenantConn.name);
            activeBranchDbNames.add(tenantConn.name);
          }
          if (!primaryAssignedConn) primaryAssignedConn = tenantConn;

          const existingInBranch = await tenantConn.collection('sellers').findOne({
            $or: [{ _id: sellerIdStr }, ...(sellerObjId ? [{ _id: sellerObjId }] : [])]
          });

          const branchFields = {
            ...sellerUpdateFields,
            locationId: loc.locationId,
            locationName: loc.locationName,
            dbName: loc.dbName,
            assignedLocations: assignedLocationsPayload
          };

          if (existingInBranch) {
            await tenantConn.collection('sellers').updateMany(
              { $or: [{ _id: sellerIdStr }, ...(sellerObjId ? [{ _id: sellerObjId }] : [])] },
              { $set: branchFields }
            );
          } else {
            const { locationId: _oldLocId, locationName: _oldLocName, dbName: _oldDbName, ...restSeller } = savedPlain;
            await tenantConn.collection('sellers').insertOne({
              ...restSeller,
              ...branchFields,
              _id: sellerObjId || seller._id,
              updatedAt: new Date()
            });
          }
        } catch (locSyncErr) {
          console.error(`Error syncing seller to target location DB (${loc.dbName}):`, locSyncErr.message);
        }
      }

      if (primaryAssignedConn) {
        targetConn = primaryAssignedConn;
      }

      // Remove stale seller copies from unselected branch DBs (including default DB when it is a branch DB)
      for (const conn of allConns) {
        if (!conn || conn.name === 'zudo-central' || keptDbNames.has(conn.name)) continue;
        if (conn.name === mongoose.connection.name && !activeBranchDbNames.has(conn.name)) continue;
        try {
          await conn.collection('sellers').deleteMany({
            $or: [{ _id: sellerIdStr }, ...(sellerObjId ? [{ _id: sellerObjId }] : [])]
          });
        } catch (delErr) {
          console.error(`Error removing seller from unselected DB (${conn.name}):`, delErr.message);
        }
      }
    }

    for (const conn of allConns) {
      if (!req.globalAdmin && conn.name !== req.dbName) continue;
      try {
        const fields = confirmedPickupLocation && conn.name !== targetConn?.name
          ? { ...sellerUpdateFields, pickupLocation: confirmedPickupLocation }
          : sellerUpdateFields;
        if (hasLocationAssignmentUpdate && (activeBranchDbNames.has(conn.name) || conn.name !== mongoose.connection.name)) {
          // Branch DBs were already synced/pruned above with their own locationId/dbName; only sync product visibility below
        } else if (Object.keys(fields).length > 0) {
          await conn.collection('sellers').updateMany(
            { $or: [{ _id: sellerIdStr }, ...(sellerObjId ? [{ _id: sellerObjId }] : [])] },
            { $set: fields }
          );
        }

        if (isVis !== undefined) {
          const pRes = await conn.collection('products').updateMany(
            prodQuery,
            { $set: { isProductVisible: isVis } }
          );
          if (pRes.modifiedCount > 0) {
            console.log(`[Product Visibility Sync] Updated ${pRes.modifiedCount} products in ${conn.name} to isProductVisible: ${isVis}`);
          }
        }
      } catch (cErr) {
        console.error(`Error syncing seller to DB (${conn.name}):`, cErr.message);
      }
    }

    // Explicitly verify the saved database record directly from MongoDB Atlas
    const verifyDb = targetConn || mongoose.connection;
    const verifiedSeller = await verifyDb.collection('sellers').findOne({
      $or: [{ _id: sellerIdStr }, ...(sellerObjId ? [{ _id: sellerObjId }] : [])]
    });

    if (!verifiedSeller) {
      return res.status(500).json({ message: 'Verification error: Updated seller not found in database.' });
    }

    if (isVis !== undefined && verifiedSeller.isProductVisible !== isVis) {
      return res.status(500).json({ 
        message: `Database synchronization error: Seller isProductVisible failed to update in database. Expected ${isVis}, found ${verifiedSeller.isProductVisible}.`,
        expected: isVis,
        actual: verifiedSeller.isProductVisible
      });
    }

    if (confirmedPickupLocation) {
      const { address, lat, lng } = verifiedSeller.pickupLocation || {};
      if (address !== confirmedPickupLocation.address || lat !== confirmedPickupLocation.lat || lng !== confirmedPickupLocation.lng) {
        return res.status(500).json({ message: 'Database verification failed for the seller pickup location.' });
      }
    }

    // Broadcast real-time change via Socket.io
    try {
      const { getIO } = require('../utils/socket');
      const io = getIO();
      if (io) {
        io.emit('data_updated', { model: 'Seller', operation: 'update', timestamp: new Date() });
        if (isVis !== undefined) {
          io.emit('data_updated', { model: 'Product', operation: 'update', timestamp: new Date() });
        }
      }
    } catch (sErr) {}

    const returnedSeller = { ...verifiedSeller };
    delete returnedSeller.password;
    res.json(returnedSeller);
  } catch (error) {
    console.error('Error updating seller:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/sellers/returns
// @desc    Get returns for this seller
router.get('/returns', protect, async (req, res) => {
  try {
    const sellerId = req.user._id;
    const sellerIdStr = sellerId.toString();
    const { Product: ProductModel, Order: OrderModel } = getModels(req);

    // 1. Find all products belonging to this seller (try both ObjectId and string)
    const sellerProducts = await ProductModel.find({ 
      $or: [
        { sellerId: sellerId },
        { sellerId: sellerIdStr },
        { seller: sellerId }
      ]
    }).select('_id sellerPrice sellerB2bPrice basePrice normalPrice').lean();

    console.log(`[Seller Returns] sellerId=${sellerIdStr}, products found=${sellerProducts.length}`);

    const productIds = sellerProducts.map(p => p._id);
    const productIdsStr = productIds.map(id => id.toString());
    const productMap = new Map(sellerProducts.map(p => [p._id.toString(), p]));

    // 2. Find orders with return requests — search by:
    //    a) Item productId matching seller's products
    //    b) OR item.seller.sellerId matching this seller directly
    const RETURN_STATUSES = ['Return Requested', 'Return Approved', 'Return Rejected', 'Picked Up from Customer', 'Returned to Seller'];

    const orQuery = [
      {
        'items': {
          $elemMatch: {
            returnStatus: { $in: RETURN_STATUSES }
          }
        },
        ...(productIds.length > 0 ? {
          'items.productId': { $in: productIds }
        } : {})
      }
    ];

    // Also match by seller ID embedded in order items
    orQuery.push({
      'items': {
        $elemMatch: {
          'seller.sellerId': sellerId,
          returnStatus: { $in: RETURN_STATUSES }
        }
      }
    });

    const orders = await OrderModel.find({
      placedBySalesAssociate: { $ne: true },
      salesAssociateId: null,
      $or: orQuery
    })
      .populate('userId', 'name email phone bankDetails')
      .sort({ updatedAt: -1 })
      .lean();

    console.log(`[Seller Returns] orders with returns found=${orders.length}`);

    // Filter order items to only show returned items belonging to this seller
    const filteredOrders = orders
      .map(order => {
        order.items = order.items
          .filter(item => {
            if (!item.returnStatus || item.returnStatus === 'None') return false;
            if (!RETURN_STATUSES.includes(item.returnStatus)) return false;

            // Match by productId OR by seller.sellerId embedded in item
            const itemProductIdStr = item.productId ? item.productId.toString() : '';
            const itemSellerIdStr = item.seller?.sellerId ? item.seller.sellerId.toString() : '';

            return productIdsStr.includes(itemProductIdStr) || itemSellerIdStr === sellerIdStr;
          })
          .map(item => {
            const prod = item.productId ? productMap.get(item.productId.toString()) : null;
            const sellerUnitPrice = item.sellerPrice ?? item.sellerB2bPrice ?? item.basePrice ?? item.normalPrice
              ?? prod?.sellerPrice ?? prod?.sellerB2bPrice ?? prod?.basePrice ?? prod?.normalPrice ?? item.price ?? 0;
            return {
              ...item,
              sellerPrice: Number(sellerUnitPrice) || 0
            };
          });
        // Expose only this seller's handover info, never customer return OTP or other sellers' OTPs
        const myReturnPickup = Array.isArray(order.sellerReturnPickups)
          ? order.sellerReturnPickups.find(sp => sp.sellerId && sp.sellerId.toString() === sellerIdStr) || null
          : null;
        delete order.returnCustomerOtp;
        delete order.returnCustomerOtpExpiresAt;
        delete order.returnCustomerOtpAttempts;
        order.sellerReturnPickups = myReturnPickup ? [myReturnPickup] : [];
        order.sellerReturnPickup = myReturnPickup;
        return order;
      })
      .filter(order => order.items.length > 0); // Remove orders with no matching items

    res.json(filteredOrders);
  } catch (error) {
    console.error('Seller returns fetch error:', error);
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/sellers/:id
// @desc    Delete a seller (Admin)
router.delete('/:id', protect, async (req, res) => {
  if (!req.admin || req.admin.role === 'sales') return res.status(403).json({ message: 'Admin required' });
  try {
    const mongoose = require('mongoose');
    const sellerIdStr = req.params.id;
    const sellerObjId = mongoose.Types.ObjectId.isValid(sellerIdStr) ? new mongoose.Types.ObjectId(sellerIdStr) : null;
    const allConns = req.globalAdmin ? await getAllDbConnections() : [req.db];
    for (const conn of allConns) {
      try {
        await conn.collection('sellers').deleteMany(
          { $or: [{ _id: sellerIdStr }, ...(sellerObjId ? [{ _id: sellerObjId }] : [])] }
        );
      } catch (e) {}
    }
    res.json({ message: 'Seller account deleted successfully!' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
