const addressFields = ['address', 'city', 'state', 'pincode'];
const clean = value => typeof value === 'string' ? value.trim() : '';

function parseAddress(input) {
  const address = Object.fromEntries(addressFields.map(field => [field, clean(input?.[field])]));
  if (!address.address || !address.city || !address.state || !/^\d{6}$/.test(address.pincode)) return null;
  if (address.address.length > 500 || address.city.length > 100 || address.state.length > 100) return null;

  if (input.locationId != null) {
    const locationId = String(input.locationId);
    if (!/^[a-f0-9]{24}$/i.test(locationId)) return null;
    address.locationId = locationId;
  }

  const { lat, lng } = input;
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    Object.assign(address, { lat, lng });
  }
  return address;
}

function parsePhone(input) {
  const phone = clean(input).replace(/[\s()-]/g, '');
  return /^\+?\d{7,15}$/.test(phone) ? phone : null;
}

function getDeliveryAddress(user) {
  const savedAddresses = user.savedAddresses || [];
  const saved = savedAddresses.find(a => a.isDefault && clean(a.address)) ||
    savedAddresses.find(a => clean(a.address));
  const registered = parseAddress({
    address: user.businessAddress,
    city: user.city,
    state: user.state,
    pincode: user.pincode
  });
  const address = parseAddress(user.b2bDeliveryAddress) || registered || parseAddress({
    address: saved?.address,
    city: saved?.city || user.city,
    state: saved?.state || user.state,
    pincode: saved?.pincode || user.pincode,
    lat: saved?.lat,
    lng: saved?.lng
  });
  const phone = user.b2bDeliveryPhone || user.phone || saved?.phone || '';
  return { address: address ? { ...address, name: user.name, phone, isDefault: true } : null, phone };
}

function resolveShippingAddress(user, submitted, { checkSnapshot = true } = {}) {
  const { address, phone } = getDeliveryAddress(user);
  if (!address) {
    return { status: 409, message: 'An approved B2B delivery address is required before checkout' };
  }
  if (checkSnapshot && addressFields.some(field =>
    submitted?.[field] !== undefined && clean(submitted[field]).toLowerCase() !== address[field].toLowerCase()
  )) {
    return { status: 409, message: 'Use your approved delivery address. Refresh checkout if it has changed.' };
  }
  const deliveryPhone = parsePhone(submitted?.phone ?? phone);
  if (!deliveryPhone) return { status: 400, message: 'Enter a valid delivery contact phone number' };

  const { isDefault, ...shippingAddress } = address;
  return { shippingAddress: { ...shippingAddress, phone: deliveryPhone } };
}

module.exports = { parseAddress, parsePhone, getDeliveryAddress, resolveShippingAddress };
