import mongoose from 'mongoose';
import { Goal, User } from '../models.js';

if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in .env before running the additive migration');

await mongoose.connect(process.env.MONGODB_URI);
try {
  const [usersWithDateOfBirth, usersWithAutonomy] = await Promise.all([
    User.updateMany({ dateOfBirth: { $exists: false } }, { $set: { dateOfBirth: null } }),
    User.updateMany({ autonomyLevel: { $exists: false } }, { $set: { autonomyLevel: 'ASK_FIRST' } })
  ]);
  let goalsUpdated = 0;
  for await (const goal of Goal.find({
    $or: [
      { status: { $exists: false } },
      { status: null },
      { progressPercent: { $exists: false } }
    ]
  }).select('_id status progressPercent tasks').lean().cursor()) {
    const update = {};
    if (!goal.status) update.status = 'ACTIVE';
    if (goal.progressPercent == null) {
      const tasks = goal.tasks || [];
      const completed = tasks.filter(task => task.done).length;
      update.progressPercent = tasks.length ? Math.round((completed / tasks.length) * 100) : 0;
    }
    if (Object.keys(update).length) {
      await Goal.updateOne({ _id: goal._id }, { $set: update });
      goalsUpdated++;
    }
  }
  console.log(`Additive migration complete: ${usersWithDateOfBirth.modifiedCount} user DOB defaults, ${usersWithAutonomy.modifiedCount} autonomy defaults, ${goalsUpdated} goal defaults.`);
} finally {
  await mongoose.disconnect();
}
