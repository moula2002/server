const mongoose = require('mongoose');
const { getCentralConn } = require('../utils/db_manager');

const DELIVERY_DAYS = [
    '1 Day',
    '2 Days',
    '3 Days',
    '4 Days',
    '5 Days',
    '6 Days',
    '7 Days',
    '8 Days',
    '9 Days',
    '10 Days',
];

const districtDeliveryInfoSchema = new mongoose.Schema(
    {
        deliveryDay: {
            type: String,
            required: [true, 'Delivery day is required'],
            enum: DELIVERY_DAYS,
            trim: true,
        },
        locationId: {
            type: mongoose.Schema.Types.ObjectId,
            required: [true, 'Location / District is required'],
            index: true,
        },
        locationName: {
            type: String,
            required: [true, 'Location name is required'],
            trim: true,
        },
        stateName: {
            type: String,
            default: '',
            trim: true,
        },
        dbName: {
            type: String,
            default: '',
            trim: true,
        },
        deliveryInfo: {
            type: String,
            required: [true, 'Delivery information is required'],
            trim: true,
            maxlength: 2000,
        },
        isActive: {
            type: Boolean,
            default: true,
            index: true,
        },
        createdBy: {
            type: String,
            default: '',
            trim: true,
        },
        updatedBy: {
            type: String,
            default: '',
            trim: true,
        },
    },
    {
        timestamps: true,
    }
);

districtDeliveryInfoSchema.index({ locationId: 1, deliveryDay: 1 }, { unique: true });
districtDeliveryInfoSchema.index({ deliveryDay: 1, isActive: 1 });

async function getDistrictDeliveryInfoModel() {
    const centralConn = await getCentralConn();
    return (
        centralConn.models.DistrictDeliveryInfo ||
        centralConn.model('DistrictDeliveryInfo', districtDeliveryInfoSchema)
    );
}

module.exports = {
    DELIVERY_DAYS,
    districtDeliveryInfoSchema,
    getDistrictDeliveryInfoModel,
};
