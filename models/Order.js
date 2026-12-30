const mongoose = require('mongoose');

const couponSnapshotSchema = new mongoose.Schema({
  couponId: { type: mongoose.Schema.Types.ObjectId, default: null },
  code: { type: String, default: null },
  name: { type: String, default: null },
  discountType: { type: String, enum: ['percentage', 'flat'], default: null },
  discountValue: { type: Number, default: 0 },
  minPurchaseAmount: { type: Number, default: 0 },
  maxDiscountAmount: { type: Number, default: null },
  discountAmount: { type: Number, default: 0 },
  originalProductSubtotal: { type: Number, default: 0 },
  finalProductSubtotal: { type: Number, default: 0 },
  finalPayableAmount: { type: Number, default: 0 },
  appliedAt: { type: Date, default: null }
}, { _id: false });

const orderSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  type: {
    type: String,
    enum: ['b2b', 'b2c']
  },
  locationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Location',
    default: null
  },
  items: [{
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Product'
    },
    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null
    },
    variantSize: {
      type: String,
      default: null
    },
    name: String,
    quantity: {
      type: Number,
      required: true
    },
    price: {
      type: Number,
      required: true
    },
    normalPrice: {
      type: Number,
      default: 0
    },
    commissionType: { type: String, default: 'flat' },
    commissionValue: { type: Number, default: 0 },
    commissionRate: { type: Number, default: 0 },
    commissionAmount: { type: Number, default: 0 },
    unitCommission: { type: Number, default: 0 },
    totalCommission: { type: Number, default: 0 },
    // Section 9 Immutable Pricing Snapshot
    packagingType: { type: String, default: null },
    measurementBasis: { type: String, default: null },
    measurementUnit: { type: String, default: null },
    productUnitSize: { type: Number, default: 1 },
    unitSize: { type: Number, default: 1 },
    sellerPriceBasis: { type: String, default: 'per_unit' },
    sellerPricePerBaseUnit: { type: Number, default: 0 },
    sellerPricePerPackage: { type: Number, default: 0 },
    sellerPricePerProductUnit: { type: Number, default: 0 },
    adminCommissionRate: { type: Number, default: 0 },
    adminCommissionPerBaseUnit: { type: Number, default: 0 },
    commissionMeasurementUnit: { type: String, default: null },
    commissionPerPackage: { type: Number, default: 0 },
    commissionPerProductUnit: { type: Number, default: 0 },
    orderedQuantity: { type: Number, default: 1 },
    totalMeasurementQuantity: { type: Number, default: 0 },
    totalMeasurement: { type: Number, default: null },
    totalSellerAmount: { type: Number, default: 0 },
    totalSellerPrice: { type: Number, default: 0 },
    gstRate: { type: Number, default: 0 },
    gstPercent: { type: Number, default: 0 },
    gstAmount: { type: Number, default: 0 },
    totalGst: { type: Number, default: 0 },
    finalCustomerAmount: { type: Number, default: 0 },
    finalCustomerPrice: { type: Number, default: 0 },
    customerUnitBasePrice: { type: Number, default: 0 },
    unitCustomerPrice: { type: Number, default: 0 },
    sellingUnit: { type: String, default: null },
    commissionBasis: { type: String, default: null },
    sellerUnitPrice: { type: Number, default: 0 },
    availableStock: { type: Number },
    stockTotalCommission: { type: Number },
    image: String,
    seller: {
      sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller' },
      name: String,
      phone: String,
      address: String,
      lat: Number,
      lng: Number
    },
    // Add nested product for frontend compatibility
    product: {
      name: String,
      image: String,
      imageUrl: String
    },
    unit: { type: String, default: null },
    totalProductWeight: { type: Number, default: 0 },
    note: { type: String, default: null },
    returnStatus: { 
      type: String, 
      enum: ['None', 'Return Requested', 'Return Approved', 'Return Rejected', 'Picked Up from Customer', 'Returned to Seller'], 
      default: 'None' 
    },
    returnReason: { type: String, default: null },
    returnComment: { type: String, default: null },
    returnImage: { type: String, default: null },
    refundAccountName: { type: String, default: null },
    refundBankName: { type: String, default: null },
    refundAccountNumber: { type: String, default: null },
    refundIfscCode: { type: String, default: null }
  }],
  deliveryCharge: { type: Number, min: 0, default: 0, immutable: true },
  totalAmount: {
    type: Number,
    required: true
  },
  totalAmountWithoutCommissions: {
    type: Number,
    default: 0
  },
  totalCommissionAmount: {
    type: Number,
    default: 0
  },
  totalGstAmount: {
    type: Number,
    default: 0
  },
  originalSubtotal: {
    type: Number,
    min: 0,
    default: 0,
    immutable: true
  },
  couponDiscount: {
    type: Number,
    min: 0,
    default: 0,
    immutable: true
  },
  finalProductSubtotal: {
    type: Number,
    min: 0,
    default: 0,
    immutable: true
  },
  coupon: {
    type: couponSnapshotSchema,
    default: null,
    immutable: true
  },
  shippingAddress: {
    name: String,
    phone: String,
    address: String,
    city: String,
    pincode: String,
    state: String,
    lat: Number,
    lng: Number
  },
  paymentMethod: {
    type: String,
    required: true
  },
  paymentStatus: {
    type: String,
    default: 'Pending' // Customer Payment Status: Pending, Paid, Completed, Failed, Refunded
  },
  // COD Payment Management
  codCollectionStatus: {
    type: String,
    // Keep Partial valid for orders recorded before full balance collection was required.
    enum: ['Not Collected', 'Pending', 'Partial', 'Collected', 'Verified', 'Disputed', 'Failed', 'Cancelled'],
    default: 'Not Collected'
  },
  codCollectedAmount: {
    type: Number,
    default: 0
  },
  codAssignedAt: {
    type: Date,
    default: null
  },
  codCollectionHistory: [{
    amount: { type: Number, default: 0 },
    collectorId: { type: mongoose.Schema.Types.ObjectId },
    collectorName: { type: String, default: null },
    collectorRole: { type: String, default: null },
    status: { type: String, default: 'Pending' },
    notes: { type: String, default: '' },
    collectedAt: { type: Date, default: Date.now }
  }],
  codCollectedAt: {
    type: Date,
    default: null
  },
  codCollectedBy: {
    id: { type: mongoose.Schema.Types.ObjectId },
    name: { type: String, default: null },
    role: { type: String, default: null }
  },
  codVerifiedAt: {
    type: Date,
    default: null
  },
  codVerifiedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    name: { type: String, default: null }
  },
  codReference: {
    type: String,
    default: null
  },
  codRemarks: {
    type: String,
    default: null
  },
  // Online Payment Management
  onlinePaymentGateway: {
    type: String,
    default: null
  },
  onlineTransactionId: {
    type: String,
    default: null
  },
  onlinePaymentStatus: {
    type: String,
    enum: ['Pending', 'Verified', 'Failed', 'Refunded'],
    default: 'Pending'
  },
  onlineVerifiedAt: {
    type: Date,
    default: null
  },
  onlineVerifiedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    name: { type: String, default: null }
  },
  onlineRemarks: {
    type: String,
    default: null
  },
  // Seller Settlement Status (distinct from customer payment and COD collection)
  sellerSettlementStatus: {
    type: String,
    enum: ['Pending', 'Approved', 'Processing', 'Partially Settled', 'Settled', 'Rejected'],
    default: 'Pending'
  },
  sellerSettledAmount: {
    type: Number,
    default: 0
  },
  sellerSettledAt: {
    type: Date,
    default: null
  },
  sellerSettlementRemarks: {
    type: String,
    default: null
  },
  driverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Driver'
  },
  cashPersonId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CashCollector'
  },
  pickupCode: {
    type: String
  },
  pickupCodeExpiresAt: {
    type: Date,
    default: null
  },
  pickupCodeVerifiedAt: {
    type: Date,
    default: null
  },
  sellerPickups: [{
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller' },
    status: { type: String, default: 'Pending' },
    pickupCode: String
  }],
  deliveryOtp: {
    type: String,
    default: null
  },
  deliveryOtpExpiresAt: {
    type: Date,
    default: null
  },
  deliveryOtpCreatedAt: {
    type: Date,
    default: null
  },
  deliveryOtpAttempts: {
    type: Number,
    default: 0
  },
  deliveryOtpResendCount: {
    type: Number,
    default: 0
  },
  deliveryOtpLastResentAt: {
    type: Date,
    default: null
  },
  deliveryOtpVerifiedAt: {
    type: Date,
    default: null
  },
  codCashCredited: {
    type: Boolean,
    default: false
  },
  codCashCreditedAt: {
    type: Date,
    default: null
  },
  deliveredAt: {
    type: Date,
    default: null
  },
  cancelledAt: {
    type: Date,
    default: null
  },
  cancellationReason: {
    type: String,
    default: null
  },
  returnReason: {
    type: String,
    default: null
  },
  returnImage: {
    type: String,
    default: null
  },
  returnComment: {
    type: String,
    default: null
  },
  returnStatus: { 
    type: String, 
    enum: ['None', 'Pending', 'Requested', 'Return Requested', 'Approved', 'Return Approved', 'Rejected', 'Return Rejected', 'Return Picked Up', 'Picked Up from Customer', 'Return Completed', 'Returned to Seller', 'Completed'], 
    default: 'None' 
  },
  returnImages: [{ type: String }],
  returnRequestedAt: { type: Date, default: null },
  returnApprovedAt: { type: Date, default: null },
  returnApprovedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    name: String,
    email: String
  },
  returnRejectedAt: { type: Date, default: null },
  returnRejectedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    name: String,
    email: String
  },
  returnRejectionReason: { type: String, default: null },
  returnDriverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Driver',
    default: null
  },
  returnCustomerOtp: {
    type: String,
    default: null
  },
  returnCustomerOtpExpiresAt: {
    type: Date,
    default: null
  },
  returnCustomerOtpAttempts: {
    type: Number,
    default: 0
  },
  returnCustomerOtpVerifiedAt: {
    type: Date,
    default: null
  },
  sellerReturnPickups: [{
    sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller' },
    status: { type: String, enum: ['Pending', 'Returned to Seller'], default: 'Pending' },
    returnOtp: { type: String, default: null },
    returnOtpExpiresAt: { type: Date, default: null },
    returnOtpAttempts: { type: Number, default: 0 },
    returnOtpVerifiedAt: { type: Date, default: null }
  }],
  orderStatus: {
    type: String,
    enum: ['Pending', 'Packed', 'Picked Up', 'Processing', 'Shipped', 'Out for Delivery', 'Delivered', 'Cancelled', 'Returned', 'Assigned', 'Accepted', 'Confirmed', 'Rejected', 'Rejected by Seller', 'Return Requested', 'Return Approved', 'Return Rejected', 'Return Driver Assigned', 'Out for Return', 'Return Picked Up', 'Partially Returned'],
    default: 'Pending'
  },
  paymentScreenshot: {
    type: String
  },
  paidAt: {
    type: Date
  },
  deliverySlot: {
    id: String,
    startTime: String,
    endTime: String
  },
  expectedDeliveryDate: {
    type: Date,
    default: null
  },
  expectedDeliveryDateKey: {
    type: String,
    default: null
  },
  expectedDeliveryDayLabel: {
    type: String,
    default: null
  },
  deliveryScheduleMessage: {
    type: String,
    default: null
  },
  isSameDayDelivery: {
    type: Boolean,
    default: null
  },
  deliveryCutoffApplied: {
    type: Boolean,
    default: false
  },
  placedBySalesAssociate: {
    type: Boolean,
    default: false
  },
  salesAssociateId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    default: null
  },
  salesAssociateName: String,
  salesDeliveryOtpIssued: Boolean,
  salesDeliveryOtpHash: { type: String, select: false },
  salesDeliveryOtpEncrypted: { type: String, select: false },
  isPrinted: {
    type: Boolean,
    default: false
  },
  qrCodeDoc: {
    type: String,
    default: null
  },
  qrOption: {
    type: String,
    default: null
  },
  route1: {
    type: String,
    default: null
  },
  route2: {
    type: String,
    default: null
  },
  route3: {
    type: String,
    default: null
  },
  orderNumber: {
    type: Number,
    unique: true,
    sparse: true,
    index: true
  },
  orderRef: {
    type: String,
    default: null
  },
  invoiceNumber: {
    type: String,
    default: null
  },
  invoiceSequence: {
    type: Number,
    default: null
  },
  stockRestored: {
    type: Boolean,
    default: false
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, { timestamps: true });

orderSchema.index({ 'items.seller.sellerId': 1, createdAt: -1 });
orderSchema.index({ 'items.productId': 1, createdAt: -1 });

module.exports = mongoose.model('Order', orderSchema);
