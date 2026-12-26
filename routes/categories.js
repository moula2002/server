const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { protect } = require('../middleware/auth');

const getModels = (req) => req.models || {
  Category: require('../models/Category'),
  SubCategory: require('../models/SubCategory')
};

// Resolve target branch connections for Global / multi-branch Category & SubCategory mutations
const resolveTargetConnections = async (req, rawLocationIds = null, allBranches = false) => {
  const { getCentralConn, resolveLocationDbName, resolveLocationContext } = require('../utils/aggregator');
  const { connectDBByLocation } = require('../utils/db_manager');

  const ids = Array.isArray(rawLocationIds)
    ? rawLocationIds.map(v => String(v || '').trim()).filter(Boolean)
    : (typeof rawLocationIds === 'string' && rawLocationIds.trim()
        ? rawLocationIds.split(',').map(v => v.trim()).filter(Boolean)
        : []);

  const targets = [];
  const seenDb = new Set();

  if (allBranches || (!req.locationId && ids.length === 0)) {
    const central = await getCentralConn();
    const CentralLocation = central.models.Location || central.model('Location', require('../models/Location').schema);
    const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();
    for (const loc of locations) {
      const dbName = resolveLocationDbName(loc);
      if (dbName && !seenDb.has(dbName)) {
        seenDb.add(dbName);
        const conn = await connectDBByLocation(loc._id.toString(), dbName);
        targets.push({ loc, dbName, conn });
      }
    }
    return targets;
  }

  if (ids.length > 0) {
    for (const id of ids) {
      const ctx = await resolveLocationContext(id);
      if (ctx && !seenDb.has(ctx.dbName)) {
        seenDb.add(ctx.dbName);
        targets.push({ loc: ctx.location, dbName: ctx.dbName, conn: ctx.conn });
      }
    }
    return targets;
  }

  if (req.locationId && req.db) {
    const ctx = await resolveLocationContext(req.locationId);
    if (ctx) {
      return [{ loc: ctx.location, dbName: ctx.dbName, conn: ctx.conn }];
    }
    return [{ loc: null, dbName: req.db.name || 'default', conn: req.db }];
  }

  return [];
};

