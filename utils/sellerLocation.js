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

  if (entryId && target.locationId) return entryId === target.locationId;
  if (entryDb && target.dbName) return entryDb === target.dbName;
  if (entryDb && target.dbName && entryDb === target.dbName) return true;
  if (entryCity && target.city && entryCity === target.city) return true;
  return false;
}

// Each branch has its own seller record. Explicit registration takes
// precedence over secondary assignments and legacy tenant-only records.
function isSellerAssignedToLocation(sellerDoc, targetLocation, options = {}) {
  if (!sellerDoc || !targetLocation) return false;
  const target = buildTargetLocation(targetLocation);
  if (!target.locationId && !target.dbName) return false;
  const { locationId, dbName, locationName, assignedLocations } = sellerDoc;
  if (locationId || dbName || locationName) {
    return matchesLocationEntry({ locationId, dbName, locationName }, target);
  }
  if (assignedLocations?.length) {
    return assignedLocations.some(entry => matchesLocationEntry(entry, target));
  }
  return !!target.dbName && normalizeDbName(options.sellerSourceDbName) === target.dbName;
}

function supportsSegment(product, role) {
  if (!product) return false;
  const other = role === 'b2b' ? 'b2c' : 'b2b';
  return !!product[role]?.length || !product[other]?.length;
}

module.exports = {
  supportsSegment,
  normalizeDbName,
  normalizeCityName,
  extractIdStr,
  buildTargetLocation,
  matchesLocationEntry,
  isSellerAssignedToLocation
};
