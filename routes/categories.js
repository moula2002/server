const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');

const getModels = (req) => req.models || {
  Category: require('../models/Category'),
  SubCategory: require('../models/SubCategory')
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
        const subCats = subCategories.filter(
          sub => sub.categoryId?.toString() === cat._id?.toString() && sub.locationId?.toString() === cat.locationId?.toString()
        );
        return { ...cat, subCategories: subCats };
      });
      res.json(result);
    } else {
      const { Category, SubCategory } = getModels(req);
      const categories = await Category.find();
      const result = await Promise.all(categories.map(async (cat) => {
        const subCats = await SubCategory.find({ categoryId: cat._id });
        return { ...cat._doc, subCategories: subCats };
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
// @desc    Create a category
router.post('/', protect, async (req, res) => {
  const { name, imageUrl } = req.body;
  try {
    const { Category } = getModels(req);
    const category = await Category.create({ name, imageUrl });
    res.status(201).json(category);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/categories/sub
// @desc    Create a subcategory
router.post('/sub', protect, async (req, res) => {
  const { name, imageUrl, categoryId } = req.body;
  try {
    const { SubCategory } = getModels(req);
    const subCategory = await SubCategory.create({ name, imageUrl, categoryId });
    res.status(201).json(subCategory);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/categories/:id
// @desc    Delete a category
router.delete('/:id', protect, async (req, res) => {
  try {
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
// @desc    Delete a subcategory
router.delete('/sub/:id', protect, async (req, res) => {
  try {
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
