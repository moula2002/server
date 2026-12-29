const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const mongoose = require('mongoose');

const getModels = (req) => req.models || {
  Commission: require('../models/Commission'),
  Category: require('../models/Category')
};

const ensuredCommissionDbKeys = new Set();

/**
 * Ensures category-scoped unique indexes ({ locationId, categoryId, unit, pincode }) on the tenant DB
 * so the same pincode can be configured independently across multiple categories while preventing duplicates
 * within the same category, unit, pincode, and location. Also drops stale legacy unique indexes and
 * backfills missing locationId on legacy commission records.
 */
async function ensureCategoryScopedCommissionIndexes(CommissionModel, locationDoc = null) {
  const collection = CommissionModel?.collection;
  const dbName = CommissionModel?.db?.name || 'default';
  const locIdStr = locationDoc?._id ? String(locationDoc._id) : '';
  const cacheKey = `${dbName}::${locIdStr}`;
  if (!collection || ensuredCommissionDbKeys.has(cacheKey)) return;

  try {
    const indexes = await collection.indexes().catch(() => []);
    const desiredKeys = ['locationId', 'categoryId', 'unit', 'pincode'];

    for (const idx of indexes) {
      if (!idx || idx.name === '_id_' || !idx.unique) continue;
      const keyFields = Object.keys(idx.key || {});
      const isExactDesired =
        keyFields.length === desiredKeys.length &&
        desiredKeys.every((k, i) => keyFields[i] === k && idx.key[k] === 1);

      if (!isExactDesired) {
        await collection.dropIndex(idx.name).catch((dropErr) => {
          console.warn(`Unable to drop legacy commission index ${idx.name} in ${dbName}:`, dropErr.message);
        });
      }
    }

    await collection.createIndex(
      { locationId: 1, categoryId: 1, unit: 1, pincode: 1 },
      { unique: true, background: true }
    );

    if (locationDoc?._id) {
      const legacyDocs = await collection.find({
        $or: [{ locationId: null }, { locationId: { $exists: false } }]
      }).toArray();

      for (const doc of legacyDocs) {
        const duplicateWithLoc = await collection.findOne({
          _id: { $ne: doc._id },
          locationId: locationDoc._id,
          categoryId: doc.categoryId,
          unit: doc.unit,
          pincode: doc.pincode
        });
        if (!duplicateWithLoc) {
          await collection.updateOne(
            { _id: doc._id },
            {
              $set: {
                locationId: locationDoc._id,
                locationName: doc.locationName || locationDoc.city
              }
            }
          );
        }
      }
    }

    ensuredCommissionDbKeys.add(cacheKey);
  } catch (err) {
    console.warn(`ensureCategoryScopedCommissionIndexes warning (${dbName}):`, err.message);
  }
}

