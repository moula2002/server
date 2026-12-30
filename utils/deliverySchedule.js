const IST_OFFSET_MS = 330 * 60 * 1000;
const BANGALORE_CUTOFF_HOUR_IST = 10;

const pad2 = (n) => String(n).padStart(2, '0');

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Determine whether a location string or metadata object represents Bangalore / Bengaluru.
 * Strictly returns true ONLY when Bangalore/Bengaluru is explicitly matched.
 */
function isBangaloreLocation(input) {
  if (!input) return false;

  if (typeof input === 'string') {
    const normalized = input.trim().toLowerCase();
    return normalized.includes('bangalore') || normalized.includes('bengaluru');
  }

  if (typeof input === 'object') {
    const candidates = [
      input.city,
      input.name,
      input.dbName,
      input.locationName,
      input.branchName,
      input.location?.city,
      input.location?.name,
      input.location?.dbName,
      input.shippingAddress?.city,
      ...(Array.isArray(input.branchNames) ? input.branchNames : []),
      ...(Array.isArray(input.locations) ? input.locations.flatMap((l) => [l?.city, l?.name, l?.dbName]) : []),
    ];

    return candidates.some((val) => {
      if (!val) return false;
      const s = String(val).trim().toLowerCase();
      return s.includes('bangalore') || s.includes('bengaluru');
    });
  }

  return false;
}

/**
 * Format an instant as IST ISO-8601 timestamp (+05:30).
 */
