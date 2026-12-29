const express = require('express');
const mongoose = require('mongoose');
const { protect } = require('../middleware/auth');
const { getModel } = require('../utils/model_loader');
const { parseAddress, parsePhone, getDeliveryAddress } = require('../utils/b2bDeliveryAddress');

const { addressScope } = require('../middleware/deliveryScope');
const router = express.Router();
const requestStatuses = ['pending', 'approved', 'rejected'];

function requireCustomer(req, res, next) {
  if (req.admin || req.user?.role !== 'b2b') {
    return res.status(403).json({ message: 'A B2B customer account is required' });
  }
  next();
}

function requireReviewer(req, res, next) {
  const admin = req.admin;
  const superAdmin = ['super_admin', 'superadmin'].includes(admin?.role);
  const adminPermission = admin?.role === 'b2b_admin' ||
    (['manager', 'normal_admin'].includes(admin?.role) &&
      admin.permissions?.includes('manage_b2b_verification'));
  if (!superAdmin && (!adminPermission || admin.targetSegment === 'B2C')) {
    return res.status(403).json({ message: 'B2B admin authorization is required' });
  }
  if (!superAdmin && admin.locationId && admin.locationId.toString() !== req.locationId) {
    return res.status(403).json({ message: 'Select your assigned location to review requests' });
  }
  next();
}

function deliveryProfile(user) {
  return {
    ...getDeliveryAddress(user),
    request: user.b2bAddressChangeRequest || null
  };
}

// Customer's current delivery address and latest request.
router.get('/', protect, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.user.role === 'b2c') {
    const address = require('../middleware/deliveryScope').customerAddress(req.user);
    return res.json({ address, scope: await addressScope(address) });
  }
  if (req.user.role !== 'b2b') return res.status(403).json({ message: 'Customer required' });
  const user = await req.user.constructor.findOne({ _id: req.user._id, role: 'b2b' })
    .select('+b2bAddressChangeRequest');
  if (!user) return res.status(404).json({ message: 'B2B customer not found' });
  const profile = deliveryProfile(user);
  const scope = user.isVerified ? await addressScope(profile.address) : null;
  res.json({ ...profile, scope });
});

router.put('/phone', protect, requireCustomer, async (req, res) => {
  const phone = parsePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ message: 'Enter a valid delivery contact phone number' });

  const user = await req.user.constructor.findOneAndUpdate(
    { _id: req.user._id, role: 'b2b' },
    { $set: { b2bDeliveryPhone: phone } },
    { returnDocument: 'after' }
  ).select('+b2bAddressChangeRequest');
  if (!user) return res.status(404).json({ message: 'B2B customer not found' });
  res.json(deliveryProfile(user));
});

router.post('/requests', protect, requireCustomer, async (req, res) => {
  const proposedAddress = parseAddress(req.body?.address);
  if (!proposedAddress) {
    return res.status(400).json({ message: 'Enter a street address, city, state and six-digit pincode' });
  }

  const UserModel = req.user.constructor;
  const customer = await UserModel.findOne({ _id: req.user._id, role: 'b2b' })
    .select('+b2bAddressChangeRequest');
  if (!customer) return res.status(404).json({ message: 'B2B customer not found' });
  const previousRequest = customer.b2bAddressChangeRequest;
  if (previousRequest?.status === 'pending') {
    return res.status(409).json({ message: 'An address change request is already pending review' });
  }
  const { address } = getDeliveryAddress(customer);
  if (address && ['address', 'city', 'state', 'pincode'].every(
    field => address[field].toLowerCase() === proposedAddress[field].toLowerCase()
  )) {
    return res.status(400).json({ message: 'This is already your approved address' });
  }

  const scope = await addressScope(proposedAddress);
  if (!scope) {
    return res.status(400).json({ message: 'Select an active city and enter a delivery pincode it serves' });
  }
  proposedAddress.locationId = scope.locationId;

  const user = await UserModel.findOneAndUpdate(
    {
      _id: req.user._id,
      role: 'b2b',
      'b2bAddressChangeRequest._id': previousRequest?._id || null,
      'b2bAddressChangeRequest.status': { $ne: 'pending' }
    },
    { $set: { b2bAddressChangeRequest: { proposedAddress, status: 'pending', requestedAt: new Date() } } },
    { returnDocument: 'after', runValidators: true }
  ).select('+b2bAddressChangeRequest');
  if (!user) return res.status(409).json({ message: 'The address request has changed. Refresh and try again.' });
  res.status(201).json(deliveryProfile(user));
});

