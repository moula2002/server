const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const xlsx = require('xlsx');
const Attendance = require('../models/Attendance');
const Admin = require('../models/Admin');
const CashCollector = require('../models/CashCollector');
const Driver = require('../models/Driver');
const { attendanceDay, dayStart, modelOn, shiftDay } = require('../utils/attendance');
const { connectDBByLocation } = require('../utils/db_manager');

const unique = randomUUID().slice(0, 8);
const databaseName = `zudo-attendance-test-${unique}`;
const tenantName = `${databaseName}-branch`;
const today = attendanceDay(new Date());
const yesterday = shiftDay(today, -1);
const tomorrow = shiftDay(today, 1);
const earlier = shiftDay(today, -10);
const ids = Object.fromEntries(['driver', 'collector', 'absent', 'newHire', 'future', 'legacy', 'legacyCollector',
  'manager', 'superAdmin', 'restricted', 'transaction', 'branchDriver'].map(name => [name, new mongoose.Types.ObjectId()]));

let server;
let tenant;

function token(employee, role) {
  return jwt.sign({ id: ids[employee], role, tokenVersion: 0 }, process.env.JWT_SECRET);
}

function request(path, { employee, role, method = 'GET', tenantHeader } = {}) {
  return fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method,
    headers: {
      ...(employee && { Authorization: `Bearer ${token(employee, role)}` }),
      ...(tenantHeader && { 'x-tenant-id': tenantHeader })
    }
  });
}

before(async () => {
  const uri = process.env.ATTENDANCE_TEST_MONGODB_URI;
  if (!uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\/?$/.test(uri)) {
    throw new Error('Set ATTENDANCE_TEST_MONGODB_URI to a loopback MongoDB service URI');
  }
  process.env.MONGODB_URI = `${uri.replace(/\/$/, '')}/${databaseName}`;
  process.env.JWT_SECRET = randomUUID();
  await mongoose.connect(process.env.MONGODB_URI);
  tenant = await connectDBByLocation(tenantName);
  await Promise.all([Attendance.init(), Admin.init(), Driver.init(), CashCollector.init()]);
  const driver = (key, name, joined = earlier) => ({
    _id: ids[key], name, email: `${key}@test.invalid`, phone: String(ids[key]), tokenVersion: 0, createdAt: dayStart(joined)
  });
  await Driver.collection.insertMany([
    driver('driver', 'Anil Driver'), driver('legacy', 'Legacy Driver'),
    driver('newHire', 'New Driver', today), driver('future', 'Future Driver', tomorrow)
  ]);
  const TenantDriver = modelOn(tenant, Driver);
  await TenantDriver.init();
  await TenantDriver.collection.insertOne(driver('branchDriver', 'Branch Driver'));
  await CashCollector.collection.insertMany([
    { _id: ids.collector, name: 'Beena Collector', tokenVersion: 0, createdAt: dayStart(earlier) },
    { _id: ids.absent, name: 'Absent Collector', createdAt: dayStart(earlier) },
    { _id: ids.transaction, name: 'Cash transaction', settledBy: 'Admin', createdAt: dayStart(earlier) }
  ]);
  await Admin.collection.insertMany([
    { _id: ids.legacyCollector, name: 'Legacy Collector', email: 'collector@test.invalid', role: 'cash_collector', tokenVersion: 0, createdAt: dayStart(earlier) },
    { _id: ids.manager, email: 'manager@test.invalid', role: 'manager', tokenVersion: 0 },
    { _id: ids.superAdmin, email: 'super@test.invalid', role: 'super_admin', tokenVersion: 0 },
    { _id: ids.restricted, email: 'restricted@test.invalid', role: 'normal_admin', permissions: ['manage_drivers'], tokenVersion: 0 }
  ]);
  await Attendance.collection.insertMany([
    { driverId: ids.legacy, date: new Date(`${shiftDay(today, -1)}T00:00:00Z`),
      checkInTime: new Date(dayStart(today).getTime() + 3600000), status: 'Half-day' },
    { driverId: ids.legacy, date: dayStart(yesterday), status: 'Off' },
    { driverId: ids.newHire, date: dayStart(today), status: 'Absent' }
  ]);

  const app = express();
  app.use(require('../middleware/tenant'));
  app.use('/api/drivers', require('../routes/drivers'));
  app.use('/api/cashcollectors', require('../routes/cashCollectors'));
  app.use('/api/attendance', require('../routes/attendance').router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (tenant?.name === tenantName) await tenant.dropDatabase();
  if (mongoose.connection.name === databaseName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('IST day boundaries and leap days', () => {
  assert.equal(attendanceDay('2026-04-01T18:29:59.999Z'), '2026-04-01');
  assert.equal(attendanceDay('2026-04-01T18:30:00.000Z'), '2026-04-02');
  assert.equal(shiftDay('2024-03-01', -1), '2024-02-29');
});

test('both roles check in and concurrent requests only succeed once', async () => {
  for (const [employee, role, path] of [
    ['driver', 'driver', '/drivers'], ['collector', 'cash_collector', '/cashcollectors']
  ]) {
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      request(`${path}/attendance/mark`, { employee, role, method: 'POST' })
    ));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 400, 400, 400]);
    assert.equal(await Attendance.countDocuments({ driverId: ids[employee] }), 1);
    const checkedIn = await results.find(result => result.ok).json();
    assert.equal(checkedIn.date, dayStart(today).toISOString());
    assert.equal(checkedIn.employeeRole, role);
    assert.equal(checkedIn.status, 'Present');
  }
  // Older mobile clients use the driver path for Cash Collectors.
  const duplicate = await request('/drivers/attendance/mark', { employee: 'collector', role: 'cash_collector', method: 'POST' });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).message, /already marked/);
  assert.equal((await request('/drivers/attendance/mark', { employee: 'legacyCollector', role: 'cash_collector', method: 'POST' })).status, 200);
  assert.equal((await request('/drivers/attendance/mark', { employee: 'legacy', role: 'driver', method: 'POST' })).status, 400);
  assert.equal((await request('/drivers/attendance/mark', { employee: 'newHire', role: 'driver', method: 'POST' })).status, 200);
  assert.equal(await Attendance.countDocuments({ driverId: ids.newHire }), 1);
});

