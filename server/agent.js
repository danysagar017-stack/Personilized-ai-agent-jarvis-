import { StateGraph, Annotation, MemorySaver, START, END } from '@langchain/langgraph';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { z } from 'zod';
import { Goal, Memory, Run } from './models.js';
import { formatContextBlock, hydrateContext } from './agent/context.js';
import { commitApprovedPlan, tools } from './agent/tools.js';

const State = Annotation.Root(Object.fromEntries(
  ['runId', 'userId', 'age', 'goal', 'memories', 'history', 'context', 'intent', 'answer', 'question', 'plan', 'toolResult', 'videos', 'summary'].map(k => [k, Annotation()])));
const llm = () => new ChatGoogleGenerativeAI({ model: process.env.GEMINI_MODEL, apiKey: process.env.GEMINI_API_KEY, maxRetries: 2 });
const ask = (schema, prompt) => llm().withStructuredOutput(schema).invoke(prompt);

const traced = (name, fn) => async s => {
  const run = await Run.findById(s.runId);
  if (!run) throw new Error('Agent run not found');
  if (run.status === 'cancelled') throw new Error('Cancelled');
  const start = Date.now();
  const log = (status, note) => Run.updateOne({ _id: s.runId }, { $push: { trace: { name, status, note, ms: Date.now() - start, at: new Date() } } });
  await log('running', '');
  try { const out = await fn(s); await log('completed', out.note || ''); delete out.note; return out; }
  catch (e) { console.error(e); await log('failed', 'Step failed. Check the server log.'); throw e; }
};

async function youtube(q) {
  if (!process.env.YOUTUBE_API_KEY) return [];
  const url = 'https://www.googleapis.com/youtube/v3/search?' + new URLSearchParams({ part: 'snippet', type: 'video', safeSearch: 'strict', maxResults: '4', q, key: process.env.YOUTUBE_API_KEY });
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`YouTube returned ${res.status}`);
  const data = await res.json();
  return (data.items || []).map(i => ({ title: i.snippet.title, channel: i.snippet.channelTitle, url: `https://youtu.be/${i.id.videoId}` }));
}

const Intent = z.object({
  intent: z.enum(['chat', 'goal', 'save_memory', 'recalibrate', 'briefing']),
  answer: z.string().max(1200),
  question: z.string().max(500),
  memoryFact: z.string().max(500),
  memoryCategory: z.enum(['LIFE_STAGE', 'SCHEDULE', 'PREFERENCE', 'CONSTRAINT', 'WIN_BLOCKER']),
  goalId: z.string()
});