// @route   GET /api/categories
// @desc    Get all categories with subcategories
const listCategories = async (req, res, localOnly = false) => {
  try {
    if (!req.locationId && !localOnly) {
      const { aggregateGET } = require('../utils/aggregator');
      const categories = await aggregateGET('Category', req);
      const subCategories = await aggregateGET('SubCategory', req);

      const result = categories.map((cat) => {
        const catLocIds = new Set(
          (Array.isArray(cat.locations) && cat.locations.length > 0
            ? cat.locations.map(l => String(l._id))
            : (cat.locationId ? [String(cat.locationId)] : []))
        );
        const subCats = subCategories.filter((sub) => {
          if (sub.categoryId?.toString() !== cat._id?.toString()) return false;
          if (catLocIds.size === 0) return true;
          const subLocIds = Array.isArray(sub.locations) && sub.locations.length > 0
            ? sub.locations.map(l => String(l._id))
            : (sub.locationId ? [String(sub.locationId)] : []);
          return subLocIds.length === 0 || subLocIds.some(id => catLocIds.has(id));
        });
        return { ...cat, subCategories: subCats };
      });
      res.json(result);
    } else {
      const { Category, SubCategory } = getModels(req);
      const categories = await Category.find().lean();
      const { resolveLocationContext } = require('../utils/aggregator');
      const ctx = req.locationId ? await resolveLocationContext(req.locationId).catch(() => null) : null;
      const locObj = ctx ? { _id: ctx.location._id, city: ctx.location.city, name: ctx.dbName, state: ctx.location.state } : null;

      const result = await Promise.all(categories.map(async (cat) => {
        const subCats = await SubCategory.find({ categoryId: cat._id }).lean();
        return {
          ...cat,
          ...(ctx ? { locationId: ctx.location._id, locationName: ctx.location.city, location: locObj, locations: [locObj], branchNames: [ctx.location.city] } : {}),
          subCategories: subCats.map(sub => ({
            ...sub,
            ...(ctx ? { locationId: ctx.location._id, locationName: ctx.location.city, location: locObj, locations: [locObj], branchNames: [ctx.location.city] } : {})
          }))
        };
      }));
      res.json(result);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
router.get('/', (req, res) => listCategories(req, res));
router.listCategories = listCategories;

// @route   POST /api/categories
// @desc    Create a category (supports single branch, multi-branch locationIds, or allBranches / Global)
router.post('/', protect, async (req, res) => {
  const { name, imageUrl, locationIds, allBranches } = req.body;
  try {
    const targets = await resolveTargetConnections(req, locationIds, Boolean(allBranches));
    if (targets.length > 0) {
      const sharedId = new mongoose.Types.ObjectId();
      const locationsPayload = [];
      let primaryDoc = null;

      for (const { loc, dbName, conn } of targets) {
        const TenantCategory = conn.models.Category || conn.model('Category', require('../models/Category').schema);
        const created = await TenantCategory.create({ _id: sharedId, name, imageUrl });
        if (!primaryDoc) primaryDoc = created.toObject();
        if (loc) {
          locationsPayload.push({ _id: loc._id, city: loc.city, name: loc.name || dbName, state: loc.state });
        }
      }

      return res.status(201).json({
        ...primaryDoc,
        locations: locationsPayload,
        branchNames: locationsPayload.map(l => l.city).filter(Boolean),
        locationName: locationsPayload.map(l => l.city).filter(Boolean).join(', ')
      });
    }

    const { Category } = getModels(req);
    const category = await Category.create({ name, imageUrl });
    res.status(201).json(category);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/categories/sub
// @desc    Create a subcategory (supports single branch, multi-branch locationIds, or allBranches / Global)
router.post('/sub', protect, async (req, res) => {
  const { name, imageUrl, categoryId, locationIds, allBranches } = req.body;
  try {
    const targets = await resolveTargetConnections(req, locationIds, Boolean(allBranches));
    if (targets.length > 0) {
      const sharedId = new mongoose.Types.ObjectId();
      const locationsPayload = [];
      let primaryDoc = null;

      for (const { loc, dbName, conn } of targets) {
        const TenantCategory = conn.models.Category || conn.model('Category', require('../models/Category').schema);
        const TenantSubCategory = conn.models.SubCategory || conn.model('SubCategory', require('../models/SubCategory').schema);
        const parentExists = await TenantCategory.exists({ _id: categoryId });
        if (!parentExists) continue;

        const created = await TenantSubCategory.create({ _id: sharedId, name, imageUrl, categoryId });
        if (!primaryDoc) primaryDoc = created.toObject();
        if (loc) {
          locationsPayload.push({ _id: loc._id, city: loc.city, name: loc.name || dbName, state: loc.state });
        }
      }

      if (!primaryDoc) {
        return res.status(404).json({ message: 'Parent category not found in selected branch(es)' });
      }

      return res.status(201).json({
        ...primaryDoc,
        locations: locationsPayload,
        branchNames: locationsPayload.map(l => l.city).filter(Boolean),
        locationName: locationsPayload.map(l => l.city).filter(Boolean).join(', ')
      });
    }

    const { SubCategory } = getModels(req);
    const subCategory = await SubCategory.create({ name, imageUrl, categoryId });
    res.status(201).json(subCategory);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/categories/:id
// @desc    Delete a category (supports cross-branch / Global cleanup)
router.delete('/:id', protect, async (req, res) => {
  try {
    if (!req.locationId) {
      const { getCentralConn, resolveLocationDbName } = require('../utils/aggregator');
      const { connectDBByLocation } = require('../utils/db_manager');
      const central = await getCentralConn();
      const CentralLocation = central.models.Location || central.model('Location', require('../models/Location').schema);
      const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();
      let deletedCount = 0;

      for (const loc of locations) {
        try {
          const conn = await connectDBByLocation(loc._id.toString(), resolveLocationDbName(loc));
          const TenantCat = conn.models.Category || conn.model('Category', require('../models/Category').schema);
          const del = await TenantCat.findByIdAndDelete(req.params.id);
          if (del) deletedCount++;
        } catch (e) {}
      }
      if (deletedCount === 0) {
        const DefaultCat = require('../models/Category');
        const delDef = await DefaultCat.findByIdAndDelete(req.params.id);
        if (delDef) deletedCount++;
      }
      if (deletedCount === 0) {
        return res.status(404).json({ message: 'Category not found' });
      }
      return res.json({ message: 'Category removed', deletedCount });
    }

    const { Category } = getModels(req);
    const category = await Category.findByIdAndDelete(req.params.id);
    if (!category) {
      return res.status(404).json({ message: 'Category not found' });
    }
    res.json({ message: 'Category removed' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/categories/sub/:id
// @desc    Delete a subcategory (supports cross-branch / Global cleanup)
router.delete('/sub/:id', protect, async (req, res) => {
  try {
    if (!req.locationId) {
      const { getCentralConn, resolveLocationDbName } = require('../utils/aggregator');
      const { connectDBByLocation } = require('../utils/db_manager');
      const central = await getCentralConn();
      const CentralLocation = central.models.Location || central.model('Location', require('../models/Location').schema);
      const locations = await CentralLocation.find({ isActive: { $ne: false } }).lean();
      let deletedCount = 0;

      for (const loc of locations) {
        try {
          const conn = await connectDBByLocation(loc._id.toString(), resolveLocationDbName(loc));
          const TenantSub = conn.models.SubCategory || conn.model('SubCategory', require('../models/SubCategory').schema);
          const del = await TenantSub.findByIdAndDelete(req.params.id);
          if (del) deletedCount++;
        } catch (e) {}
      }
      if (deletedCount === 0) {
        const DefaultSub = require('../models/SubCategory');
        const delDef = await DefaultSub.findByIdAndDelete(req.params.id);
        if (delDef) deletedCount++;
      }
      if (deletedCount === 0) {
        return res.status(404).json({ message: 'Subcategory not found' });
      }
      return res.json({ message: 'Subcategory removed', deletedCount });
    }

    const { SubCategory } = getModels(req);
    const subCategory = await SubCategory.findByIdAndDelete(req.params.id);
    if (!subCategory) {
      return res.status(404).json({ message: 'Subcategory not found' });
    }
    res.json({ message: 'Subcategory removed' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
