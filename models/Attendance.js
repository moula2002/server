const mongoose = require('mongoose');

const attendanceSchema = new mongoose.Schema({
  // Keep the existing employee key and index for records written by older clients.
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true },
  employeeRole: { type: String, enum: ['driver', 'cash_collector'] },
  date: { type: Date, required: true },
  status: { type: String, enum: ['Present', 'Absent'], required: true },
  checkInTime: { type: Date },
  checkOutTime: { type: Date },
  deliveriesCompleted: { type: Number, default: 0 }
}, { timestamps: true });

// Ensure one attendance record per employee per day.
attendanceSchema.index({ driverId: 1, date: 1 }, { unique: true });

module.exports = mongoose.model('Attendance', attendanceSchema);