export const graph = new StateGraph(State)
  .addNode('memory', traced('Context hydration', async ({ userId }) => {
    const [context, legacyMemories, legacyGoals] = await Promise.all([
      hydrateContext(userId),
      Memory.find({ userId }).limit(30).lean(),
      Goal.find({ userId }).sort('-createdAt').limit(5).lean()
    ]);
    const memories = [
      ...context.memories.map(memory => `[${memory.category}] ${memory.fact}`),
      ...legacyMemories.map(memory => memory.value)
    ];
    const history = legacyGoals.map(goal => {
      const tasks = goal.tasks || [];
      return `${goal.title}: ${tasks.filter(task => task.done).length}/${tasks.length} done`;
    });
    return {
      age: context.age,
      context,
      memories,
      history,
      note: `${memories.length} memories, ${context.goals.length + history.length} goals`
    };
  }))
  .addNode('analyze', traced('Message analysis', async s => {
    if (/^(hi|hello|hey|hiya|howdy)(?:\s+(?:there|bro|buddy|goalpath))?[!.?,\s]*$/i.test(s.goal.trim())) {
      return { intent: 'chat', answer: 'Hey! I’m here to help. What would you like to work toward today?', note: 'Answered greeting' };
    }
    const result = await ask(Intent, `You are GoalPath, a supportive personal planning companion for a user aged ${s.age ?? 'unknown'}.
Write one natural, complete assistant reply in the answer field. Be direct and conversational, answer the user's actual message first, and never describe internal reasoning or progress.
Classify this message:
- chat: greetings, questions, or conversation; answer the user directly.
- goal: the user wants a concrete plan or roadmap.
- save_memory: only when the user explicitly asks you to remember something, or clearly shares a durable preference, schedule limit, constraint, life-stage fact, or blocker. Never classify greetings, small talk, or ordinary questions as save_memory. Extract a complete fact of at least 3 characters.
- recalibrate: the user explicitly says an existing goal schedule is blocked or behind.
- briefing: the user asks what to focus on today.
For goal, ask one concise clarification only if essential. For other intents, question must be empty. Use empty strings for unused fields. For recalibrate, use the matching active goal id from context or an empty string.
User message: ${s.goal}
${formatContextBlock(s.context)}
Legacy memory: ${s.memories.join('; ') || 'none'}
`);
    let intent = result.intent;
    let answer = result.answer.trim();
    const memoryFact = result.memoryFact.trim();
    if (intent === 'save_memory' && memoryFact.length < 3) {
      intent = 'chat';
      answer = 'I can remember a specific preference, schedule limit, or constraint. What would you like me to keep in mind?';
    } else if (intent === 'recalibrate' && !result.goalId) {
      intent = 'chat';
      answer ||= 'I can help adjust a goal timeline. Which goal is falling behind?';
    } else if (intent === 'chat' && !answer) {
      answer = 'I’m here to help. What would you like to work on?';
    }
    return {
      ...result,
      intent,
      answer,
      memoryFact,
      question: result.intent === 'goal' ? result.question : '',
      note: `${intent} intent`
    };
  }))
  .addNode('conversation', traced('Conversation response', async s => ({ summary: s.answer })))
  .addNode('planner', traced('Planning', async s => {
    const plan = await tools.proposeGoalPlan({ userId: s.userId, goal: s.goal });
    await Run.updateOne({ _id: s.runId }, { plan });
    return { plan, note: `${plan.milestones.length} milestones proposed` };
  }))
  .addNode('saveMemory', traced('Memory capture', async s => {
    const result = await tools.saveMemoryFact({
      userId: s.userId,
      fact: s.memoryFact,
      category: s.memoryCategory,
      source: 'AUTO_EXTRACTED'
    });
    await Run.updateOne({ _id: s.runId }, { plan: { type: 'MEMORY_SAVED', ...result } });
    return {
      toolResult: { type: 'MEMORY_SAVED', ...result },
      summary: result.saved ? `Saved to memory: ${result.fact}` : `That preference is already saved: ${result.fact}`,
      note: result.saved ? 'Saved a user-shared memory' : 'Memory fact was already present'
    };
  }))
  .addNode('recalibrate', traced('Timeline proposal', async s => {
    const result = await tools.recalculateGoalTimeline({ userId: s.userId, goalId: s.goalId, reason: s.goal });
    await Run.updateOne({ _id: s.runId }, { plan: result });
    return { toolResult: result, summary: result.explanation, note: 'Timeline proposal prepared' };
  }))
  .addNode('briefing', traced('Daily briefing', async s => {
    const result = await tools.generateDailyBriefing({ userId: s.userId });
    await Run.updateOne({ _id: s.runId }, { plan: { type: 'DAILY_BRIEFING', ...result } });
    return { toolResult: { type: 'DAILY_BRIEFING', ...result }, summary: result.summary, note: 'Prepared daily priorities' };
  }))
  .addNode('execute', traced('Save approved goal', async s => {
    let videos = [];
    try { videos = await youtube(s.plan.searchQuery); }
    catch (e) { console.error(e); }
    const goal = await commitApprovedPlan({ userId: s.userId, plan: s.plan, videos });
    return {
      videos,
      summary: `Saved "${goal.title}" with ${s.plan.milestones.length} milestones. Start with: ${s.plan.milestones[0].title}`,
      note: 'Approved goal and milestones saved'
    };
  }))
  .addEdge(START, 'memory')
  .addEdge('memory', 'analyze')
  .addConditionalEdges('analyze', s => {
    if (s.intent === 'goal') return s.question ? END : 'planner';
    if (s.intent === 'save_memory') return 'saveMemory';
    if (s.intent === 'recalibrate') return 'recalibrate';
    if (s.intent === 'briefing') return 'briefing';
    return 'conversation';
  }, [END, 'planner', 'saveMemory', 'recalibrate', 'briefing', 'conversation'])
  .addEdge('conversation', END)
  .addEdge('saveMemory', END)
  .addEdge('recalibrate', END)
  .addEdge('briefing', END)
  .addEdge('planner', 'execute')
  .addEdge('execute', END)
  .compile({ checkpointer: new MemorySaver(), interruptBefore: ['execute'] });

export async function advance(id, input) {
  try {
    const s = await graph.invoke(input, { configurable: { thread_id: String(id) } });
    const status = s.question
      ? 'needs_info'
      : s.summary
        ? 'completed'
        : s.plan?.type === 'PENDING_APPROVAL'
          ? 'awaiting_approval'
          : 'failed';
    const update = { status, summary: s.question || s.summary || 'The run did not produce a response.' };
    if (s.plan && s.plan.type !== 'PENDING_APPROVAL') update.plan = s.plan;
    await Run.updateOne({ _id: id, status: 'running' }, update);
  } catch (e) {
    console.error(e);
    await Run.updateOne({ _id: id, status: 'running' }, { status: 'failed', summary: 'The run failed. Check your keys and try again.' });
  }
}
