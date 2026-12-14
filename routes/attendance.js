const express = require('express');
const mongoose = require('mongoose');
const xlsx = require('xlsx');
const { protect } = require('../middleware/auth');
const { connectDBByLocation, getCentralConn } = require('../utils/db_manager');
const Attendance = require('../models/Attendance');
const Driver = require('../models/Driver');
const CashCollector = require('../models/CashCollector');
const Admin = require('../models/Admin');
const Location = require('../models/Location');
const Order = require('../models/Order');
const {
  attendanceDay, dayStart, shiftDay, isAttendanceDay, roleLabels, modelOn, joinedDay,
  recordStatus, findAttendance, indexAttendance, historyRow
} = require('../utils/attendance');

const router = express.Router();
const roles = Object.keys(roleLabels);
const superRoles = ['super_admin', 'superadmin'];
const istTime = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function requireEmployee(requiredRole) {
  return (req, res, next) => {
    const role = req.user?.role;
    if (!roles.includes(role) || (requiredRole && requiredRole !== role) || req.user.status === 'inactive') {
      return res.status(403).json({ message: 'An active Driver or Cash Collector account is required' });
    }
    next();
  };
}

function duplicateCheckIn(res) {
  return res.status(400).json({ message: 'Attendance already marked for today' });
}

async function markAttendance(req, res) {
  const employee = req.user;
  const now = new Date();
  const day = attendanceDay(now);
  if (day < joinedDay(employee)) {
    return res.status(400).json({ message: 'Attendance cannot be marked before the employee joined' });
  }

  const connection = employee.constructor.db;
  const attendance = modelOn(connection, Attendance);
  try {
    await attendance.init();
    const records = await findAttendance(connection, [employee._id], day, day);
    const existing = indexAttendance(records)(employee._id, employee.role, day);
    if (recordStatus(existing) === 'Present') return duplicateCheckIn(res);

    const checkIn = { status: 'Present', checkInTime: now, employeeRole: employee.role };
    if (existing) {
      const updated = await attendance.findOneAndUpdate(
        { _id: existing._id, status: existing.status }, { $set: checkIn }, { returnDocument: 'after', runValidators: true }
      );
      return updated ? res.json(updated) : duplicateCheckIn(res);
    }
    res.json(await attendance.create({ driverId: employee._id, date: dayStart(day), ...checkIn }));
  } catch (error) {
    if (error.code === 11000) return duplicateCheckIn(res);
    throw error;
  }
}

async function getEmployeeHistory(req, res) {
  const employee = req.user;
  const connection = employee.constructor.db;
  const today = attendanceDay(new Date());
  const startDate = [shiftDay(today, -6), joinedDay(employee)].sort().at(-1);
  const records = await findAttendance(connection, [employee._id], startDate, today);
  const findRecord = indexAttendance(records);
  const history = [];
  for (let day = today; day >= startDate; day = shiftDay(day, -1)) {
    const record = findRecord(employee._id, employee.role, day);
    const deliveries = employee.role === 'driver' && record?.deliveriesCompleted == null
      ? modelOn(connection, Order).countDocuments({
        driverId: employee._id,
        orderStatus: 'Delivered',
        updatedAt: { $gte: dayStart(day), $lt: dayStart(shiftDay(day, 1)) }
      })
      : 0;
    history.push(Promise.resolve(deliveries).then(count => historyRow(day, record, count)));
  }
  res.json(await Promise.all(history));
}

function adminRoles(admin) {
  if (!admin || roles.includes(admin.role)) return [];
  if (superRoles.includes(admin.role) || admin.role === 'manager') return roles;
  return roles.filter(role => admin.permissions?.includes(role === 'driver' ? 'manage_drivers' : 'manage_cash'));
}

