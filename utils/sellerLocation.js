const mongoose = require('mongoose');

function normalizeDbName(val) {
  if (!val) return '';
  let s = String(val).trim().toLowerCase();
  while (s.startsWith('zudo-zudo-')) {
    s = s.replace('zudo-zudo-', 'zudo-');
  }
  if (s === 'zudo-bangalore') return 'zudo-bengaluru';
  return s;
}

function normalizeCityName(val) {
  if (!val) return '';
  const s = String(val).trim().toLowerCase();
  if (s === 'bangalore') return 'bengaluru';
  return s;
}

function extractIdStr(val) {
  if (!val) return '';
  if (typeof val === 'object') {
    const inner = val._id || val.id || val.locationId;
    if (inner && inner !== val) return extractIdStr(inner);
  }
  const str = String(val).trim();
  if (!str || str === '[object Object]' || str === 'null' || str === 'undefined') return '';
  return str;
}

function buildTargetLocation(input = {}) {
  if (!input) return { locationId: '', dbName: '', city: '', name: '' };
  const locObj = input.location && typeof input.location === 'object' ? input.location : input;
  const rawId = extractIdStr(input.locationId || locObj._id || locObj.id);
  const locationId = (mongoose.Types.ObjectId.isValid(rawId) && rawId.length === 24) ? rawId : '';
  const city = normalizeCityName(input.city || input.locationName || locObj.city || locObj.locationName);
  const nameLower = String(locObj.name || input.name || '').trim().toLowerCase();

  let rawDb = input.dbName || locObj.dbName || (nameLower.startsWith('zudo-') ? nameLower : '');
  if (!rawDb && rawId && rawId.toLowerCase().startsWith('zudo-')) {
    rawDb = rawId;
  }
  if (!rawDb && city) {
    rawDb = `zudo-${city.replace(/\s+/g, '-')}`;
  }

  return {
    locationId,
    dbName: normalizeDbName(rawDb),
    city,
    name: nameLower
  };
}

function matchesLocationEntry(entry, targetLocation) {
  if (!entry || !targetLocation) return false;
  const target = targetLocation.dbName !== undefined ? targetLocation : buildTargetLocation(targetLocation);

  if (typeof entry === 'string') {
    const raw = entry.trim();
    if (!raw) return false;
    if (target.locationId && raw === target.locationId) return true;
    if (target.dbName && normalizeDbName(raw) === target.dbName) return true;
    if (target.city && normalizeCityName(raw) === target.city) return true;
    return false;
  }

  const entryId = extractIdStr(entry.locationId || entry._id || entry.id);
  const entryCity = normalizeCityName(entry.locationName || entry.city);
  const entryNameLower = String(entry.name || '').trim().toLowerCase();
  const entryDb = normalizeDbName(
    entry.dbName || (entryNameLower.startsWith('zudo-') ? entryNameLower : '')
  );

  if (entryId && target.locationId && entryId === target.locationId) return true;
  if (entryDb && target.dbName && entryDb === target.dbName) return true;
  if (entryCity && target.city && entryCity === target.city) return true;
  return false;
}

/**
 * Determines whether a seller document belongs to the target location.
 * - Uses assignedLocations when populated.
 * - Falls back to primary seller locationId/dbName/locationName when present.
 * - For legacy sellers with no explicit location metadata, permits only when loaded from the target tenant DB itself.
 */
function isSellerAssignedToLocation(sellerDoc, targetLocation, options = {}) {
  if (!sellerDoc || !targetLocation) return false;
  const target = buildTargetLocation(targetLocation);
  if (!target.locationId && !target.dbName && !target.city) return false;

  if (Array.isArray(sellerDoc.assignedLocations) && sellerDoc.assignedLocations.length > 0) {
    return sellerDoc.assignedLocations.some((entry) => matchesLocationEntry(entry, target));
  }

  const hasPrimaryLoc = Boolean(
    extractIdStr(sellerDoc.locationId) ||
    sellerDoc.dbName ||
    sellerDoc.locationName
  );
  if (hasPrimaryLoc) {
    return matchesLocationEntry(
      {
        locationId: sellerDoc.locationId,
        dbName: sellerDoc.dbName,
        locationName: sellerDoc.locationName
      },
      target
    );
  }

  if (options.sellerSourceDbName && target.dbName) {
    return normalizeDbName(options.sellerSourceDbName) === target.dbName;
  }

  return false;
}

module.exports = {
  normalizeDbName,
  normalizeCityName,
  extractIdStr,
  buildTargetLocation,
  matchesLocationEntry,
  isSellerAssignedToLocation
};
