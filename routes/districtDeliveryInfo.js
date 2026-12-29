const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { protect } = require('../middleware/auth');
const { resolveLocationContext } = require('../utils/aggregator');
const {
    DELIVERY_DAYS,
    getDistrictDeliveryInfoModel,
} = require('../models/DistrictDeliveryInfo');

const ALLOWED_ADMIN_ROLES = [
    'super_admin',
    'superadmin',
    'normal_admin',
    'manager',
    'accounting',
    'b2b_admin',
    'b2c_admin',
    'logistics',
];

const DAY_INDEX = DELIVERY_DAYS.reduce((acc, day, idx) => {
    acc[day.toLowerCase()] = idx;
    return acc;
}, {});

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeDeliveryDay = (rawDay) => {
    if (!rawDay) return null;
    const cleaned = String(rawDay).replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    const weekdayMatch = DELIVERY_DAYS.find((d) => d.toLowerCase() === cleaned.toLowerCase());
    return weekdayMatch || cleaned;
};

const isGlobalOrSuperAdmin = (req) => {
    const role = String(req.admin?.role || '').toLowerCase();
    return Boolean(req.globalAdmin || role === 'super_admin' || role === 'superadmin' || role === 'manager');
};

const requireDeliveryInfoAdmin = (req, res, next) => {
    return protect(req, res, () => {
        const role = String(req.admin?.role || '').toLowerCase();
        const isAdmin = !!req.admin && ALLOWED_ADMIN_ROLES.includes(role);
        if (!isAdmin) {
            return res.status(403).json({
                message: '403 Forbidden: Authorized Admin access required for District-Wise Delivery Management.',
            });
        }
        next();
    });
};

const sortByDayAndLocation = (items = []) => {
    return [...items].sort((a, b) => {
        const idxA = DAY_INDEX[String(a.deliveryDay || '').toLowerCase()] ?? 99;
        const idxB = DAY_INDEX[String(b.deliveryDay || '').toLowerCase()] ?? 99;
        if (idxA !== idxB) return idxA - idxB;
        const locCompare = String(a.locationName || '').localeCompare(String(b.locationName || ''));
        if (locCompare !== 0) return locCompare;
        return String(a.deliveryDay || '').localeCompare(String(b.deliveryDay || ''));
    });
};

// @route   GET /api/district-delivery-info/days
// @desc    Return suggested delivery days list
// @access  Public
router.get('/days', (req, res) => {
    return res.json({ days: DELIVERY_DAYS });
});

// @route   GET /api/district-delivery-info/public
// @desc    Customer-facing strictly location-isolated delivery information endpoint
// @access  Public
router.get('/public', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');

        const locationInput =
            req.headers['x-location-id'] ||
            req.headers['x-location'] ||
            req.headers['x-tenant-id'] ||
            req.query.locationId ||
            req.query.location ||
            '';

        const ctx = await resolveLocationContext(locationInput);
        if (!ctx || !ctx.location?._id) {
            return res.status(400).json({
                message: 'Valid delivery location/district is required.',
                items: [],
                days: [],
            });
        }

        const filter = {
            locationId: new mongoose.Types.ObjectId(ctx.locationId),
            isActive: { $ne: false },
        };

        if (req.query.deliveryDay) {
            const normalizedDay = normalizeDeliveryDay(req.query.deliveryDay);
            if (!normalizedDay) {
                return res.status(400).json({
                    message: 'Invalid deliveryDay filter.',
                });
            }
            filter.deliveryDay = { $regex: new RegExp(`^${escapeRegex(normalizedDay)}$`, 'i') };
        }

        const DistrictDeliveryInfo = await getDistrictDeliveryInfoModel();
        const docs = await DistrictDeliveryInfo.find(filter)
            .select('_id deliveryDay locationId locationName stateName deliveryInfo updatedAt')
            .lean();

        const sorted = sortByDayAndLocation(docs);

        return res.json({
            location: {
                _id: ctx.location._id,
                city: ctx.location.city || ctx.location.name || '',
                state: ctx.location.state || '',
                name: ctx.location.name || ctx.location.city || '',
                dbName: ctx.dbName,
            },
            days: sorted.map((d) => d.deliveryDay),
            items: sorted,
        });
    } catch (error) {
        console.error('Error fetching public district delivery info:', error);
        return res.status(500).json({ message: 'Failed to load district delivery information.' });
    }
});