function formatISTIso(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}T${pad2(ist.getUTCHours())}:${pad2(ist.getUTCMinutes())}:${pad2(ist.getUTCSeconds())}+05:30`;
}

/**
 * Format UTC calendar fields representing an IST date as e.g. "Wed, 30 Dec 2026".
 */
function formatUTCDateDisplay(utcDate) {
  return `${WEEKDAYS_SHORT[utcDate.getUTCDay()]}, ${pad2(utcDate.getUTCDate())} ${MONTHS_SHORT[utcDate.getUTCMonth()]} ${utcDate.getUTCFullYear()}`;
}

/**
 * Format IST dateKey ("YYYY-MM-DD") to display form ("Wed, 30 Dec 2026").
 */
function formatDateKeyDisplay(dateKey) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return '';
  const [y, m, d] = dateKey.split('-').map(Number);
  return formatUTCDateDisplay(new Date(Date.UTC(y, m - 1, d)));
}

/**
 * Calculate Bangalore-only time-based delivery date in Indian Standard Time (IST):
 * - Before 10:00 AM IST -> Same Day (Today)
 * - At or after 10:00 AM IST -> Next scheduled delivery day (Tomorrow)
 */
function calculateBangaloreDeliverySchedule(orderTimeInput = new Date(), serverNowRef = new Date()) {
  const baseDate = orderTimeInput instanceof Date ? orderTimeInput : new Date(orderTimeInput);
  const validDate = isNaN(baseDate.getTime()) ? new Date() : baseDate;

  const istShifted = new Date(validDate.getTime() + IST_OFFSET_MS);
  const istYear = istShifted.getUTCFullYear();
  const istMonth = istShifted.getUTCMonth();
  const istDay = istShifted.getUTCDate();
  const istHour = istShifted.getUTCHours();
  const istMinute = istShifted.getUTCMinutes();

  const isBeforeCutoff = istHour < BANGALORE_CUTOFF_HOUR_IST;
  const offsetDays = isBeforeCutoff ? 0 : 1;

  const targetCalendarUTC = new Date(Date.UTC(istYear, istMonth, istDay + offsetDays));
  const expectedDeliveryDateKey = `${targetCalendarUTC.getUTCFullYear()}-${pad2(targetCalendarUTC.getUTCMonth() + 1)}-${pad2(targetCalendarUTC.getUTCDate())}`;

  // Store noon IST (06:30 UTC) on the target calendar day so all TZ formatters resolve the exact date
  const expectedDeliveryDate = new Date(
    Date.UTC(targetCalendarUTC.getUTCFullYear(), targetCalendarUTC.getUTCMonth(), targetCalendarUTC.getUTCDate(), 12, 0, 0) - IST_OFFSET_MS
  );

  const expectedDeliveryDisplay = formatUTCDateDisplay(targetCalendarUTC);
  const orderDateKeyIST = `${istYear}-${pad2(istMonth + 1)}-${pad2(istDay)}`;

  return {
    isBangalore: true,
    cutoffRuleActive: true,
    cutoffHourIST: BANGALORE_CUTOFF_HOUR_IST,
    cutoffTime: '10:00 AM IST',
    serverTimeIST: formatISTIso(serverNowRef),
    serverNowMs: (serverNowRef instanceof Date ? serverNowRef : new Date(serverNowRef)).getTime(),
    orderTimeIST: formatISTIso(validDate),
    orderDateKeyIST,
    istHour,
    istMinute,
    isBeforeCutoff,
    isSameDayDelivery: isBeforeCutoff,
    deliveryType: isBeforeCutoff ? 'same_day' : 'next_day',
    deliveryDayLabel: isBeforeCutoff ? 'Same Day (Today)' : 'Next Delivery Day',
    expectedDeliveryDate,
    expectedDeliveryDateKey,
    expectedDeliveryDisplay,
    message: isBeforeCutoff
      ? 'Order before 10:00 AM – Get delivery today.'
      : 'Order after 10:00 AM – Get delivery on the next delivery day.',
  };
}

/**
 * Check if a submitted deliverySlot explicitly asks for Same Day delivery.
 */
function isSlotSameDayPromise(deliverySlot) {
  if (!deliverySlot) return false;
  const text = typeof deliverySlot === 'string'
    ? deliverySlot
    : `${deliverySlot.startTime || ''} ${deliverySlot.endTime || ''}`;
  return /same\s*day/i.test(text);
}

/**
 * Enrich a serialized order object for Bangalore orders so both newly stored
 * and legacy Bangalore orders expose accurate expectedDeliveryDate fields.
 * Non-Bangalore orders are returned completely unchanged.
 */
function enrichBangaloreOrderDeliveryFields(orderObj, fallbackLocationInput = null) {
  if (!orderObj || typeof orderObj !== 'object') return orderObj;

  const isBlr = isBangaloreLocation(orderObj) || isBangaloreLocation(fallbackLocationInput);
  if (!isBlr) {
    return orderObj;
  }

  // If already snapshotted at order placement time, preserve the snapshot cleanly
  if (orderObj.deliveryCutoffApplied && orderObj.expectedDeliveryDate) {
    const key = orderObj.expectedDeliveryDateKey || (() => {
      const ist = new Date(new Date(orderObj.expectedDeliveryDate).getTime() + IST_OFFSET_MS);
      return `${ist.getUTCFullYear()}-${pad2(ist.getUTCMonth() + 1)}-${pad2(ist.getUTCDate())}`;
    })();
    return {
      ...orderObj,
      expectedDeliveryDateKey: key,
      expectedDeliveryDisplay: orderObj.expectedDeliveryDisplay || formatDateKeyDisplay(key),
    };
  }

  // Legacy Bangalore order fallback computed deterministically from createdAt in IST
  const refTime = orderObj.createdAt || new Date();
  const computed = calculateBangaloreDeliverySchedule(refTime, new Date());
  return {
    ...orderObj,
    expectedDeliveryDate: computed.expectedDeliveryDate,
    expectedDeliveryDateKey: computed.expectedDeliveryDateKey,
    expectedDeliveryDisplay: computed.expectedDeliveryDisplay,
    expectedDeliveryDayLabel: computed.deliveryDayLabel,
    deliveryScheduleMessage: computed.message,
    isSameDayDelivery: computed.isSameDayDelivery,
    deliveryCutoffApplied: true,
  };
}

module.exports = {
  IST_OFFSET_MS,
  BANGALORE_CUTOFF_HOUR_IST,
  isBangaloreLocation,
  calculateBangaloreDeliverySchedule,
  isSlotSameDayPromise,
  enrichBangaloreOrderDeliveryFields,
  formatISTIso,
  formatDateKeyDisplay,
};
