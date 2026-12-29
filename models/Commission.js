const mongoose = require('mongoose');

const commissionSchema = new mongoose.Schema({
  categoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Category',
    required: true
  },
  unit: {
    type: String,
    required: true,
    trim: true
  },
  commissionBasis: {
    type: String, // e.g. 'KG', 'LTR', 'G', 'ML'
    default: null
  },
  commissionRate: {
    type: Number,
    default: null
  },
  commissionStatus: {
    type: String,
    enum: ['Active', 'Inactive'],
    default: 'Active'
  },
  commissionType: {
    type: String,
    enum: ['percentage', 'flat'],
    default: 'percentage'
  },
  commissionValue: {
    type: Number,
    required: true,
    default: 0
  },
  pincode: {
    type: String,
    default: 'All',
    trim: true
  },
  locationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Location',
    default: null
  },
  locationName: {
    type: String,
    default: null
  }
}, { timestamps: true });

// Branch-specific rules can coexist even when a collection has legacy records.
commissionSchema.index({ locationId: 1, categoryId: 1, unit: 1, pincode: 1 }, { unique: true });

module.exports = mongoose.model('Commission', commissionSchema);
