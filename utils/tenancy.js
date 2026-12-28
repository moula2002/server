const mongoose = require('mongoose');
const { getCentralConn } = require('./db_manager');

const MappingSchema = new mongoose.Schema({
  pincode: { type: String, required: true, unique: true },
  dbName: { type: String, required: true },
  city: { type: String, required: true }
});

const syncToCentral = async (city, dbName, pincodes) => {
  try {
    const conn = await getCentralConn();
    const Mapping = conn.models.PincodeMapping || conn.model('PincodeMapping', MappingSchema);

    // pincodes can be a comma separated string or array
    const pcList = Array.isArray(pincodes) 
      ? pincodes 
      : pincodes.split(',').map(p => p.trim());

    for (const pc of pcList) {
      if (!pc) continue;
      // Upsert mapping
      await Mapping.findOneAndUpdate(
        { pincode: pc },
        { dbName, city },
        { upsert: true, returnDocument: 'after' }
      );
    }
    console.log(`Synced ${pcList.length} pincodes to central mapping for ${city}`);
  } catch (error) {
    console.error('Central Sync Error:', error);
    throw error;
  }
};

const removeFromCentral = async (pincodes) => {
  try {
    const conn = await getCentralConn();
    const Mapping = conn.models.PincodeMapping || conn.model('PincodeMapping', MappingSchema);
    
    const pcList = Array.isArray(pincodes) 
      ? pincodes 
      : pincodes.split(',').map(p => p.trim());

    await Mapping.deleteMany({ pincode: { $in: pcList } });
  } catch (error) {
    console.error('Central Removal Error:', error);
  }
};

module.exports = { syncToCentral, removeFromCentral };