test('history is newest first and excludes days before joining or after today', async () => {
  for (const [employee, role] of [['driver', 'driver'], ['collector', 'cash_collector'], ['legacy', 'driver']]) {
    const response = await request('/drivers/attendance', { employee, role });
    assert.equal(response.status, 200);
    const history = await response.json();
    assert.equal(history.length, 7);
    assert.equal(history[0].attendanceDate, today);
    assert.equal(history[0].status, 'Present');
    assert.equal(history[1].status, 'Absent');
    assert.equal(history.at(-1).attendanceDate, shiftDay(today, -6));
  }
  const hire = await request('/drivers/attendance', { employee: 'newHire', role: 'driver' });
  assert.equal((await hire.json()).length, 1);
  const future = await request('/drivers/attendance', { employee: 'future', role: 'driver' });
  assert.deepEqual(await future.json(), []);
});

test('employee and admin routes enforce role and location permissions', async () => {
  assert.equal((await request('/drivers/attendance')).status, 401);
  assert.equal((await request('/drivers/attendance', { employee: 'manager' })).status, 403);
  assert.equal((await request('/cashcollectors/attendance', { employee: 'driver', role: 'driver' })).status, 403);
  assert.equal((await request('/attendance', { employee: 'legacyCollector', role: 'cash_collector' })).status, 403);
  assert.equal((await request('/attendance/export', { employee: 'driver', role: 'driver' })).status, 403);
  assert.equal((await request('/attendance?role=cash_collector', { employee: 'restricted' })).status, 403);
  assert.equal((await request(`/drivers/${ids.driver}/attendance`, { employee: 'collector', role: 'cash_collector' })).status, 403);
  const oldHistory = await request(`/drivers/${ids.driver}/attendance`, { employee: 'manager' });
  assert.equal((await oldHistory.json()).length, 7);
  const report = await request(`/attendance?employeeId=${ids.branchDriver}`, { employee: 'manager', tenantHeader: tenantName });
  assert.deepEqual((await report.json()).rows, []);
});

