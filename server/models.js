import mongoose from 'mongoose';
const make = (name, fields) => mongoose.model(name, new mongoose.Schema(fields, { timestamps: true }));
const userId = { type: mongoose.Schema.Types.ObjectId, required: true, index: true };
export const User = make('User', {
  name: String,
  email: { type: String, unique: true },
  passwordHash: String,
  age: Number,
  dateOfBirth: Date,
  autonomyLevel: { type: String, default: 'ASK_FIRST' }
});
export const Memory = make('Memory', { userId, value: String });
export const Goal = make('Goal', {
  userId,
  title: String,
  description: String,
  category: String,
  status: { type: String, default: 'ACTIVE', index: true },
  targetDate: Date,
  progressPercent: { type: Number, default: 0, min: 0, max: 100 },
  ageCalibrationNote: String,
  tasks: [{ title: String, done: Boolean }],
  videos: [Object]
});
export const Run = make('Run', { userId, goal: String, status: String, trace: [Object], plan: Object, summary: String });

export const MemoryItem = make('MemoryItem', {
  userId,
  category: { type: String, enum: ['LIFE_STAGE', 'SCHEDULE', 'PREFERENCE', 'CONSTRAINT', 'WIN_BLOCKER'], required: true },
  fact: { type: String, required: true, trim: true, maxlength: 500 },
  source: { type: String, enum: ['ONBOARDING', 'AUTO_EXTRACTED', 'USER_ADDED'], default: 'USER_ADDED' },
  pinned: { type: Boolean, default: false }
});
export const Milestone = make('Milestone', {
  goalId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  title: { type: String, required: true, trim: true },
  dueDate: Date,
  estimatedMinutesPerDay: { type: Number, min: 1 },
  orderIndex: { type: Number, default: 0 },
  isCompleted: { type: Boolean, default: false }
});
export const AgentAuditLog = make('AgentAuditLog', {
  userId,
  actionType: { type: String, required: true },
  summary: { type: String, required: true, maxlength: 500 }
});
