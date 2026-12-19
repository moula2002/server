const deliveryPricingModel = require('../models/DeliveryPricing');
const { round2 } = require('./pricing');

const normalize = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
const cityName = value => normalize(value).replace(/^bangalore$/, 'bengaluru');
const validMoney = value => Number.isFinite(value) && value >= 0 &&
  Number.isSafeInteger(Math.round(value * 100)) && round2(value) === value;

function validatePricing(input) {
  if (!Number.isSafeInteger(input?.revision) || input.revision < 0 || !Array.isArray(input.rules) ||
      typeof input.freeDeliveryEnabled !== 'boolean' || !validMoney(input.freeDeliveryThreshold)) {
    throw new Error('Check the delivery rules and free delivery threshold.');
  }
  const active = new Set();
  const rules = input.rules.map(rule => {
    if (!['default', 'state', 'city', 'pincode'].includes(rule?.scope) ||
        typeof rule.enabled !== 'boolean' || !validMoney(rule.charge)) {
      throw new Error('Each rule needs a non-negative charge with up to two decimal places.');
    }
    const { scope, enabled, charge } = rule;
    const result = { scope, enabled, charge };
    let keys = ['default'];
    if (scope === 'state' || scope === 'city') {
      if (typeof rule.state !== 'string' || !rule.state.trim()) throw new Error('Select a state.');
      result.state = rule.state.trim();
      keys = ['state/' + normalize(result.state)];
      if (scope === 'city') {
        if (typeof rule.city !== 'string' || !rule.city.trim()) throw new Error('Select a city.');
        result.city = rule.city.trim();
        keys = ['city/' + normalize(result.state) + '/' + cityName(result.city)];
      }
    }
    if (scope === 'pincode') {
      if (!Array.isArray(rule.pincodes) || !rule.pincodes.length ||
          rule.pincodes.some(pin => typeof pin !== 'string' || !/^[1-9]\d{5}$/.test(pin.trim()))) {
        throw new Error('Enter valid six-digit PIN codes.');
      }
      result.pincodes = [...new Set(rule.pincodes.map(pin => pin.trim()))];
      keys = result.pincodes;
    }
    if (enabled) {
      for (const key of keys) {
        if (active.has(key)) throw new Error('An enabled rule already covers ' + key + '.');
        active.add(key);
      }
    }
    return result;
  });
  return { rules, freeDeliveryEnabled: input.freeDeliveryEnabled, freeDeliveryThreshold: input.freeDeliveryThreshold };
}

async function readPricing() {
  const Pricing = await deliveryPricingModel();
  return await Pricing.findById('b2b').lean() || {
    revision: 0, rules: [], freeDeliveryEnabled: false, freeDeliveryThreshold: 0
  };
}

function calculateDelivery(pricing, address, subtotal) {
  const matches = {};
  for (const rule of pricing.rules) {
    if (!rule.enabled) continue;
    if (rule.scope === 'pincode' && !rule.pincodes.includes(address.pincode)) continue;
    if (['state', 'city'].includes(rule.scope) && normalize(rule.state) !== normalize(address.state)) continue;
    if (rule.scope === 'city' && cityName(rule.city) !== cityName(address.city)) continue;
    matches[rule.scope] = rule.charge;
  }
  const regularCharge = matches.pincode ?? matches.city ?? matches.state ?? matches.default ?? 0;
  const threshold = pricing.freeDeliveryEnabled && pricing.freeDeliveryThreshold > 0
    ? pricing.freeDeliveryThreshold : null;
  const freeDelivery = threshold !== null && subtotal >= threshold;
  const deliveryCharge = freeDelivery ? 0 : regularCharge;
  const totalAmount = round2(subtotal + deliveryCharge);
  if (!validMoney(subtotal) || !validMoney(totalAmount)) throw new Error('Invalid order amount.');
  return {
    subtotal, deliveryCharge, totalAmount, freeDelivery, freeDeliveryThreshold: threshold,
    remainingForFreeDelivery: threshold && regularCharge > 0 ? Math.max(0, round2(threshold - subtotal)) : 0
  };
}

async function priceOrder(role, address, amount) {
  const pricing = role === 'b2b' ? await readPricing() : { rules: [] };
  return calculateDelivery(pricing, address, round2(amount));
}

module.exports = { readPricing, validatePricing, calculateDelivery, priceOrder };
