const mongoose = require('mongoose');
const { connectDBByLocation, getCentralConn } = require('./db_manager');

const resolveLocationDbName = (loc) => {
  if (!loc) return null;
  const cityClean = String(loc.city || '').trim().toLowerCase().replace(/\s+/g, '-');
  let dbName = loc.dbName
    || (loc.name && String(loc.name).toLowerCase().startsWith('zudo-') ? String(loc.name).toLowerCase() : null)
    || (cityClean ? `zudo-${cityClean}` : null);
  if (dbName === 'zudo-bangalore') dbName = 'zudo-bengaluru';
  return dbName;
};

const SCHEMAS = {
  Product: require('../models/Product').schema,
  Order: require('../models/Order').schema,
  Category: require('../models/Category').schema,
  SubCategory: require('../models/SubCategory').schema,
  Seller: require('../models/Seller').schema,
  Driver: require('../models/Driver').schema,
  User: require('../models/User').schema,
  Admin: require('../models/Admin').schema,
  Sales: require('../models/Sales').schema,
  CashCollector: require('../models/CashCollector').schema,
  Location: require('../models/Location').schema,
  SellerPayment: require('../models/SellerPayment').schema,
  PaymentAuditLog: require('../models/PaymentAuditLog').schema,
  SellerInvoice: require('../models/SellerInvoice').schema,
  Review: require('../models/Review').schema,
  DeliverySlot: require('../models/DeliverySlot').schema,
  Commission: require('../models/Commission').schema,
  Deposit: require('../models/Deposit').schema,
  Attendance: require('../models/Attendance').schema,
  Banner: require('../models/Banner').schema,
  PopupAd: require('../models/PopupAd').schema,
  Notification: require('../models/Notification').schema,
  Feed: require('../models/Feed').schema,
};

const ensureModelsOnConnection = (connection) => {
  Object.keys(SCHEMAS).forEach((name) => {
    if (!connection.models[name]) {
      connection.model(name, SCHEMAS[name]);
    }
  });
};

const runQueryOnConnection = async (connection, modelName, query, populate, select, sort) => {
  ensureModelsOnConnection(connection);
  const Model = connection.models[modelName];
  if (!Model) return [];

  let mongooseQuery = Model.find(query);
  if (populate) {
    if (Array.isArray(populate)) {
      populate.forEach(p => {
        mongooseQuery = mongooseQuery.populate(p);
      });
    } else {
      mongooseQuery = mongooseQuery.populate(populate);
    }
  }
  if (select) {
    mongooseQuery = mongooseQuery.select(select);
  }
  if (sort) {
    mongooseQuery = mongooseQuery.sort(sort);
  }
  return mongooseQuery.lean();
};

