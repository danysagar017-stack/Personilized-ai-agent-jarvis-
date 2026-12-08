import express from 'express';
import helmet from 'helmet';
import cookie from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { z } from 'zod';
import { AgentAuditLog, Goal, Memory, MemoryItem, Milestone, Run, User } from './models.js';
import { advance } from './agent.js';
import { calculateAge, hydrateContext } from './agent/context.js';
import { commitApprovedPlan, generateDailyBriefing, recalculateGoalTimeline, saveMemoryFact } from './agent/tools.js';

const requiredEnv = ['JWT_SECRET', 'MONGODB_URI', 'GEMINI_API_KEY', 'GEMINI_MODEL'];
const missingEnv = requiredEnv.filter(name => !process.env[name]);
if (missingEnv.length) throw new Error(`Missing required environment variables: ${missingEnv.join(', ')}`);
const app = express();
app.use(helmet(), express.json({ limit: '20kb' }), cookie(), express.static('public'));
app.use('/api/auth', rateLimit({ windowMs: 900000, limit: 50 }));
app.use('/api/agent', rateLimit({ windowMs: 60000, limit: 60 }));
// CSRF: a custom header cannot be sent cross-site without CORS, which is not enabled
app.use('/api', (req, res, next) => req.method === 'GET' || req.get('x-goalpath') ? next() : res.status(403).json({ error: 'Forbidden' }));