async function reportConnections(req) {
  const ownConnection = req.admin.constructor.db;
  if (!superRoles.includes(req.admin.role)) {
    const assignedLocation = req.admin.locationId;
    return [assignedLocation ? await connectDBByLocation(String(assignedLocation)) : ownConnection];
  }
  if (req.locationId) {
    return [req.db && req.db !== mongoose.connection
      ? req.db : await connectDBByLocation(String(req.locationId), req.dbName)];
  }

  const central = await getCentralConn();
  const locations = await modelOn(central, Location).find({ isActive: true }).select('dbName city').lean();
  const tenants = await Promise.all(locations.map(location => connectDBByLocation(
    String(location._id), location.dbName || `zudo-${location.city.toLowerCase().replace(/\s+/g, '-')}`
  )));
  return [...new Map([...tenants, central, mongoose.connection].map(conn => [conn.name, conn])).values()];
}

async function loadEmployees(connection, selectedRoles, employeeId, search) {
  const filter = employeeId ? { _id: employeeId } : {};
  const sources = [];
  if (selectedRoles.includes('driver')) sources.push([Driver, 'driver', filter]);
  if (selectedRoles.includes('cash_collector')) {
    sources.push([CashCollector, 'cash_collector', {
      ...filter, orderId: { $in: [null, ''] }, settledBy: { $in: [null, ''] }
    }]);
    sources.push([Admin, 'cash_collector', { ...filter, role: 'cash_collector' }]);
  }
  const results = await Promise.all(sources.map(async ([model, role, query]) => {
    const employees = await modelOn(connection, model).find(query).select('name createdAt').lean();
    return employees.filter(employee => employee.name.toLowerCase().includes(search))
      .map(employee => ({ ...employee, role }));
  }));
  return results.flat();
}

function reportFilters(query, today) {
  const { role = 'all', date, employeeId, search = '' } = query;
  const startDate = date ?? query.startDate ?? today;
  const endDate = date ?? query.endDate ?? startDate;
  if ((date !== undefined && (query.startDate !== undefined || query.endDate !== undefined)) ||
      !isAttendanceDay(startDate) || !isAttendanceDay(endDate) || startDate > endDate) {
    return { error: 'Use a date or an ordered date range in YYYY-MM-DD format' };
  }
  if (role !== 'all' && !roles.includes(role)) return { error: 'Invalid attendance role' };
  if (employeeId !== undefined && (typeof employeeId !== 'string' || !mongoose.isObjectIdOrHexString(employeeId))) {
    return { error: 'Invalid employee ID' };
  }
  if (typeof search !== 'string') return { error: 'Invalid employee name search' };
  return { role, employeeId, search: search.trim().toLowerCase(), startDate, endDate };
}

