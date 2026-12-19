const mongoose = require('mongoose');
const { getCentralConn } = require('../utils/db_manager');

const ruleSchema = new mongoose.Schema({
  scope: { type: String, enum: ['default', 'state', 'city', 'pincode'], required: true },
  state: String,
  city: String,
  pincodes: [String],
  charge: { type: Number, required: true, min: 0 },
  enabled: { type: Boolean, required: true }
}, { _id: false });

const schema = new mongoose.Schema({
  _id: String,
  revision: { type: Number, required: true },
  freeDeliveryEnabled: Boolean,
  freeDeliveryThreshold: { type: Number, min: 0 },
  rules: [ruleSchema]
}, { versionKey: false });

module.exports = async function deliveryPricingModel() {
  const connection = await getCentralConn();
  return connection.models.DeliveryPricing || connection.model('DeliveryPricing', schema);
};