const executeCrossTenantQuery = async (modelName, query = {}, populate = [], select = '', sort = null) => {
  try {
    const central = await getCentralConn();
    const CentralLocation = central.models.Location || central.model('Location', require('../models/Location').schema);
    const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();

    if (!SCHEMAS[modelName]) {
      throw new Error(`Schema not found for model: ${modelName}`);
    }

    const queriedDbNames = new Set();
    const aggregationPromises = (locations || []).map(async (loc) => {
      try {
        const locationId = loc._id.toString();
        const dbName = resolveLocationDbName(loc);
        const connection = await connectDBByLocation(locationId, dbName);
        if (connection?.name) queriedDbNames.add(connection.name);

        const items = await runQueryOnConnection(connection, modelName, query, populate, select, sort);

        // Enrich items with location info
        return items.map(item => ({
          ...item,
          locationId: loc._id,
          locationName: loc.city,
          location: {
            _id: loc._id,
            city: loc.city,
            name: loc.name || dbName,
            state: loc.state
          }
        }));
      } catch (err) {
        console.error(`[Aggregator] Error querying ${modelName} from ${loc.city}:`, err.message);
        return [];
      }
    });

    const tenantResults = await Promise.all(aggregationPromises);
    let flattened = [];
    const seenById = new Map();

    const addUnique = (item) => {
      const idKey = item?._id ? String(item._id) : null;
      const locInfo = item?.location || (item?.locationId
        ? { _id: item.locationId, city: item.locationName || '', name: item.locationName || '', state: '' }
        : null);

      if (idKey && seenById.has(idKey)) {
        const existing = seenById.get(idKey);
        if (locInfo && locInfo._id) {
          if (!Array.isArray(existing.locations)) {
            existing.locations = existing.location ? [existing.location] : [];
          }
          if (!existing.locations.some(l => String(l._id) === String(locInfo._id))) {
            existing.locations.push(locInfo);
          }
          existing.branchNames = existing.locations.map(l => l.city).filter(Boolean);
        }
        return;
      }

      const normalizedItem = {
        ...item,
        locations: locInfo && locInfo._id ? [locInfo] : (Array.isArray(item.locations) ? item.locations : []),
        branchNames: locInfo?.city ? [locInfo.city] : (Array.isArray(item.branchNames) ? item.branchNames : [])
      };

      if (idKey) {
        seenById.set(idKey, normalizedItem);
      }
      flattened.push(normalizedItem);
    };

    tenantResults.flat().forEach(addUnique);

    // Also include documents from the primary/default mongoose connection (e.g. Global/legacy docs)
    if (mongoose.connection?.readyState === 1 && !queriedDbNames.has(mongoose.connection.name)) {
      try {
        const defaultItems = await runQueryOnConnection(mongoose.connection, modelName, query, populate, select, sort);
        const locById = new Map((locations || []).map(l => [String(l._id), l]));
        defaultItems.forEach((item) => {
          const matchedLoc = item.locationId ? locById.get(String(item.locationId)) : null;
          addUnique({
            ...item,
            locationId: item.locationId || null,
            locationName: matchedLoc?.city || item.locationName || 'Global',
            location: item.location || (matchedLoc
              ? { _id: matchedLoc._id, city: matchedLoc.city, name: matchedLoc.name || resolveLocationDbName(matchedLoc), state: matchedLoc.state }
              : { _id: null, city: 'Global', name: mongoose.connection.name || 'global', state: '' })
          });
        });
      } catch (defaultErr) {
        console.error(`[Aggregator] Error querying ${modelName} from default connection:`, defaultErr.message);
      }
    }

    // Perform sorting in memory if sort is specified
    if (sort) {
      const keys = Object.keys(sort);
      if (keys.length > 0) {
        const key = keys[0];
        const direction = sort[key]; // 1 or -1 or 'asc' or 'desc'
        flattened.sort((a, b) => {
          let valA = a[key];
          let valB = b[key];

          // Handle date comparisons
          if (valA instanceof Date) valA = valA.getTime();
          if (valB instanceof Date) valB = valB.getTime();

          if (valA < valB) return direction === -1 || direction === 'desc' ? 1 : -1;
          if (valA > valB) return direction === -1 || direction === 'desc' ? -1 : 1;
          return 0;
        });
      }
    }

    return flattened;
  } catch (error) {
    console.error(`[Aggregator] Global aggregation failed for ${modelName}:`, error);
    throw error;
  }
};

/**
 * Aggregates data from all active tenant databases (and default global connection if not already queried)
 * @param {string} modelName - e.g. 'Product', 'Order', 'Category', 'Seller', 'Driver', 'User', 'SubCategory'
 * @param {Object} req - Express request
 * @param {Object} query - Mongoose find query
 * @param {Array|string} populate - Mongoose populate arguments
 * @param {string} select - Mongoose select fields
 * @param {Object} sort - Mongoose sort argument
 * @returns {Promise<Array>}
 */
const aggregateGET = async (modelName, req, query = {}, populate = [], select = '', sort = null) => {
  if (!req?.globalAdmin) throw new Error('Global administrator required');
  return executeCrossTenantQuery(modelName, query, populate, select, sort);
};

/**
 * Strictly scoped cross-branch lookup for an authenticated sales associate's own assigned B2B records.
 * Forces `salesAssociateId: req.user._id` so sales users can never access unassigned or other reps' records.
 */
const aggregateForSalesAssociate = async (modelName, req, query = {}, populate = [], select = '', sort = null) => {
  if (req?.user?.role !== 'sales' || !req?.user?._id) {
    throw new Error('Sales associate access required');
  }
  if (!['User', 'Order'].includes(modelName)) {
    throw new Error(`Model ${modelName} is not permitted for sales cross-branch lookup`);
  }
  const scopedQuery = {
    ...query,
    ...(modelName === 'User' ? { role: 'b2b' } : {}),
    salesAssociateId: req.user._id
  };
  return executeCrossTenantQuery(modelName, scopedQuery, populate, select, sort);
};

/**
 * Find a single document by ID across active branch DBs and default DB (used in Global mode mutations/lookups)
 */