async function buildReport(req, filters, selectedRoles, today) {
  const { employeeId, search, startDate, endDate } = filters;
  const effectiveEnd = endDate < today ? endDate : today;
  const connections = await reportConnections(req);
  const groups = await Promise.all(connections.map(async connection => {
    const employees = await loadEmployees(connection, selectedRoles, employeeId, search);
    const records = await findAttendance(connection, employees.map(employee => employee._id), startDate, effectiveEnd);
    return { employees, findRecord: indexAttendance(records) };
  }));

  const rows = [];
  const employees = [];
  const seen = new Set();
  for (const group of groups) {
    for (const employee of group.employees) {
      const identity = { employeeId: String(employee._id), employeeName: employee.name, role: employee.role };
      const key = `${identity.role}:${identity.employeeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const from = [startDate, joinedDay(employee)].sort().at(-1);
      let presentDays = 0;
      let absentDays = 0;
      for (let day = effectiveEnd; day >= from; day = shiftDay(day, -1)) {
        const record = group.findRecord(employee._id, employee.role, day);
        const status = recordStatus(record);
        if (status === 'Present') presentDays++;
        else absentDays++;
        rows.push({ ...identity, date: day, status, checkInTime: record?.checkInTime || null });
      }
      const totalDays = presentDays + absentDays;
      if (totalDays) employees.push({ ...identity, totalDays, presentDays, absentDays });
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.employeeName.localeCompare(b.employeeName));
  employees.sort((a, b) => a.employeeName.localeCompare(b.employeeName));
  const firstDay = rows.filter(row => row.date === startDate);
  const present = firstDay.filter(row => row.status === 'Present').length;
  return { rows, employees, summary: { date: startDate, totalEmployees: firstDay.length, present, absent: firstDay.length - present } };
}

function workbookFor(report) {
  const workbook = xlsx.utils.book_new();
  const summary = xlsx.utils.aoa_to_sheet([
    ['Employee ID', 'Employee name', 'Role', 'Total days', 'Present days', 'Absent days', 'Attendance percentage'],
    ...report.employees.map(row => [row.employeeId, row.employeeName, roleLabels[row.role],
      row.totalDays, row.presentDays, row.absentDays, row.presentDays / row.totalDays])
  ]);
  report.employees.forEach((_, index) => { summary[`G${index + 2}`].z = '0.00%'; });
  summary['!cols'] = [26, 26, 18, 12, 14, 14, 23].map(wch => ({ wch }));
  const daily = xlsx.utils.aoa_to_sheet([
    ['Employee ID', 'Employee name', 'Role', 'Date', 'Check-in time', 'Attendance status'],
    ...report.rows.map(row => [row.employeeId, row.employeeName, roleLabels[row.role], row.date,
      row.checkInTime ? istTime.format(row.checkInTime) : '', row.status])
  ]);
  daily['!cols'] = [26, 26, 18, 13, 16, 18].map(wch => ({ wch }));
  xlsx.utils.book_append_sheet(workbook, summary, 'Attendance Summary');
  xlsx.utils.book_append_sheet(workbook, daily, 'Daily Attendance');
  return xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

function adminReport(exportWorkbook = false) {
  return async (req, res) => {
    const allowedRoles = adminRoles(req.admin);
    if (!allowedRoles.length) return res.status(403).json({ message: 'Attendance management permission required' });
    const today = attendanceDay(new Date());
    const filters = reportFilters(req.query, today);
    if (filters.error) return res.status(400).json({ message: filters.error });
    const selectedRoles = filters.role === 'all' ? allowedRoles : allowedRoles.filter(role => role === filters.role);
    if (!selectedRoles.length) return res.status(403).json({ message: 'Attendance permission required for this role' });
    const report = await buildReport(req, filters, selectedRoles, today);
    if (exportWorkbook) {
      const filename = `attendance-${filters.startDate}-to-${filters.endDate}.xlsx`;
      return res.attachment(filename).send(workbookFor(report));
    }
    res.json({ rows: report.rows, summary: report.summary, roles: allowedRoles, timeZone: 'Asia/Kolkata' });
  };
}

async function getDriverAdminHistory(req, res) {
  if (!adminRoles(req.admin).includes('driver')) {
    return res.status(403).json({ message: 'Driver attendance management permission required' });
  }
  if (!mongoose.isObjectIdOrHexString(req.params.id)) {
    return res.status(400).json({ message: 'Invalid employee ID' });
  }
  const today = attendanceDay(new Date());
  const start = shiftDay(today, -6);
  const connections = await reportConnections(req);
  for (const connection of connections) {
    const driver = await modelOn(connection, Driver).findById(req.params.id).select('createdAt').lean();
    if (!driver) continue;
    const from = [start, joinedDay(driver)].sort().at(-1);
    const findRecord = indexAttendance(await findAttendance(connection, [driver._id], from, today));
    const history = [];
    for (let day = today; day >= from; day = shiftDay(day, -1)) {
      history.push(historyRow(day, findRecord(driver._id, 'driver', day)));
    }
    return res.json(history);
  }
  res.status(404).json({ message: 'Driver not found' });
}

router.get('/', protect, adminReport());
router.get('/export', protect, adminReport(true));

module.exports = { router, requireEmployee, markAttendance, getEmployeeHistory, getDriverAdminHistory };