// @route   GET /api/district-delivery-info
// @desc    Admin listing of saved district-wise delivery information
// @access  Private (Admin)
router.get('/', requireDeliveryInfoAdmin, async (req, res) => {
    try {
        const filter = {};

        if (req.query.deliveryDay) {
            const normalizedDay = normalizeDeliveryDay(req.query.deliveryDay);
            if (normalizedDay) {
                filter.deliveryDay = { $regex: new RegExp(`^${escapeRegex(normalizedDay)}$`, 'i') };
            }
        }

        if (!isGlobalOrSuperAdmin(req) && req.admin?.locationId) {
            filter.locationId = new mongoose.Types.ObjectId(req.admin.locationId);
        } else if (req.query.locationId) {
            const ctx = await resolveLocationContext(req.query.locationId);
            if (!ctx) {
                return res.json({ days: DELIVERY_DAYS, items: [] });
            }
            filter.locationId = new mongoose.Types.ObjectId(ctx.locationId);
        }

        if (req.query.includeInactive !== 'true') {
            filter.isActive = { $ne: false };
        }

        const DistrictDeliveryInfo = await getDistrictDeliveryInfoModel();
        const docs = await DistrictDeliveryInfo.find(filter).lean();

        return res.json({
            days: DELIVERY_DAYS,
            items: sortByDayAndLocation(docs),
        });
    } catch (error) {
        console.error('Error listing district delivery info:', error);
        return res.status(500).json({ message: error.message || 'Failed to fetch delivery information.' });
    }
});

// @route   POST /api/district-delivery-info
// @desc    Create district-wise delivery information for a manually entered delivery day & location
// @access  Private (Admin)
router.post('/', requireDeliveryInfoAdmin, async (req, res) => {
    try {
        const normalizedDay = normalizeDeliveryDay(req.body.deliveryDay);
        if (!normalizedDay) {
            return res.status(400).json({
                message: 'Please enter a delivery day / schedule.',
            });
        }

        const locationInput = req.body.locationId || req.body.location || '';
        const ctx = await resolveLocationContext(locationInput);
        if (!ctx || !ctx.location?._id) {
            return res.status(400).json({
                message: 'Please select a valid active district / location.',
            });
        }

        if (
            !isGlobalOrSuperAdmin(req) &&
            req.admin?.locationId &&
            String(req.admin.locationId) !== String(ctx.locationId)
        ) {
            return res.status(403).json({
                message: '403 Forbidden: You can only manage delivery information for your assigned location.',
            });
        }

        const deliveryInfo = String(req.body.deliveryInfo || '').trim();
        if (!deliveryInfo) {
            return res.status(400).json({
                message: 'Delivery information text cannot be empty.',
            });
        }

        const DistrictDeliveryInfo = await getDistrictDeliveryInfoModel();
        const existing = await DistrictDeliveryInfo.findOne({
            locationId: ctx.location._id,
            deliveryDay: { $regex: new RegExp(`^${escapeRegex(normalizedDay)}$`, 'i') },
        }).lean();

        if (existing) {
            return res.status(409).json({
                message: `Delivery information already exists for ${ctx.location.city || ctx.location.name} on "${existing.deliveryDay}". Please use Edit to update it.`,
                existingId: existing._id,
            });
        }

        const adminActor = req.admin?.email || req.admin?.name || 'Admin';
        const created = await DistrictDeliveryInfo.create({
            deliveryDay: normalizedDay,
            locationId: ctx.location._id,
            locationName: ctx.location.city || ctx.location.name || '',
            stateName: ctx.location.state || '',
            dbName: ctx.dbName || '',
            deliveryInfo,
            isActive: req.body.isActive !== undefined ? Boolean(req.body.isActive) : true,
            createdBy: adminActor,
            updatedBy: adminActor,
        });

        return res.status(201).json({
            message: `Delivery information saved for ${created.locationName} (${created.deliveryDay}).`,
            item: created,
        });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({
                message: 'Delivery information already exists for this delivery day and location.',
            });
        }
        console.error('Error creating district delivery info:', error);
        return res.status(500).json({ message: error.message || 'Failed to save delivery information.' });
    }
});

