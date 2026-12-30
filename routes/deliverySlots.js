const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const { resolveLocationContext } = require('../utils/aggregator');
const {
  isBangaloreLocation,
  calculateBangaloreDeliverySchedule,
} = require('../utils/deliverySchedule');

const getModels = (req) => req.models || {
  DeliverySlot: require('../models/DeliverySlot')
};

const resolveScheduleLocation = async (req) => {
  if (req.branch && (req.branch.city || req.branch.name || req.branch.dbName)) {
    return req.branch;
  }
  const locationInput =
    req.headers['x-location-id'] ||
    req.headers['x-location'] ||
    req.headers['x-tenant-id'] ||
    req.query.locationId ||
    req.query.location ||
    req.locationId ||
    req.dbName ||
    '';
  if (!locationInput) return null;
  if (isBangaloreLocation(locationInput)) {
    return { city: 'Bangalore', name: String(locationInput) };
  }
  const ctx = await resolveLocationContext(locationInput).catch(() => null);
  return ctx?.location || { name: String(locationInput) };
};

// @route   GET /api/deliveryslots/schedule
// @desc    Get authoritative server IST delivery cutoff schedule for selected location
router.get('/schedule', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');

    const loc = await resolveScheduleLocation(req);
    if (!isBangaloreLocation(loc)) {
      return res.json({
        isBangalore: false,
        cutoffRuleActive: false,
      });
    }

    return res.json(calculateBangaloreDeliverySchedule(new Date(), new Date()));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   GET /api/deliveryslots
// @desc    Get all delivery slots
router.get('/', async (req, res) => {
  try {
    const loc = await resolveScheduleLocation(req);
    const isBlr = isBangaloreLocation(loc);
    const blrSchedule = isBlr ? calculateBangaloreDeliverySchedule(new Date(), new Date()) : null;

    if (!req.locationId) {
      const { aggregateGET } = require('../utils/aggregator');
      const deliverySlots = await aggregateGET('DeliverySlot', req);
      return res.json(deliverySlots);
    } else {
      const { DeliverySlot } = getModels(req);
      const deliverySlots = await DeliverySlot.find();
      if (!isBlr) {
        return res.json(deliverySlots);
      }
      const enriched = deliverySlots.map((slot) => {
        const obj = slot.toObject ? slot.toObject() : { ...slot };
        if (obj.isSameDay || obj.globalIsSameDay) {
          obj.SameDayCutoff = '10:00 AM';
          obj.orderedBeforeTime = obj.orderedBeforeTime || '10:00 AM';
          obj.isClosedByCutoff = !blrSchedule.isBeforeCutoff;
        }
        obj.bangaloreSchedule = blrSchedule;
        return obj;
      });
      return res.json(enriched);
    }
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   POST /api/deliveryslots
// @desc    Create a delivery slot
router.post('/', protect, async (req, res) => {
  try {
    const { DeliverySlot } = getModels(req);
    const newSlot = await DeliverySlot.create(req.body);
    res.status(201).json(newSlot);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   PUT /api/deliveryslots/:id
// @desc    Update a delivery slot
router.put('/:id', protect, async (req, res) => {
  try {
    const { DeliverySlot } = getModels(req);
    const updatedSlot = await DeliverySlot.findByIdAndUpdate(
      req.params.id,
      req.body,
      { returnDocument: 'after', runValidators: true }
    );
    if (!updatedSlot) return res.status(404).json({ message: 'Delivery slot not found' });
    res.json(updatedSlot);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

// @route   DELETE /api/deliveryslots/:id
// @desc    Delete a delivery slot
router.delete('/:id', protect, async (req, res) => {
  try {
    const { DeliverySlot } = getModels(req);
    const deletedSlot = await DeliverySlot.findByIdAndDelete(req.params.id);
    if (!deletedSlot) return res.status(404).json({ message: 'Delivery slot not found' });
    res.json({ message: 'Delivery slot removed' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
