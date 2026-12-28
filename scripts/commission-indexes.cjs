// Run from server/. Default is a read-only inventory. --apply changes indexes only.
require('dotenv').config();
const mongoose = require('mongoose');
const { resolveLocationDbName } = require('../utils/aggregator');
const apply = process.argv.includes('--apply');
const target = { locationId: 1, categoryId: 1, unit: 1, pincode: 1 };
const obsolete = ['categoryId_1_unit_1', 'categoryId_1_unit_1_pincode_1'];

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI required');
  await mongoose.connect(process.env.MONGODB_URI, { autoCreate: false, autoIndex: false });
  const central = mongoose.connection.useDb('zudo-central');
  const locations = await central.collection('locations').find({isActive:{$ne:false}}).toArray();
  for (const loc of locations) {
    const dbName = resolveLocationDbName(loc);
    if (!dbName || !dbName.startsWith('zudo-') || dbName === 'zudo-central') throw new Error('Verify DB for '+loc._id);
    const db = mongoose.connection.useDb(dbName).db;
    if (!await db.listCollections({name:'commissions'}).hasNext()) continue;
    const rules = db.collection('commissions');
    const indexes = await rules.indexes();
    const old = indexes.filter(i => i.unique && obsolete.includes(i.name) &&
      Object.entries(i.key).map(pair=>pair.join('_')).join('_') === i.name);
    console.log(dbName, {
      oldIndexes: old.map(i=>i.name),
      missingLocation: await rules.countDocuments({locationId:null}),
      unscopedPins: await rules.countDocuments({pincode:{$in:[null,'','All','all']}}),
      sellerlessProducts: await db.collection('products').countDocuments({sellerId:null})
    });
    if (apply) {
      await rules.createIndex(target, {unique:true});
      for (const index of old) await rules.dropIndex(index.name);
    }
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>mongoose.disconnect());