test('branch check-ins stay visible to the employee and to admins in that branch', async () => {
  const branch = { employee: 'branchDriver', role: 'driver', tenantHeader: tenantName };
  assert.equal((await request('/drivers/attendance/mark', { ...branch, method: 'POST' })).status, 200);
  assert.equal((await request('/drivers/attendance', branch)).status, 200);
  assert.equal(await Attendance.countDocuments({ driverId: ids.branchDriver }), 0);
  const report = await request('/attendance', { employee: 'superAdmin', tenantHeader: tenantName });
  assert.equal(report.status, 200);
  assert.deepEqual((await report.json()).rows.map(row => [row.employeeName, row.status]), [['Branch Driver', 'Present']]);
});

test('admin report handles day, date range, role, name and employee filters', async () => {
  const daily = await request(`/attendance?date=${today}`, { employee: 'manager' });
  const data = await daily.json();
  assert.deepEqual(data.summary, { date: today, totalEmployees: 6, present: 5, absent: 1 });
  assert.deepEqual(data.rows.filter(row => row.status === 'Absent').map(row => row.employeeName), ['Absent Collector']);
  const search = await request(`/attendance?role=cash_collector&search=beena&startDate=${yesterday}&endDate=${tomorrow}`, { employee: 'manager' });
  const rows = (await search.json()).rows;
  assert.deepEqual(rows.map(row => [row.employeeName, row.date, row.status]), [
    ['Beena Collector', today, 'Present'], ['Beena Collector', yesterday, 'Absent']
  ]);
  const individual = await request(`/attendance?employeeId=${ids.newHire}&startDate=${yesterday}&endDate=${tomorrow}`, { employee: 'manager' });
  assert.deepEqual((await individual.json()).rows.map(row => row.date), [today]);
  const future = await request(`/attendance?date=${tomorrow}`, { employee: 'manager' });
  assert.deepEqual((await future.json()).rows, []);
  const invalid = await request('/attendance?date=2026-02-30', { employee: 'manager' });
  assert.equal(invalid.status, 400);
});

test('Excel export contains both worksheets and includes absent employees', async () => {
  const response = await request(`/attendance/export?role=cash_collector&startDate=${yesterday}&endDate=${tomorrow}`, { employee: 'manager' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /\.xlsx/);
  const book = xlsx.read(Buffer.from(await response.arrayBuffer()), { type: 'buffer' });
  assert.deepEqual(book.SheetNames, ['Attendance Summary', 'Daily Attendance']);
  const summary = xlsx.utils.sheet_to_json(book.Sheets['Attendance Summary']);
  const absent = summary.find(row => row['Employee name'] === 'Absent Collector');
  assert.deepEqual([absent['Total days'], absent['Present days'], absent['Absent days'], absent['Attendance percentage']], [2, 0, 2, 0]);
  assert.equal(summary.find(row => row['Employee name'] === 'Beena Collector')['Attendance percentage'], 0.5);
  const daily = xlsx.utils.sheet_to_json(book.Sheets['Daily Attendance']);
  assert.equal(daily.length, 6);
  assert.ok(daily.every(row => row.Role === 'Cash Collector' && row.Date <= today));
  assert.ok(daily.some(row => row['Attendance status'] === 'Present' && /^\d\d:\d\d:\d\d$/.test(row['Check-in time'])));
});
