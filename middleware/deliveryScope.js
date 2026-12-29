const { resolveLocationContext, getActivePincodesForLocation } = require('../utils/aggregator');
const { getDeliveryAddress } = require('../utils/b2bDeliveryAddress');
const { normalizeCityName, isSellerAssignedToLocation } = require('../utils/sellerLocation');
const { protect } = require('./auth');

async function addressScope(address) {
  const pin = String(address?.pincode || '').trim();
  if (!address?.city || !/^\d{6}$/.test(pin)) return null;
  const ctx = await resolveLocationContext(address.locationId || address.city);
  if (!ctx || normalizeCityName(ctx.location.city) !== normalizeCityName(address.city)) return null;
  if (address.locationId && ctx.location.state &&
      ctx.location.state.trim().toLowerCase() !== String(address.state || '').trim().toLowerCase()) return null;
  const { codeSet } = await getActivePincodesForLocation(ctx.conn, ctx.location);
  return codeSet.has(pin) ? { locationId: ctx.locationId, dbName: ctx.dbName, pincode: pin } : null;
}

function customerAddress(user) {
  if (user.isBlocked) return null;
  if (user.role === 'b2b') return user.isVerified ? getDeliveryAddress(user).address : null;
  return user.savedAddresses?.find(a => a.isDefault);
}

async function checkScope(req, res, next) {
  const deny = message => res.status(403).json({ message });
  const path = req.path.toLowerCase();
  const catalog = /^\/api\/(products|categories|subcategories)(\/|$)/.test(path);
  if (req.admin) {
    if (!req.branch && !req.globalAdmin) return deny('Select your assigned location');
    if (req.user.role === 'sales' && catalog && req.method !== 'GET') return deny('Admin required');
    if (req.user.role === 'sales' && !catalog && !path.startsWith('/api/orders')) return deny('Admin required');
    return next();
  }
  if (req.user.role === 'seller') {
    if (!req.branch || !isSellerAssignedToLocation(req.user, req.branch, { sellerSourceDbName: req.dbName })) return deny('Seller location mismatch');
    if (catalog && (req.method === 'GET' || path.startsWith('/api/products'))) return next();
    return deny('Admin required');
  }
  const sellerCatalog = req.method === 'GET' && /^\/api\/sellers\/[a-f0-9]{24}\/products\/?$/.test(path);
  if (!['b2b', 'b2c'].includes(req.user.role) ||
      (!catalog && !sellerCatalog && !path.startsWith('/api/orders')) ||
      (catalog && !['GET', 'HEAD'].includes(req.method) && !/^\/api\/products\/calculate-pric(e|ing)\/?$/.test(path))) {
    return deny('Unauthorized operation');
  }
  const address = customerAddress(req.user);
  const scope = await addressScope(address);
  if (!scope || scope.locationId !== req.branch?.locationId) return deny('Refresh your approved delivery address');
  const hints = [req.headers['x-tenant-id'], req.headers['x-location'], req.headers['x-location-id'],
    req.headers['x-db-name'], req.query.locationId, req.query.location, req.query.dbName,
    req.body?.locationId, req.body?.location, req.body?.dbName];
  for (const hint of hints) {
    if (hint != null && hint !== scope.locationId && hint !== scope.dbName &&
        (typeof hint !== 'string' || (await resolveLocationContext(hint))?.locationId !== scope.locationId)) {
      return deny('Location mismatch');
    }
  }
  for (const pin of [req.headers['x-pincode'], req.query.pincode, req.body?.pincode, req.body?.shippingAddress?.pincode]) {
    if (pin != null && String(pin) !== scope.pincode) return deny('Pincode mismatch');
  }
  req.delivery = scope;
  req.portal = req.user.role.toUpperCase();
  res.set('Cache-Control', 'private, no-store');
  next();
}

function deliveryScope(req, res, next) {
  return protect(req, res, () => checkScope(req, res, next).catch(next));
}

module.exports = { addressScope, customerAddress, deliveryScope };