const findDocAcrossTenants = async (modelName, id, req = null, condition = {}) => {
  if (!id || !mongoose.Types.ObjectId.isValid(id) || !SCHEMAS[modelName]) {
    return null;
  }
  const filter = { _id: id, ...condition };

  // 1. Check current request DB first if present
  if (req?.db) {
    try {
      ensureModelsOnConnection(req.db);
      const CurrentModel = req.db.models[modelName];
      const doc = await CurrentModel.findOne(filter);
      if (doc) return { doc, Model: CurrentModel, conn: req.db, location: null };
    } catch (e) {}
  }

  // 2. Check default mongoose connection
  if (mongoose.connection?.readyState === 1) {
    try {
      ensureModelsOnConnection(mongoose.connection);
      const DefaultModel = mongoose.connection.models[modelName];
      const doc = await DefaultModel.findOne(filter);
      if (doc) return { doc, Model: DefaultModel, conn: mongoose.connection, location: null };
    } catch (e) {}
  }

  // 3. Check all active branch tenant databases
  try {
    const central = await getCentralConn();
    const CentralLocation = central.models.Location || central.model('Location', require('../models/Location').schema);
    const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();
    for (const loc of locations) {
      try {
        const dbName = resolveLocationDbName(loc);
        const conn = await connectDBByLocation(loc._id.toString(), dbName);
        ensureModelsOnConnection(conn);
        const TenantModel = conn.models[modelName];
        const doc = await TenantModel.findOne(filter);
        if (doc) return { doc, Model: TenantModel, conn, location: loc };
      } catch (e) {}
    }
  } catch (err) {
    console.error(`[Aggregator] findDocAcrossTenants failed for ${modelName}:`, err.message);
  }

  return null;
};

/**
 * Resolve a location input (ObjectId, dbName, name, or city) against central active locations
 * and return { location, locationId, dbName, conn }.
 */
const resolveLocationContext = async (locationInput) => {
  if (!locationInput) return null;
  const raw = String(locationInput).trim();
  const normalized = raw.toLowerCase();
  if (!normalized || ['global', 'null', 'undefined', 'all'].includes(normalized)) {
    return null;
  }

  const central = await getCentralConn();
  const CentralLocation = central.models.Location || central.model('Location', require('../models/Location').schema);
  const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();

  const alias = normalized === 'bengaluru' || normalized === 'zudo-bengaluru'
    ? 'zudo-bengaluru'
    : (normalized === 'bangalore' || normalized === 'zudo-bangalore' ? 'zudo-bengaluru' : normalized);

  let matchedLoc = null;
  if (mongoose.Types.ObjectId.isValid(raw) && raw.length === 24) {
    matchedLoc = locations.find(l => String(l._id) === raw) || null;
  }
  if (!matchedLoc) {
    matchedLoc = locations.find((l) => {
      const locDb = resolveLocationDbName(l);
      const cityLower = String(l.city || '').trim().toLowerCase();
      const citySlug = cityLower.replace(/\s+/g, '-');
      const nameLower = String(l.name || '').trim().toLowerCase();
      const rawDbLower = String(l.dbName || '').trim().toLowerCase();
      return (
        locDb === normalized ||
        locDb === alias ||
        rawDbLower === normalized ||
        nameLower === normalized ||
        cityLower === normalized ||
        citySlug === normalized ||
        `zudo-${citySlug}` === alias
      );
    }) || null;
  }

  if (!matchedLoc) return null;
  const dbName = resolveLocationDbName(matchedLoc);
  const conn = await connectDBByLocation(matchedLoc._id.toString(), dbName);
  return {
    location: matchedLoc,
    locationId: String(matchedLoc._id),
    dbName,
    conn
  };
};

/**
 * Load active registered pincodes strictly for a specific location connection.
 * Falls back to Location.pincode CSV only if the tenant Pincode collection has no records.
 */
const getActivePincodesForLocation = async (conn, locationDoc = null) => {
  if (!conn || !locationDoc?._id) return { pincodes: [], codeSet: new Set() };
  const PincodeSchema = require('../models/Pincode').schema;
  const PincodeModel = conn.models.Pincode || conn.model('Pincode', PincodeSchema);

  const activeDocs = await PincodeModel.find({ isActive: true, locationId: locationDoc._id }).lean();
  const pincodes = [];
  const codeSet = new Set();

  for (const pc of activeDocs) {
    const code = String(pc.code || '').trim();
    if (/^\d{6}$/.test(code) && !codeSet.has(code)) {
      codeSet.add(code);
      pincodes.push({ ...pc, code });
    }
  }

  if (pincodes.length === 0) {
    const totalCount = await PincodeModel.countDocuments();
    if (totalCount === 0 && locationDoc?.pincode) {
      const fallbackCodes = String(locationDoc.pincode).split(',').map(s => s.trim()).filter(Boolean);
      for (const code of fallbackCodes) {
        if (/^\d{6}$/.test(code) && !codeSet.has(code)) {
          codeSet.add(code);
          pincodes.push({ code, locationId: locationDoc._id, isActive: true });
        }
      }
    }
  }

  return { pincodes, codeSet };
};

module.exports = {
  aggregateGET,
  aggregateForSalesAssociate,
  getCentralConn,
  resolveLocationDbName,
  findDocAcrossTenants,
  resolveLocationContext,
  getActivePincodesForLocation
};