// @route   GET /api/commissions
// @desc    Get commissions (strictly isolated by location + optional pincode when provided)
router.get('/', protect, async (req, res) => {
  try {
    const {
      aggregateGET,
      resolveLocationContext
    } = require('../utils/aggregator');

    const requestedLoc = req.locationId || (req.globalAdmin ? req.query.locationId : null);
    const cleanPincode = req.query.pincode !== undefined ? String(req.query.pincode || '').trim() : '';
    const rawPincodes = req.query.pincodes !== undefined ? String(req.query.pincodes || '') : '';
    const pincodeList = rawPincodes
      .split(',')
      .map(p => p.trim())
      .filter(p => p && p.toLowerCase() !== 'all');
    const filter = {};
    if (pincodeList.length > 0) {
      filter.pincode = { $in: pincodeList };
    } else if (cleanPincode && cleanPincode.toLowerCase() !== 'all') {
      filter.pincode = cleanPincode;
    }

    if (requestedLoc && !['global', 'all', 'null', 'undefined'].includes(String(requestedLoc).toLowerCase())) {
      const ctx = await resolveLocationContext(requestedLoc);
      if (!ctx) {
        return res.status(404).json({ message: 'Selected location not found or inactive' });
      }
      if (!req.globalAdmin && ctx.locationId !== req.locationId) return res.status(403).json({ message: 'Wrong branch' });
      filter.locationId = ctx.location._id;
      const CommissionModel = ctx.conn.models.Commission || ctx.conn.model('Commission', require('../models/Commission').schema);
      await ensureCategoryScopedCommissionIndexes(CommissionModel, ctx.location);
      const commissions = await CommissionModel.find(filter).lean();
      return res.json(commissions.map(c => ({
        ...c,
        locationId: c.locationId || ctx.location._id,
        locationName: c.locationName || ctx.location.city
      })));
    }

    if (!req.locationId) {
      const commissions = await aggregateGET('Commission', req, filter);
      return res.json(commissions);
    }

    const { Commission } = getModels(req);
    const commissions = await Commission.find(filter).lean();
    res.json(commissions);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});


// @route   GET /api/commissions/category/:categoryId
// @desc    Get commissions for a specific category (isolated by location + optional pincode)
router.get('/category/:categoryId', protect, async (req, res) => {
  try {
    const { categoryId } = req.params;
    if (!categoryId || !mongoose.Types.ObjectId.isValid(categoryId)) {
      return res.status(400).json({ message: 'Valid Category ID is required' });
    }
    const { aggregateGET, resolveLocationContext } = require('../utils/aggregator');
    const requestedLoc = req.locationId || (req.globalAdmin ? req.query.locationId : null);
    const cleanPincode = req.query.pincode !== undefined ? String(req.query.pincode || '').trim() : '';
    const rawPincodes = req.query.pincodes !== undefined ? String(req.query.pincodes || '') : '';
    const pincodeList = rawPincodes
      .split(',')
      .map(p => p.trim())
      .filter(p => p && p.toLowerCase() !== 'all');
    const filter = { categoryId };
    if (pincodeList.length > 0) {
      filter.pincode = { $in: pincodeList };
    } else if (cleanPincode && cleanPincode.toLowerCase() !== 'all') {
      filter.pincode = cleanPincode;
    }

    if (requestedLoc && !['global', 'all', 'null', 'undefined'].includes(String(requestedLoc).toLowerCase())) {
      const ctx = await resolveLocationContext(requestedLoc);
      if (!ctx) {
        return res.status(404).json({ message: 'Selected location not found or inactive' });
      }
      if (!req.globalAdmin && ctx.locationId !== req.locationId) return res.status(403).json({ message: 'Wrong branch' });
      filter.locationId = ctx.location._id;
      const CommissionModel = ctx.conn.models.Commission || ctx.conn.model('Commission', require('../models/Commission').schema);
      await ensureCategoryScopedCommissionIndexes(CommissionModel, ctx.location);
      const comms = await CommissionModel.find(filter).lean();
      return res.json(comms.map(c => ({
        ...c,
        locationId: c.locationId || ctx.location._id,
        locationName: c.locationName || ctx.location.city
      })));
    }

    if (!req.locationId) {
      const comms = await aggregateGET('Commission', req, filter);
      return res.json(comms);
    }
    const { Commission } = getModels(req);
    const comms = await Commission.find(filter).lean();
    res.json(comms);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/commissions/category/:categoryId
// @desc    Strict Location & Pincode scoped save/update/delete of category commissions
router.put('/category/:categoryId', protect, async (req, res) => {
  const { categoryId } = req.params;
  const { commissions, locationId: bodyLocationId, pincode: bodyPincode, pincodes: bodyPincodes } = req.body || {};

  if (!categoryId || !mongoose.Types.ObjectId.isValid(categoryId)) {
    return res.status(400).json({ message: 'Valid Category ID is required' });
  }

  try {
    const {
      resolveLocationContext,
      getActivePincodesForLocation
    } = require('../utils/aggregator');

    // Enforce branch scope if non-global header/admin is active
    const scopedLocInput = (req.locationId && !req.isGlobalAccess)
      ? req.locationId
      : (bodyLocationId || req.query.locationId || null);

    if (!scopedLocInput || ['global', 'all', 'null', 'undefined'].includes(String(scopedLocInput).toLowerCase())) {
      return res.status(400).json({ message: 'A specific Location is required to manage pincode-based commissions.' });
    }

    const ctx = await resolveLocationContext(scopedLocInput);
    if (!ctx) {
      return res.status(404).json({ message: 'Selected location not found or inactive.' });
    }

    // Prevent branch tampering if bodyLocationId differs from branch header
    if (req.locationId && !req.isGlobalAccess && bodyLocationId) {
      const bodyCtx = await resolveLocationContext(bodyLocationId);
      if (!bodyCtx || bodyCtx.locationId !== ctx.locationId) {
        return res.status(403).json({ message: 'Cannot modify commissions for another branch location.' });
      }
    }

    const CategoryModel = ctx.conn.models.Category || ctx.conn.model('Category', require('../models/Category').schema);
    const CommissionModel = ctx.conn.models.Commission || ctx.conn.model('Commission', require('../models/Commission').schema);

    await ensureCategoryScopedCommissionIndexes(CommissionModel, ctx.location);

    const categoryDoc = await CategoryModel.findById(categoryId).lean();
    if (!categoryDoc) {
      return res.status(404).json({ message: `Category not found in location "${ctx.location.city}".` });
    }

    const { codeSet } = await getActivePincodesForLocation(ctx.conn, ctx.location);
    const cleanScopePin = bodyPincode !== undefined && bodyPincode !== null ? String(bodyPincode).trim() : '';
    const rawScopePins = Array.isArray(bodyPincodes)
      ? bodyPincodes.map(p => String(p || '').trim()).filter(Boolean)
      : [];

    const scopePins = [];
    const scopePinSet = new Set();
    if (rawScopePins.length > 0) {
      for (const pin of rawScopePins) {
        if (pin.toLowerCase() === 'all' || !codeSet.has(pin)) {
          return res.status(400).json({
            message: `Pincode "${pin}" is not an active registered pincode for ${ctx.location.city}.`
          });
        }
        if (!scopePinSet.has(pin)) {
          scopePinSet.add(pin);
          scopePins.push(pin);
        }
      }
    } else if (cleanScopePin) {
      if (cleanScopePin.toLowerCase() === 'all' || !codeSet.has(cleanScopePin)) {
        return res.status(400).json({
          message: `Pincode "${cleanScopePin}" is not an active registered pincode for ${ctx.location.city}.`
        });
      }
      scopePinSet.add(cleanScopePin);
      scopePins.push(cleanScopePin);
    }

    if (!scopePins.length) return res.status(400).json({ message: 'Select an active pincode' });
    if (!Array.isArray(commissions)) {
      return res.status(400).json({ message: 'Commissions array is required.' });
    }

    const catObjId = new mongoose.Types.ObjectId(categoryId);
    const rulesToInsert = [];
    const seen = new Set();

    for (const comm of commissions) {
      if (!comm || typeof comm !== 'object') continue;
      const unit = String(comm.unit || '').trim();
      if (!unit) {
        return res.status(400).json({ message: 'Commission unit is required for every rule.' });
      }

      const pin = String(comm.pincode || (scopePins.length === 1 ? scopePins[0] : cleanScopePin) || '').trim();
      if (!pin || pin.toLowerCase() === 'all') {
        return res.status(400).json({ message: 'A specific registered pincode is required for each commission rule.' });
      }
      if (!codeSet.has(pin)) {
        return res.status(400).json({
          message: `Invalid or inactive pincode "${pin}" for location "${ctx.location.city}".`
        });
      }
      if (scopePinSet.size > 0 && !scopePinSet.has(pin)) {
        return res.status(400).json({
          message: `Rule pincode "${pin}" does not match selected pincode(s).`
        });
      }

      if (!['flat', 'percentage'].includes(comm.commissionType)) {
        return res.status(400).json({ message: `Invalid commissionType "${comm.commissionType}". Must be "flat" or "percentage".` });
      }
      const parsedVal = Number(comm.commissionValue);
      if (!Number.isFinite(parsedVal) || parsedVal < 0) {
        return res.status(400).json({ message: 'Commission value must be a non-negative number.' });
      }

      const { normalizeUnit } = require('../utils/pricing');
      const normalizedUnit = normalizeUnit(unit) || unit.toLowerCase();
      const key = `${normalizedUnit}:::${pin.toLowerCase()}`;
      if (seen.has(key)) {
        return res.status(400).json({
          message: `Duplicate pincode rule: pincode "${pin}" with unit "${normalizedUnit}" already exists in category "${categoryDoc.name}".`
        });
      }
      seen.add(key);
      rulesToInsert.push({
        categoryId: catObjId,
        unit: normalizedUnit,
        commissionType: comm.commissionType,
        commissionValue: parsedVal,
        pincode: pin,
        locationId: ctx.location._id,
        locationName: ctx.location.city
      });
    }


    const queryFilter = { locationId: ctx.location._id, categoryId: catObjId, pincode: { $in: scopePins } };
    if (rulesToInsert.length) {
      await CommissionModel.bulkWrite(rulesToInsert.map(rule => ({
        updateOne: {
          filter: { ...queryFilter, pincode: rule.pincode, unit: rule.unit },
          update: { $set: { ...rule, commissionStatus: 'Active' } },
          upsert: true
        }
      })));
    }
    await CommissionModel.deleteMany({
      ...queryFilter,
      ...(rulesToInsert.length && { $nor: rulesToInsert.map(({ unit, pincode }) => ({ unit, pincode })) })
    });

    const updated = await CommissionModel.find(queryFilter).lean();
    const scopeLabel = scopePins.length === 1
      ? ` (${scopePins[0]})`
      : (scopePins.length > 1 ? ` (${scopePins.length} pincodes)` : '');
    return res.json({
      message: `Commissions updated for ${ctx.location.city}${scopeLabel}.`,
      locationId: ctx.locationId,
      locationName: ctx.location.city,
      pincode: scopePins.length === 1 ? scopePins[0] : null,
      pincodes: scopePins,
      commissions: updated,
      updatedProducts: 0
    });
  } catch (error) {
    console.error('Error in PUT /api/commissions/category/:categoryId:', error);
    if (error?.code === 11000) {
      return res.status(400).json({
        message: 'Duplicate pincode rule already exists for this unit in this category.'
      });
    }
    res.status(500).json({ message: error.message || 'Failed to save commission rules' });
  }
});

// @route   GET /api/commissions/minimum-billing
// @desc    Get minimum billing amount config (Admin)
router.get('/minimum-billing', protect, async (req, res) => {
  try {
    if (!req.locationId) {
      // Global Access - Aggregate from all active tenant databases!
      const { getCentralConn, resolveLocationDbName } = require('../utils/aggregator');
      const centralConn = await getCentralConn();
      const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
      const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();

      const results = [];
      for (const loc of locations) {
        try {
          const { connectDBByLocation } = require('../utils/db_manager');
          const dbName = resolveLocationDbName(loc);
          const connection = await connectDBByLocation(loc._id.toString(), dbName);
          const settingB2B = await connection.db.collection('settings').findOne({ key: 'minimumBillAmountB2B' });
          const settingB2C = await connection.db.collection('settings').findOne({ key: 'minimumBillAmountB2C' });
          const settingOld = await connection.db.collection('settings').findOne({ key: 'minimumBillAmount' });
          results.push({
            locationId: loc._id,
            city: loc.city,
            minimumBillAmountB2B: settingB2B ? settingB2B.value : (settingOld ? settingOld.value : 0),
            minimumBillAmountB2C: settingB2C ? settingB2C.value : (settingOld ? settingOld.value : 0)
          });
        } catch (err) {
          console.error(`Failed to get minimum billing for ${loc.city}:`, err.message);
        }
      }
      res.json({ isGlobal: true, data: results });
    } else {
      const db = req.db || mongoose.connection;
      const settingB2B = await db.collection('settings').findOne({ key: 'minimumBillAmountB2B' });
      const settingB2C = await db.collection('settings').findOne({ key: 'minimumBillAmountB2C' });
      const settingOld = await db.collection('settings').findOne({ key: 'minimumBillAmount' });
      res.json({
        isGlobal: false,
        minimumBillAmountB2B: settingB2B ? settingB2B.value : (settingOld ? settingOld.value : 0),
        minimumBillAmountB2C: settingB2C ? settingB2C.value : (settingOld ? settingOld.value : 0)
      });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/commissions/minimum-billing
// @desc    Update minimum billing amount config (Admin)
router.put('/minimum-billing', protect, async (req, res) => {
  try {
    const { minimumBillAmountB2B, minimumBillAmountB2C, targetLocationId } = req.body;
    const valueB2B = parseFloat(minimumBillAmountB2B);
    const valueB2C = parseFloat(minimumBillAmountB2C);
    
    if (isNaN(valueB2B) || valueB2B < 0 || isNaN(valueB2C) || valueB2C < 0) {
      return res.status(400).json({ message: 'Invalid minimum billing amounts' });
    }

    if (!req.locationId) {
      // Global Access edit. If targetLocationId is passed, update that specific location.
      // Otherwise, update all locations!
      const { getCentralConn, resolveLocationDbName } = require('../utils/aggregator');
      const centralConn = await getCentralConn();
      const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
      const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();

      const targetLocs = targetLocationId 
        ? locations.filter(l => l._id.toString() === targetLocationId)
        : locations;

      for (const loc of targetLocs) {
        try {
          const { connectDBByLocation } = require('../utils/db_manager');
          const dbName = resolveLocationDbName(loc);
          const connection = await connectDBByLocation(loc._id.toString(), dbName);
          await connection.db.collection('settings').updateOne(
            { key: 'minimumBillAmountB2B' },
            { $set: { value: valueB2B } },
            { upsert: true }
          );
          await connection.db.collection('settings').updateOne(
            { key: 'minimumBillAmountB2C' },
            { $set: { value: valueB2C } },
            { upsert: true }
          );
        } catch (err) {
          console.error(`Failed to update minimum billing for ${loc.city}:`, err.message);
        }
      }
      res.json({ message: 'Minimum billing amount updated successfully' });
    } else {
      const db = req.db || mongoose.connection;
      await db.collection('settings').updateOne(
        { key: 'minimumBillAmountB2B' },
        { $set: { value: valueB2B } },
        { upsert: true }
      );
      await db.collection('settings').updateOne(
        { key: 'minimumBillAmountB2C' },
        { $set: { value: valueB2C } },
        { upsert: true }
      );
      res.json({ message: 'Minimum billing amount updated successfully', minimumBillAmountB2B: valueB2B, minimumBillAmountB2C: valueB2C });
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/commissions/public/minimum-billing
// @desc    Get minimum billing amounts (Public for apps)
router.get('/public/minimum-billing', async (req, res) => {
  try {
    const db = req.db || mongoose.connection;
    const settingB2B = await db.collection('settings').findOne({ key: 'minimumBillAmountB2B' });
    const settingB2C = await db.collection('settings').findOne({ key: 'minimumBillAmountB2C' });
    const settingOld = await db.collection('settings').findOne({ key: 'minimumBillAmount' });

    res.json({
      minimumBillAmountB2B: settingB2B ? settingB2B.value : (settingOld ? settingOld.value : 0),
      minimumBillAmountB2C: settingB2C ? settingB2C.value : (settingOld ? settingOld.value : 0)
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
