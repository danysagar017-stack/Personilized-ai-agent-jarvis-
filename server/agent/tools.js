import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { z } from 'zod';
import { AgentAuditLog, Goal, MemoryItem, Milestone, Run } from '../models.js';
import { formatContextBlock, hydrateContext } from './context.js';

const llm = () => new ChatGoogleGenerativeAI({
  model: process.env.GEMINI_MODEL,
  apiKey: process.env.GEMINI_API_KEY,
  maxRetries: 2
});
const ask = (schema, prompt) => llm().withStructuredOutput(schema).invoke(prompt);

const dateText = z.string().refine(value => !Number.isNaN(Date.parse(value)), 'Expected a valid date').nullable();
const milestoneSchema = z.object({
  title: z.string().min(2).max(180),
  dueDate: dateText,
  estimatedMinutesPerDay: z.number().int().positive().nullable(),
  orderIndex: z.number().int().nonnegative()
});

export async function proposeGoalPlan({ userId, goal }) {
  const context = await hydrateContext(userId);
  const plan = await ask(z.object({
    title: z.string().min(2).max(180),
    description: z.string().max(1000),
    category: z.string().min(2).max(60),
    targetDate: dateText,
    ageCalibrationNote: z.string().max(500).nullable(),
    feasibilityWarning: z.string().max(500).nullable(),
    searchQuery: z.string().max(200),
    milestones: z.array(milestoneSchema).min(3).max(12)
  }), `Create a safe, realistic goal roadmap for this user. Do not promise outcomes. Use milestone due dates as ISO 8601 dates or null. Use age-appropriate tasks and respect schedule constraints.
User request: ${goal}
${formatContextBlock(context)}`);
  return {
    type: 'PENDING_APPROVAL',
    ...plan,
    tasks: plan.milestones.map(milestone => milestone.title)
  };
}

export async function saveMemoryFact({ userId, fact, category, source = 'AUTO_EXTRACTED' }) {
  const cleanFact = String(fact || '').trim().replace(/\s+/g, ' ');
  if (cleanFact.length < 3 || cleanFact.length > 500) throw new Error('Memory fact must be 3 to 500 characters');
  const matches = await MemoryItem.find({ userId }).select('fact').lean();
  const normalized = cleanFact.toLocaleLowerCase();
  if (matches.some(item => item.fact.trim().replace(/\s+/g, ' ').toLocaleLowerCase() === normalized)) {
    return { saved: false, duplicate: true, fact: cleanFact, category };
  }
  const memory = await MemoryItem.create({ userId, fact: cleanFact, category, source });
  try {
    await AgentAuditLog.create({ userId, actionType: 'MEMORY_SAVED', summary: `Saved ${category.toLowerCase()} memory: ${cleanFact}` });
  } catch (error) {
    await MemoryItem.deleteOne({ _id: memory._id, userId });
    throw error;
  }
  return { saved: true, fact: memory.fact, category: memory.category, id: memory.id };
}

export async function recalculateGoalTimeline({ userId, goalId, reason = '' }) {
  const goal = await Goal.findOne({ _id: goalId, userId, status: 'ACTIVE' }).lean();
  if (!goal) throw new Error('Active goal not found');
  const milestones = await Milestone.find({ goalId, isCompleted: false }).sort({ orderIndex: 1 }).lean();
  if (!milestones.length) throw new Error('This goal has no open milestones to reschedule');
  const context = await hydrateContext(userId);
  const proposal = await ask(z.object({
    explanation: z.string().max(500),
    milestones: z.array(z.object({
      milestoneId: z.string(),
      title: z.string().min(2).max(180),
      dueDate: dateText,
      estimatedMinutesPerDay: z.number().int().positive().nullable()
    })).min(1).max(12)
  }), `Propose a realistic revised schedule for the listed incomplete milestones. Do not update or remove completed milestones. Return one proposal entry for every supplied milestone, preserving its id and title. Respect the user's schedule constraints.
Reason from user: ${reason || 'The user says their schedule changed.'}
Goal: ${goal.title}
Open milestones: ${JSON.stringify(milestones.map(item => ({ milestoneId: String(item._id), title: item.title, dueDate: item.dueDate, estimatedMinutesPerDay: item.estimatedMinutesPerDay })))}
${formatContextBlock(context)}`);
  const currentById = new Map(milestones.map(item => [String(item._id), item]));
  const proposalById = new Map(proposal.milestones.map(item => [item.milestoneId, item]));
  if (proposalById.size !== milestones.length || milestones.some(item => !proposalById.has(String(item._id)))) {
    throw new Error('The timeline proposal did not include every open milestone');
  }
  return {
    type: 'RECALIBRATION_PROPOSAL',
    goalId: String(goal._id),
    explanation: proposal.explanation,
    milestones: milestones.map(current => {
      const proposed = proposalById.get(String(current._id));
      return {
        milestoneId: String(current._id),
        title: current.title,
        dueDate: proposed.dueDate,
        estimatedMinutesPerDay: proposed.estimatedMinutesPerDay,
        previousDueDate: currentById.get(String(current._id))?.dueDate || null
      };
    })
  };
}

