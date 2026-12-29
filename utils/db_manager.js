const mongoose = require('mongoose');
const {
  connectPrimary,
  getDatabaseConnection,
  getCentralConn,
  getManagedConnections,
  getConnectionStats
} = require('./mongo_manager');

const inFlightLocationPromises = new Map();

const resolveAndConnectLocation = async (locationId, customName = null) => {
  // Normalize/Sanitize locationId
  let sanitizedLocation = (locationId || customName || '').trim().toLowerCase();

  // Strip 'loc-' prefix if present (e.g. loc-6a1019f93bc692d82a2e4a7e -> 6a1019f93bc692d82a2e4a7e)
  let cleanLocationId = (locationId || '').trim();
  if (sanitizedLocation.startsWith('loc-')) {
    cleanLocationId = cleanLocationId.substring(4);
    sanitizedLocation = sanitizedLocation.substring(4);
  }

  let resolvedDbNameFromDoc = null;
  if (!customName && mongoose.Types.ObjectId.isValid(cleanLocationId) && cleanLocationId.length === 24) {
    try {
      console.log(`[Multi-Tenant] Resolving ObjectId: ${cleanLocationId}`);
      const centralConn = await getCentralConn();
      const LocationModel = centralConn.models.Location || centralConn.model('Location', require('../models/Location').schema);
      let locationDoc = await LocationModel.findById(cleanLocationId);
      if (!locationDoc) {
        const DefaultLocation = require('../models/Location');
        locationDoc = await DefaultLocation.findById(cleanLocationId).catch(() => null);
      }
      console.log(`[Multi-Tenant] Found locationDoc in central:`, !!locationDoc);
      if (locationDoc) {
        if (locationDoc.dbName) {
          resolvedDbNameFromDoc = locationDoc.dbName.trim().toLowerCase();
        } else if (locationDoc.name && locationDoc.name.toLowerCase().startsWith('zudo-')) {
          resolvedDbNameFromDoc = locationDoc.name.trim().toLowerCase();
        } else if (locationDoc.city) {
          sanitizedLocation = locationDoc.city.toLowerCase().replace(/\s+/g, '-');
          console.log(`[Multi-Tenant] Resolved city to: ${sanitizedLocation}`);
        }
      }
    } catch (err) {
      console.error('[Multi-Tenant] Error resolving Location ID to city name:', err);
    }
  }

  while (sanitizedLocation.startsWith('zudo-zudo-')) {
    sanitizedLocation = sanitizedLocation.replace('zudo-zudo-', 'zudo-');
  }

  // Determine target database name
  let dbName;
  if (customName) {
    dbName = customName.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  } else if (resolvedDbNameFromDoc) {
    dbName = resolvedDbNameFromDoc;
  } else {
    // If it starts with zudo-, use it directly (e.g. "zudo-bengaluru")
    if (sanitizedLocation.startsWith('zudo-')) {
      dbName = sanitizedLocation;
    } else if (sanitizedLocation === 'zudodb') {
      dbName = 'zudodb';
    } else {
      // Otherwise, prefix with zudo- (e.g. "bengaluru" -> "zudo-bengaluru")
      dbName = `zudo-${sanitizedLocation}`;
    }
  }

  // Double check that we never have a "zudo-zudo-" prefix in the final dbName
  while (dbName.startsWith('zudo-zudo-')) {
    dbName = dbName.replace('zudo-zudo-', 'zudo-');
  }

  // Map Bangalore to Bengaluru explicitly to fix database mismatch
  if (dbName === 'zudo-bangalore') {
    dbName = 'zudo-bengaluru';
  }

  const managed = getManagedConnections();
  if (managed[dbName]) {
    return managed[dbName];
  }

  console.log(`[Multi-Tenant] Switching to shared-pool database: ${dbName}`);
  return getDatabaseConnection(dbName);
};

/**
 * Connect to a specific location-based database on the shared cluster pool.
 * Concurrent calls for the same location share one in-flight resolution promise.
 * @param {string} locationId - The unique ID or name of the location
 * @param {string|null} [customName] - Optional explicit database name
 * @returns {Promise<mongoose.Connection>}
 */
const connectDBByLocation = async (locationId, customName = null) => {
  if (!locationId && !customName) {
    return connectPrimary();
  }

  const cacheKey = `${String(locationId || '').trim().toLowerCase()}|${String(customName || '').trim().toLowerCase()}`;
  if (inFlightLocationPromises.has(cacheKey)) {
    return inFlightLocationPromises.get(cacheKey);
  }

  const promise = resolveAndConnectLocation(locationId, customName);
  inFlightLocationPromises.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    inFlightLocationPromises.delete(cacheKey);
  }
};

const getTenantConnections = () => getManagedConnections();

module.exports = {
  connectDBByLocation,
  getTenantConnections,
  getCentralConn,
  getConnectionStats
};
