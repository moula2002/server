const router = require('express').Router();
const { protect } = require('../middleware/auth');
const deliveryPricingModel = require('../models/DeliveryPricing');
const { readPricing, validatePricing } = require('../utils/deliveryPricing');

router.use(protect, (req, res, next) => {
  const admin = req.admin;
  if (!admin || (!['super_admin', 'manager'].includes(admin.role) &&
      !admin.permissions?.includes('manage_deliveries'))) {
    return res.status(403).json({ message: 'Delivery management access required.' });
  }
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/', async (req, res) => res.json(await readPricing()));

router.put('/', async (req, res) => {
  let settings;
  try {
    settings = validatePricing(req.body);
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
  const Pricing = await deliveryPricingModel();
  const { revision } = req.body;
  // One atomic revision covers the whole set, including overlapping PIN lists.
  try {
    const updated = await Pricing.findOneAndUpdate(
      { _id: 'b2b', revision },
      { $set: settings, $inc: { revision: 1 } },
      { returnDocument: 'after', upsert: revision === 0, runValidators: true }
    );
    if (updated) return res.json(updated);
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  res.status(409).json({ message: 'Pricing changed in another session. Reload before saving.' });
});

module.exports = router;
