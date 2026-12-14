const Attendance = require('../models/Attendance');

const DAY_MS = 86400000;
const IST_OFFSET_MS = 330 * 60000;
const roleLabels = { driver: 'Driver', cash_collector: 'Cash Collector' };

function attendanceDay(date) {
  return new Date(new Date(date).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function dayStart(day) {
  return new Date(`${day}T00:00:00+05:30`);
}

function shiftDay(day, days) {
  return attendanceDay(dayStart(day).getTime() + days * DAY_MS);
}

function isAttendanceDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const start = dayStart(value);
  return Number.isFinite(start.getTime()) && attendanceDay(start) === value;
}

function modelOn(connection, model) {
  return connection.models[model.modelName] || connection.model(model.modelName, model.schema);
}

function joinedDay(employee) {
  return attendanceDay(employee.createdAt || employee._id.getTimestamp());
}

function recordStatus(record) {
  return record?.status === 'Present' || record?.status === 'Half-day' ? 'Present' : 'Absent';
}

async function findAttendance(connection, employeeIds, startDate, endDate) {
  if (!employeeIds.length || startDate > endDate) return [];
  const range = { $gte: dayStart(startDate), $lt: dayStart(shiftDay(endDate, 1)) };
  return modelOn(connection, Attendance).find({
    driverId: { $in: employeeIds },
    $or: [{ date: range }, { checkInTime: range }]
  }).lean();
}

function indexAttendance(records) {
  const byEmployee = new Map();
  for (const record of records) {
    // Use the actual check-in for legacy records written at server-local midnight.
    const day = attendanceDay(record.checkInTime || record.date);
    const key = `${record.driverId}:${record.employeeRole || ''}:${day}`;
    const existing = byEmployee.get(key);
    if (!existing || (recordStatus(record) === 'Present' && (
      recordStatus(existing) === 'Absent' ||
      (record.checkInTime && (!existing.checkInTime || record.checkInTime < existing.checkInTime))
    ))) {
      byEmployee.set(key, record);
    }
  }
  return (employeeId, role, day) => {
    const record = byEmployee.get(`${employeeId}:${role}:${day}`);
    const legacy = byEmployee.get(`${employeeId}::${day}`);
    return recordStatus(legacy) === 'Present' && recordStatus(record) === 'Absent' ? legacy : record || legacy;
  };
}

function historyRow(day, record, deliveriesCompleted = 0) {
  return {
    date: `${day}T00:00:00.000Z`,
    attendanceDate: day,
    status: recordStatus(record),
    checkInTime: record?.checkInTime || null,
    deliveriesCompleted: record?.deliveriesCompleted ?? deliveriesCompleted,
    target: 5
  };
}

module.exports = {
  attendanceDay, dayStart, shiftDay, isAttendanceDay, roleLabels, modelOn, joinedDay,
  recordStatus, findAttendance, indexAttendance, historyRow
};