const text = z.string().trim().min(2).max(500);
const creds = z.object({ email: z.string().email().toLowerCase(), password: z.string().min(8).max(72) });
const signIn = (res, u) => res.cookie('token', jwt.sign({ id: u.id }, process.env.JWT_SECRET, { expiresIn: '1d' }),
  { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', maxAge: 86400000 }).json({ name: u.name });

app.post('/api/auth/signup', async (req, res) => {
  const d = creds.extend({
    name: text,
    age: z.number().int().min(12).max(20),
    dateOfBirth: z.coerce.date().nullable().optional(),
    autonomyLevel: z.enum(['ASK_FIRST', 'AUTONOMOUS']).default('ASK_FIRST')
  }).parse(req.body);
  if (d.dateOfBirth && (d.dateOfBirth > new Date() || d.dateOfBirth < new Date('1900-01-01'))) {
    return res.status(400).json({ error: 'Enter a valid date of birth' });
  }
  const age = d.dateOfBirth ? calculateAge(d.dateOfBirth) : d.age;
  if (!Number.isInteger(age) || age < 12 || age > 20) return res.status(400).json({ error: 'GoalPath supports ages 12 to 20' });
  if (await User.exists({ email: d.email })) return res.status(409).json({ error: 'Email already registered' });
  signIn(res, await User.create({ ...d, age, passwordHash: await bcrypt.hash(d.password, 12) }));
});
app.post('/api/auth/login', async (req, res) => {
  const d = creds.parse(req.body), u = await User.findOne({ email: d.email });
  if (!u || !await bcrypt.compare(d.password, u.passwordHash)) return res.status(401).json({ error: 'Wrong email or password' });
  signIn(res, u);
});
app.post('/api/auth/logout', (req, res) => res.clearCookie('token').json({}));

app.use('/api', async (req, res, next) => {
  try { req.user = await User.findById(jwt.verify(req.cookies.token, process.env.JWT_SECRET).id); } catch {}
  req.user ? next() : res.status(401).json({ error: 'Please log in' });
});
const mine = req => ({ _id: req.params.id, userId: req.user._id });
app.use('/api/briefing', rateLimit({ windowMs: 60000, limit: 8 }));
app.use('/api/goals/:id/recalibrate', rateLimit({ windowMs: 60000, limit: 8 }));

app.get('/api/dashboard', async (req, res) => {
  const userId = req.user._id;
  const [goals, memories, memoryItems, context] = await Promise.all([
    Goal.find({ userId }).sort('-createdAt').lean(),
    Memory.find({ userId }).sort('-createdAt').lean(),
    MemoryItem.find({ userId }).sort({ pinned: -1, createdAt: -1 }).lean(),
    hydrateContext(userId)
  ]);
  const milestones = context.goals.flatMap(goal => goal.milestones);
  const activity = await AgentAuditLog.find({ userId }).sort('-createdAt').limit(20).lean();
  res.json({ name: req.user.name, goals, memories, memoryItems, milestones, activity });
});
app.post('/api/memories', async (req, res) => res.json(await Memory.create({ userId: req.user._id, value: text.parse(req.body.value) })));
app.delete('/api/memories/:id', async (req, res) => { await Memory.deleteOne(mine(req)); res.json({}); });
app.delete('/api/goals/:id', async (req, res) => { await Goal.deleteOne(mine(req)); res.json({}); });
app.post('/api/tasks/:id/complete', async (req, res) => {
  await Goal.updateOne({ userId: req.user._id, 'tasks._id': req.params.id }, { 'tasks.$.done': true }); res.json({});
});
app.post('/api/agent/runs', async (req, res) => {
  const run = await Run.create({ userId: req.user._id, goal: text.parse(req.body.goal), status: 'running' });
  advance(run.id, { runId: run.id, userId: req.user.id, age: req.user.age, goal: run.goal });
  res.status(202).json(run);
});
app.get('/api/agent/runs/:id', async (req, res) => {
  const run = await Run.findOne(mine(req)); run ? res.json(run) : res.status(404).json({ error: 'Not found' });
});
app.post('/api/agent/runs/:id/approve', async (req, res) => {
  const run = await Run.findOneAndUpdate({ ...mine(req), status: 'awaiting_approval' }, { status: 'running' });
  if (!run) return res.status(409).json({ error: 'Nothing to approve' });
  advance(run.id, null); res.json({});
});
app.post('/api/agent/runs/:id/stop', async (req, res) => { await Run.updateOne(mine(req), { status: 'cancelled' }); res.json({}); });

app.get('/api/goals', async (req, res) => {
  const goals = await Goal.find({ userId: req.user._id }).sort('-createdAt').lean();
  const milestones = goals.length
    ? await Milestone.find({ goalId: { $in: goals.map(goal => goal._id) } }).sort({ orderIndex: 1 }).lean()
    : [];
  const byGoal = new Map();
  for (const milestone of milestones) {
    const key = String(milestone.goalId);
    byGoal.set(key, [...(byGoal.get(key) || []), milestone]);
  }
  res.json(goals.map(goal => ({ ...goal, milestones: byGoal.get(String(goal._id)) || [] })));
});

app.post('/api/goals/approve', async (req, res) => {
  const { runId } = z.object({ runId: z.string().min(1) }).parse(req.body);
  const run = await Run.findOneAndUpdate(
    { _id: runId, userId: req.user._id, status: 'awaiting_approval', plan: { $exists: true } },
    { $set: { status: 'approving' } },
    { new: true }
  );
  if (!run?.plan) return res.status(409).json({ error: 'No pending plan approval was found' });
  try {
    const goal = await commitApprovedPlan({ userId: req.user._id, plan: run.plan, runId: run.id });
    res.status(201).json({ goal });
  } catch (error) {
    await Run.updateOne({ _id: run._id, userId: req.user._id, status: 'approving' }, { $set: { status: 'awaiting_approval' } });
    throw error;
  }
});

app.patch('/api/milestones/:id/toggle', async (req, res) => {
  const milestone = await Milestone.findById(req.params.id);
  if (!milestone) return res.status(404).json({ error: 'Milestone not found' });
  const goal = await Goal.findOne({ _id: milestone.goalId, userId: req.user._id });
  if (!goal) return res.status(404).json({ error: 'Milestone not found' });
  milestone.isCompleted = !milestone.isCompleted;
  await milestone.save();
  const [total, completed] = await Promise.all([
    Milestone.countDocuments({ goalId: goal._id }),
    Milestone.countDocuments({ goalId: goal._id, isCompleted: true })
  ]);
  goal.progressPercent = total ? Math.round((completed / total) * 100) : 0;
  await goal.save();
  await AgentAuditLog.create({
    userId: req.user._id,
    actionType: milestone.isCompleted ? 'MILESTONE_COMPLETED' : 'MILESTONE_REOPENED',
    summary: `${milestone.isCompleted ? 'Completed' : 'Reopened'} "${milestone.title}" in ${goal.title}`
  });
  res.json({ milestone, progressPercent: goal.progressPercent });
});

app.post('/api/goals/:id/recalibrate/propose', async (req, res) => {
  const goal = await Goal.findOne({ _id: req.params.id, userId: req.user._id, status: 'ACTIVE' });
  if (!goal) return res.status(404).json({ error: 'Active goal not found' });
  res.json(await recalculateGoalTimeline({ userId: req.user._id, goalId: goal.id, reason: req.body.reason }));
});

app.post('/api/goals/:id/recalibrate', async (req, res) => {
  const goal = await Goal.findOne({ _id: req.params.id, userId: req.user._id, status: 'ACTIVE' });
  if (!goal) return res.status(404).json({ error: 'Active goal not found' });
  const { milestones } = z.object({
    milestones: z.array(z.object({
      milestoneId: z.string().min(1),
      dueDate: z.string().refine(value => !Number.isNaN(Date.parse(value))).nullable(),
      estimatedMinutesPerDay: z.number().int().positive().nullable()
    })).min(1).max(12)
  }).parse(req.body);
  const milestoneIds = milestones.map(change => change.milestoneId);
  if (new Set(milestoneIds).size !== milestoneIds.length || milestoneIds.some(id => !mongoose.Types.ObjectId.isValid(id))) {
    return res.status(400).json({ error: 'Invalid milestone proposal' });
  }
  const openMilestones = await Milestone.find({
    _id: { $in: milestoneIds },
    goalId: goal._id,
    isCompleted: false
  }).select('_id').lean();
  if (openMilestones.length !== milestoneIds.length) return res.status(400).json({ error: 'A proposed milestone is missing or already completed' });
  const result = await Milestone.bulkWrite(milestones.map(change => ({
    updateOne: {
      filter: { _id: change.milestoneId, goalId: goal._id, isCompleted: false },
      update: { $set: { dueDate: change.dueDate ? new Date(change.dueDate) : null, estimatedMinutesPerDay: change.estimatedMinutesPerDay } }
    }
  })));
  if (result.matchedCount !== milestoneIds.length) return res.status(409).json({ error: 'A milestone changed while applying this proposal; refresh and try again' });
  await AgentAuditLog.create({ userId: req.user._id, actionType: 'GOAL_RECALIBRATED', summary: `Updated timeline for "${goal.title}"` });
  res.json({ ok: true });
});

app.get('/api/memory', async (req, res) => {
  res.json(await MemoryItem.find({ userId: req.user._id }).sort({ pinned: -1, createdAt: -1 }).lean());
});
app.post('/api/memory', async (req, res) => {
  const data = z.object({
    fact: z.string().trim().min(3).max(500),
    category: z.enum(['LIFE_STAGE', 'SCHEDULE', 'PREFERENCE', 'CONSTRAINT', 'WIN_BLOCKER']).default('PREFERENCE')
  }).parse(req.body);
  const result = await saveMemoryFact({ userId: req.user._id, ...data, source: 'USER_ADDED' });
  if (result.duplicate) return res.status(409).json({ error: 'That fact is already saved' });
  res.status(201).json(result);
});
const updateMemoryItem = async (req, res) => {
  const parsed = z.object({
    id: z.string().optional(),
    fact: z.string().trim().min(3).max(500).optional(),
    category: z.enum(['LIFE_STAGE', 'SCHEDULE', 'PREFERENCE', 'CONSTRAINT', 'WIN_BLOCKER']).optional(),
    pinned: z.boolean().optional()
  }).parse(req.body);
  const memoryId = req.params.id || parsed.id;
  delete parsed.id;
  const data = parsed;
  if (!memoryId) return res.status(400).json({ error: 'Memory item id is required' });
  if (!Object.keys(data).length) return res.status(400).json({ error: 'Provide a memory field to update' });
  const item = await MemoryItem.findOneAndUpdate(
    { _id: memoryId, userId: req.user._id },
    { $set: data },
    { new: true, runValidators: true }
  );
  if (!item) return res.status(404).json({ error: 'Memory item not found' });
  await AgentAuditLog.create({ userId: req.user._id, actionType: 'MEMORY_UPDATED', summary: `Updated memory: ${item.fact}` });
  res.json(item);
};
app.patch('/api/memory/:id', updateMemoryItem);
app.patch('/api/memory', updateMemoryItem);
const deleteMemoryItem = async (req, res) => {
  const memoryId = req.params.id || z.object({ id: z.string().min(1) }).parse(req.body).id;
  const item = await MemoryItem.findOneAndDelete({ _id: memoryId, userId: req.user._id });
  if (!item) return res.status(404).json({ error: 'Memory item not found' });
  await AgentAuditLog.create({ userId: req.user._id, actionType: 'MEMORY_DELETED', summary: `Deleted memory: ${item.fact}` });
  res.json({});
};
app.delete('/api/memory/:id', deleteMemoryItem);
app.delete('/api/memory', deleteMemoryItem);
app.get('/api/briefing', async (req, res) => {
  const [briefing, activity] = await Promise.all([
    generateDailyBriefing({ userId: req.user._id }),
    AgentAuditLog.find({ userId: req.user._id }).sort('-createdAt').limit(20).lean()
  ]);
  res.json({ ...briefing, activity });
});

app.use((e, req, res, next) => {
  const bad = e instanceof z.ZodError || e.name === 'CastError';
  if (!bad) console.error(e);
  res.status(bad ? 400 : 500).json({ error: bad ? 'Check your input (password needs 8+ characters)' : 'Something went wrong' });
});
await mongoose.connect(process.env.MONGODB_URI);
app.listen(process.env.PORT || 4000, () => console.log('GoalPath AI running'));
