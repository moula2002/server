const express = require('express');
const router = express.Router();
const SubCategory = require('../models/SubCategory');

// @route   GET /api/subcategories
// @desc    Get all subcategories
router.get('/', async (req, res) => {
  try {
    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const subCategories = await aggregateGET('SubCategory', req);
      res.json(subCategories);
    } else {
      const SubCategoryModel = req.models?.SubCategory || SubCategory;
      const subCategories = await SubCategoryModel.find().lean();
      const { resolveLocationContext } = require('../utils/aggregator');
      const ctx = await resolveLocationContext(req.locationId).catch(() => null);
      if (ctx) {
        const locObj = { _id: ctx.location._id, city: ctx.location.city, name: ctx.dbName, state: ctx.location.state };
        return res.json(subCategories.map(s => ({
          ...s,
          locationId: ctx.location._id,
          locationName: ctx.location.city,
          location: locObj,
          locations: [locObj],
          branchNames: [ctx.location.city]
        })));
      }
      res.json(subCategories);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