// @route   PUT /api/district-delivery-info/:id
// @desc    Update existing district-wise delivery information
// @access  Private (Admin)
router.put('/:id', requireDeliveryInfoAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ message: 'Invalid delivery information ID.' });
        }

        const DistrictDeliveryInfo = await getDistrictDeliveryInfoModel();
        const existing = await DistrictDeliveryInfo.findById(req.params.id);
        if (!existing) {
            return res.status(404).json({ message: 'Delivery information record not found.' });
        }

        if (
            !isGlobalOrSuperAdmin(req) &&
            req.admin?.locationId &&
            String(req.admin.locationId) !== String(existing.locationId)
        ) {
            return res.status(403).json({
                message: '403 Forbidden: You can only edit delivery information for your assigned location.',
            });
        }

        let targetDay = existing.deliveryDay;
        if (req.body.deliveryDay !== undefined) {
            const normalizedDay = normalizeDeliveryDay(req.body.deliveryDay);
            if (!normalizedDay) {
                return res.status(400).json({
                    message: 'Delivery day / schedule cannot be empty.',
                });
            }
            targetDay = normalizedDay;
        }

        let targetLocationId = existing.locationId;
        let targetLocationName = existing.locationName;
        let targetStateName = existing.stateName;
        let targetDbName = existing.dbName;

        const locationInput = req.body.locationId || req.body.location;
        if (locationInput !== undefined && String(locationInput) !== String(existing.locationId)) {
            const ctx = await resolveLocationContext(locationInput);
            if (!ctx || !ctx.location?._id) {
                return res.status(400).json({
                    message: 'Please select a valid active district / location.',
                });
            }
            if (
                !isGlobalOrSuperAdmin(req) &&
                req.admin?.locationId &&
                String(req.admin.locationId) !== String(ctx.locationId)
            ) {
                return res.status(403).json({
                    message: '403 Forbidden: You can only move records to your assigned location.',
                });
            }
            targetLocationId = ctx.location._id;
            targetLocationName = ctx.location.city || ctx.location.name || '';
            targetStateName = ctx.location.state || '';
            targetDbName = ctx.dbName || '';
        }

        let targetInfo = existing.deliveryInfo;
        if (req.body.deliveryInfo !== undefined) {
            const trimmedInfo = String(req.body.deliveryInfo || '').trim();
            if (!trimmedInfo) {
                return res.status(400).json({ message: 'Delivery information text cannot be empty.' });
            }
            targetInfo = trimmedInfo;
        }

        const duplicate = await DistrictDeliveryInfo.findOne({
            _id: { $ne: existing._id },
            locationId: targetLocationId,
            deliveryDay: { $regex: new RegExp(`^${escapeRegex(targetDay)}$`, 'i') },
        }).lean();

        if (duplicate) {
            return res.status(409).json({
                message: `Another record already exists for ${targetLocationName} on "${duplicate.deliveryDay}".`,
            });
        }

        existing.deliveryDay = targetDay;
        existing.locationId = targetLocationId;
        existing.locationName = targetLocationName;
        existing.stateName = targetStateName;
        existing.dbName = targetDbName;
        existing.deliveryInfo = targetInfo;
        if (req.body.isActive !== undefined) {
            existing.isActive = Boolean(req.body.isActive);
        }
        existing.updatedBy = req.admin?.email || req.admin?.name || 'Admin';

        await existing.save();

        return res.json({
            message: `Delivery information updated for ${existing.locationName} (${existing.deliveryDay}).`,
            item: existing,
        });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({
                message: 'Delivery information already exists for this delivery day and location.',
            });
        }
        console.error('Error updating district delivery info:', error);
        return res.status(500).json({ message: error.message || 'Failed to update delivery information.' });
    }
});

// @route   DELETE /api/district-delivery-info/:id
// @desc    Delete district-wise delivery information
// @access  Private (Admin)
router.delete('/:id', requireDeliveryInfoAdmin, async (req, res) => {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ message: 'Invalid delivery information ID.' });
        }

        const DistrictDeliveryInfo = await getDistrictDeliveryInfoModel();
        const existing = await DistrictDeliveryInfo.findById(req.params.id);
        if (!existing) {
            return res.status(404).json({ message: 'Delivery information record not found.' });
        }

        if (
            !isGlobalOrSuperAdmin(req) &&
            req.admin?.locationId &&
            String(req.admin.locationId) !== String(existing.locationId)
        ) {
            return res.status(403).json({
                message: '403 Forbidden: You can only delete delivery information for your assigned location.',
            });
        }

        await DistrictDeliveryInfo.deleteOne({ _id: existing._id });

        return res.json({
            message: `Deleted delivery information for ${existing.locationName} (${existing.deliveryDay}).`,
            id: existing._id,
        });
    } catch (error) {
        console.error('Error deleting district delivery info:', error);
        return res.status(500).json({ message: error.message || 'Failed to delete delivery information.' });
    }
});

module.exports = router;