router.get('/admin/requests', protect, requireReviewer, async (req, res) => {
  const { status = 'pending' } = req.query;
  if (!requestStatuses.includes(status)) return res.status(400).json({ message: 'Invalid request status' });
  const page = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
    return res.status(400).json({ message: 'Invalid page' });
  }
  const pageSize = 50;
  const selectFields = 'name email phone businessName businessAddress city state pincode savedAddresses b2bDeliveryAddress b2bDeliveryPhone b2bAddressChangeRequest';

  if (!req.locationId) {
    const { aggregateGET } = require('../utils/aggregator');
    const allUsers = await aggregateGET(
      'User',
      req,
      { role: 'b2b', 'b2bAddressChangeRequest.status': status },
      [],
      selectFields
    );
    allUsers.sort((a, b) => {
      const timeA = new Date(a?.b2bAddressChangeRequest?.requestedAt || 0).getTime();
      const timeB = new Date(b?.b2bAddressChangeRequest?.requestedAt || 0).getTime();
      return timeB - timeA;
    });
    const start = (page - 1) * pageSize;
    const paged = allUsers.slice(start, start + pageSize);
    return res.json({
      requests: paged.map(user => ({
        customer: { _id: user._id, name: user.name, email: user.email, businessName: user.businessName },
        locationId: user.locationId || null,
        locationName: user.locationName || 'Global',
        ...deliveryProfile(user)
      })),
      page,
      hasMore: allUsers.length > start + pageSize
    });
  }

  const users = await getModel('User', req)
    .find({ role: 'b2b', 'b2bAddressChangeRequest.status': status })
    .select(selectFields)
    .sort({ 'b2bAddressChangeRequest.requestedAt': -1, _id: 1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize + 1)
    .lean();
  res.json({
    requests: users.slice(0, pageSize).map(user => ({
      customer: { _id: user._id, name: user.name, email: user.email, businessName: user.businessName },
      ...deliveryProfile(user)
    })),
    page,
    hasMore: users.length > pageSize
  });
});

router.put('/admin/requests/:customerId/:requestId', protect, requireReviewer, async (req, res) => {
  const { customerId, requestId } = req.params;
  const { action, note } = req.body || {};
  if (![customerId, requestId].every(id => mongoose.isObjectIdOrHexString(id))) {
    return res.status(400).json({ message: 'Invalid customer or request ID' });
  }
  if (!['approve', 'reject'].includes(action)) {
    return res.status(400).json({ message: 'Action must be approve or reject' });
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > 500)) {
    return res.status(400).json({ message: 'Review note must be at most 500 characters' });
  }

  let UserModel = getModel('User', req);
  let customer = await UserModel.findOne({ _id: customerId, role: 'b2b' }).select('b2bAddressChangeRequest');
  if (!customer && !req.locationId) {
    const { findDocAcrossTenants } = require('../utils/aggregator');
    const found = await findDocAcrossTenants('User', customerId, req, { role: 'b2b' });
    if (found?.Model) {
      UserModel = found.Model;
      customer = await UserModel.findOne({ _id: customerId, role: 'b2b' }).select('b2bAddressChangeRequest');
    }
  }
  if (!customer) return res.status(404).json({ message: 'B2B customer not found' });
  const request = customer.b2bAddressChangeRequest;
  if (request?._id?.toString() !== requestId || request.status !== 'pending') {
    return res.status(409).json({ message: 'This address request is no longer pending' });
  }

  const updates = {
    'b2bAddressChangeRequest.status': action === 'approve' ? 'approved' : 'rejected',
    'b2bAddressChangeRequest.reviewedAt': new Date(),
    'b2bAddressChangeRequest.reviewedBy': req.admin._id,
    'b2bAddressChangeRequest.reviewNote': note?.trim() || ''
  };
  if (action === 'approve') {
    const address = request.proposedAddress.toObject();
    if (!await addressScope(address)) return res.status(400).json({ message: 'Address must have an active city and pincode' });
    Object.assign(updates, {
      b2bDeliveryAddress: address,
      businessAddress: address.address,
      city: address.city,
      state: address.state,
      pincode: address.pincode
    });
  }
  const updated = await UserModel.findOneAndUpdate(
    { _id: customerId, role: 'b2b', 'b2bAddressChangeRequest._id': requestId, 'b2bAddressChangeRequest.status': 'pending' },
    { $set: updates },
    { returnDocument: 'after', runValidators: true }
  ).select('+b2bAddressChangeRequest');
  if (!updated) return res.status(409).json({ message: 'This address request is no longer pending' });
  res.json(deliveryProfile(updated));
});

module.exports = router;
