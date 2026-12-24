const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const mongoose = require('mongoose');

const getModels = (req) => req.models || {
  Commission: require('../models/Commission'),
  Category: require('../models/Category')
};

// @route   GET /api/commissions
// @desc    Get all commissions
router.get('/', protect, async (req, res) => {
  try {
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const commissions = await aggregateGET('Commission', req);
      return res.json(commissions);
    }
    const { Commission } = getModels(req);
    const commissions = await Commission.find();
    res.json(commissions);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});


// Helper to safely drop obsolete single-unit index if it exists
const dropObsoleteCommissionIndex = async (CommissionModel) => {
  try {
    if (CommissionModel && CommissionModel.collection) {
      const indexes = await CommissionModel.collection.indexes();
      if (indexes.some(idx => idx.name === 'categoryId_1_unit_1')) {
        await CommissionModel.collection.dropIndex('categoryId_1_unit_1');
      }
    }
  } catch (e) {
    // Ignore if index doesn't exist
  }
};

// @route   GET /api/commissions/category/:categoryId
// @desc    Get commissions for a specific category
router.get('/category/:categoryId', protect, async (req, res) => {
  try {
    const { categoryId } = req.params;
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const comms = await aggregateGET('Commission', req, { categoryId });
      return res.json(comms);
    }
    const { Commission } = getModels(req);
    const comms = await Commission.find({ categoryId });
    res.json(comms);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/commissions/category/:categoryId
// @desc    Bulk save commissions for a category
router.put('/category/:categoryId', protect, async (req, res) => {
  const { categoryId } = req.params;
  const { commissions } = req.body; // Array of { unit, commissionType, commissionValue, pincode }

  if (!categoryId) {
    return res.status(400).json({ message: 'Category ID is required' });
  }

  // Filter unique rules to prevent unique index violation
  const rulesToInsert = [];
  if (Array.isArray(commissions) && commissions.length > 0) {
    const seen = new Set();
    for (const comm of commissions) {
      if (!comm || typeof comm !== 'object') continue;
      const unit = String(comm.unit || '').trim();
      if (!unit) continue;
      const pincode = String(comm.pincode || 'All').trim() || 'All';
      const key = `${unit.toLowerCase()}:::${pincode.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        const commissionType = comm.commissionType === 'flat' ? 'flat' : 'percentage';
        const commissionValue = parseFloat(comm.commissionValue) || 0;
        rulesToInsert.push({
          categoryId: mongoose.Types.ObjectId.isValid(categoryId) ? new mongoose.Types.ObjectId(categoryId) : categoryId,
          unit,
          commissionType,
          commissionValue,
          pincode
        });
      }
    }
  }

  try {
    if (!req.locationId) {
      // Global Access - Update commissions only on tenant databases that own this category/commission/product
      const { getCentralConn, resolveLocationDbName } = require('../utils/aggregator');
      const centralConn = await getCentralConn();
      const CentralLocation = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
      const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();
      const catObjId = mongoose.Types.ObjectId.isValid(categoryId) ? new mongoose.Types.ObjectId(categoryId) : null;
      const catQuery = { $or: [{ _id: categoryId }, ...(catObjId ? [{ _id: catObjId }] : [])] };
      const refQuery = { $or: [{ categoryId: categoryId }, ...(catObjId ? [{ categoryId: catObjId }] : [])] };

      let matchedTenantCount = 0;
      for (const loc of locations) {
        try {
          const { connectDBByLocation } = require('../utils/db_manager');
          const dbName = resolveLocationDbName(loc);
          const connection = await connectDBByLocation(loc._id.toString(), dbName);

          const CategoryModel = connection.models.Category || connection.model('Category', require('../models/Category').schema);
          const Commission = connection.models.Commission || connection.model('Commission', require('../models/Commission').schema);
          const ProductModel = connection.models.Product || connection.model('Product', require('../models/Product').schema);

          const isRelevantTenant = Boolean(
            (await CategoryModel.exists(catQuery)) ||
            (await Commission.exists(refQuery)) ||
            (await ProductModel.exists(refQuery))
          );
          if (!isRelevantTenant) continue;
          matchedTenantCount++;

          // Drop obsolete single-unit index if still present
          await dropObsoleteCommissionIndex(Commission);

          // 1. Delete all existing rules for this category
          await Commission.deleteMany(refQuery);

          // 2. Insert new ones
          if (rulesToInsert.length > 0) {
            await Commission.insertMany(rulesToInsert, { ordered: false });
          }
        } catch (err) {
          console.error(`Failed to update commissions for ${loc.city}:`, err.message);
        }
      }

      // If category resides in default mongoose connection, update it there too
      if (mongoose.connection?.readyState === 1 && mongoose.connection.name !== 'zudo-central') {
        try {
          const DefaultCategory = mongoose.models.Category || mongoose.model('Category', require('../models/Category').schema);
          const DefaultCommission = mongoose.models.Commission || mongoose.model('Commission', require('../models/Commission').schema);
          const DefaultProduct = mongoose.models.Product || mongoose.model('Product', require('../models/Product').schema);
          const inDefault = matchedTenantCount === 0 || Boolean(
            (await DefaultCategory.exists(catQuery)) ||
            (await DefaultCommission.exists(refQuery)) ||
            (await DefaultProduct.exists(refQuery))
          );
          if (inDefault) {
            await dropObsoleteCommissionIndex(DefaultCommission);
            await DefaultCommission.deleteMany(refQuery);
            if (rulesToInsert.length > 0) {
              await DefaultCommission.insertMany(rulesToInsert, { ordered: false });
            }
          }
        } catch (defErr) {
          console.error('Failed to update default DB commissions:', defErr.message);
        }
      }

      let syncResult = { updatedCount: 0 };
      const { applyCommissionToAllProducts } = require('./products');
      syncResult = await applyCommissionToAllProducts(req, { categoryId });
      return res.json({ message: 'Commissions updated successfully across relevant branches.', ...syncResult });
    } else {
      const { Commission } = getModels(req);
      
      // Drop obsolete single-unit index if still present
      await dropObsoleteCommissionIndex(Commission);

      // 1. Delete all existing rules for this category to overwrite
      await Commission.deleteMany({ categoryId });

      // 2. Insert new ones
      if (rulesToInsert.length > 0) {
        await Commission.insertMany(rulesToInsert, { ordered: false });
      }

      const { applyCommissionToAllProducts } = require('./products');
      await applyCommissionToAllProducts(req, { categoryId });
      const updated = await Commission.find({ categoryId });
      res.json(updated);
    }
  } catch (error) {
    console.error('Error in PUT /api/commissions/category/:categoryId:', error);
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