export async function generateDailyBriefing({ userId }) {
  const context = await hydrateContext(userId);
  const candidates = context.goals.flatMap(goal => {
    const openMilestones = goal.milestones.filter(milestone => !milestone.isCompleted);
    if (openMilestones.length) return openMilestones.map(milestone => ({
      goalId: String(goal._id),
      milestoneId: String(milestone._id),
      goalTitle: goal.title,
      title: milestone.title,
      dueDate: milestone.dueDate || null,
      estimatedMinutesPerDay: milestone.estimatedMinutesPerDay || null,
      orderIndex: milestone.orderIndex || 0
    }));
    return (goal.tasks || []).filter(task => !task.done).slice(0, 1).map(task => ({
      goalId: String(goal._id),
      milestoneId: null,
      goalTitle: goal.title,
      title: task.title,
      dueDate: goal.targetDate || null,
      estimatedMinutesPerDay: null,
      orderIndex: 0
    }));
  }).sort((a, b) => new Date(a.dueDate || '9999-12-31') - new Date(b.dueDate || '9999-12-31') || a.orderIndex - b.orderIndex).slice(0, 12);

  if (!candidates.length) return { date: new Date().toISOString().slice(0, 10), priorities: [], summary: 'No open actions on your active goals today.' };
  const briefing = await ask(z.object({
    summary: z.string().max(400),
    priorities: z.array(z.object({
      milestoneId: z.string().nullable(),
      goalId: z.string(),
      title: z.string(),
      reason: z.string().max(240)
    })).min(1).max(3)
  }), `Choose today's 1 to 3 most useful actions from the supplied open goal actions. Never invent actions or ids. Avoid overloading the user and respect their schedule constraints.
Actions: ${JSON.stringify(candidates)}
${formatContextBlock(context)}`);
  const priorities = briefing.priorities.flatMap(priority => {
    const source = candidates.find(candidate =>
      candidate.goalId === priority.goalId
      && (priority.milestoneId
        ? candidate.milestoneId === priority.milestoneId
        : candidate.title === priority.title));
    return source ? [{ ...source, reason: priority.reason }] : [];
  }).slice(0, 3);
  return { date: new Date().toISOString().slice(0, 10), summary: briefing.summary, priorities };
}

export async function commitApprovedPlan({ userId, plan, runId, videos = [] }) {
  const legacyMilestones = Array.isArray(plan?.milestones) && plan.milestones.length
    ? plan.milestones
    : (plan?.tasks || []).map((title, orderIndex) => ({
      title,
      dueDate: null,
      estimatedMinutesPerDay: null,
      orderIndex
    }));
  const validPlan = z.object({
    title: z.string().min(2).max(180),
    description: z.string().max(1000).optional(),
    category: z.string().max(60).optional(),
    targetDate: dateText.optional(),
    ageCalibrationNote: z.string().max(500).nullable().optional(),
    milestones: z.array(milestoneSchema).min(1).max(12)
  }).parse({ ...plan, milestones: legacyMilestones });
  const goal = await Goal.create({
    userId,
    title: validPlan.title,
    description: validPlan.description || '',
    category: validPlan.category || 'Personal',
    status: 'ACTIVE',
    targetDate: validPlan.targetDate ? new Date(validPlan.targetDate) : undefined,
    progressPercent: 0,
    ageCalibrationNote: validPlan.ageCalibrationNote || undefined,
    tasks: validPlan.milestones.map(milestone => ({ title: milestone.title, done: false })),
    videos
  });
  try {
    await Milestone.insertMany(validPlan.milestones.map((milestone, index) => ({
      goalId: goal._id,
      title: milestone.title,
      dueDate: milestone.dueDate ? new Date(milestone.dueDate) : undefined,
      estimatedMinutesPerDay: milestone.estimatedMinutesPerDay || undefined,
      orderIndex: milestone.orderIndex ?? index,
      isCompleted: false
    })));
    await AgentAuditLog.create({ userId, actionType: 'GOAL_APPROVED', summary: `Approved goal plan: ${goal.title}` });
    if (runId) await Run.updateOne({ _id: runId, userId, status: { $in: ['awaiting_approval', 'approving'] } }, { status: 'completed', summary: `Saved "${goal.title}" with ${validPlan.milestones.length} milestones.` });
    return goal;
  } catch (error) {
    await Milestone.deleteMany({ goalId: goal._id });
    await Goal.deleteOne({ _id: goal._id, userId });
    throw error;
  }
}

export const tools = {
  proposeGoalPlan,
  saveMemoryFact,
  recalculateGoalTimeline,
  generateDailyBriefing
};
