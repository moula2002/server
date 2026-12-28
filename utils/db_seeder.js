const Admin = require('../models/Admin');
const Category = require('../models/Category');
const SubCategory = require('../models/SubCategory');
const User = require('../models/User');
const Location = require('../models/Location');

/**
 * Seed a new location database with original data from the main database
 * @param {mongoose.Connection} connection - The dynamic mongoose connection
 * @param {string} locationId - The location ID (for logging)
 */
const seedLocationDB = async (connection, locationId) => {
  try {
    const AdminModel = connection.models.Admin || connection.model('Admin', Admin.schema);
    const CategoryModel = connection.models.Category || connection.model('Category', Category.schema);
    const SubCategoryModel = connection.models.SubCategory || connection.model('SubCategory', SubCategory.schema);
    const UserModel = connection.models.User || connection.model('User', User.schema);
    const LocationModel = connection.models.Location || connection.model('Location', Location.schema);

    console.log(`[Seeder] Copying original data from main database to location: ${locationId}`);

    // 1. Fetch data from main database (default connection)
    // We use .lean() to get plain JavaScript objects and avoid Mongoose overhead/middleware
    const [admins, categories, subcategories, users, locations] = await Promise.all([
      Admin.find().lean(),
      Category.find().lean(),
      SubCategory.find().lean(),
      User.find().lean(),
      Location.find().lean()
    ]);

    // 2. Seed each collection independently & idempotently so one collection error never skips Categories/SubCategories
    const safeCopyCollection = async (label, TargetModel, docs) => {
      if (!docs || docs.length === 0) return 0;
      try {
        const existingIds = new Set(
          (await TargetModel.find({}, { _id: 1 }).lean()).map(d => String(d._id))
        );
        const missing = docs.filter(d => !existingIds.has(String(d._id)));
        if (missing.length > 0) {
          await TargetModel.insertMany(missing, { ordered: false });
        }
        console.log(`[Seeder] Synced ${missing.length} ${label} to location ${locationId} (already had ${existingIds.size})`);
        return missing.length;
      } catch (colErr) {
        console.warn(`[Seeder] Non-blocking partial error syncing ${label} for ${locationId}:`, colErr.message);
        return 0;
      }
    };

    await safeCopyCollection('Categories', CategoryModel, categories);
    await safeCopyCollection('SubCategories', SubCategoryModel, subcategories);
    await safeCopyCollection('Locations', LocationModel, locations);
    await safeCopyCollection('Admins', AdminModel, admins);
    await safeCopyCollection('Users', UserModel, users);

  } catch (error) {
    console.error(`[Seeder] Error syncing data for location ${locationId}:`, error);
    throw error;
  }
};

module.exports = { seedLocationDB };

