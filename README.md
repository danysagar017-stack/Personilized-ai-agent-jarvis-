# GoalPath AI (core slice)
Problem: generic assistants forget your goals and progress. This app keeps user-controlled memory and plans from it.

## Run (Node 20+)
1. Run `npm install`.
2. Copy [.env.example](./.env.example) to `.env`:
   - Windows PowerShell: `Copy-Item .env.example .env`
   - macOS/Linux: `cp .env.example .env`
3. Open `.env` and fill these values:
   - `MONGODB_URI`: MongoDB Atlas connection string. Create a database user and allow your network IP in Atlas.
   - `JWT_SECRET`: a long random string used to sign login cookies. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   - `GEMINI_API_KEY`: API key from Google AI Studio.
   - `GEMINI_MODEL`: the Gemini model name. The example uses `gemini-2.5-flash`.
   - `YOUTUBE_API_KEY`: optional YouTube Data API v3 key for video recommendations. Leave blank to run without videos.
   - `PORT`: optional server port; it defaults to `4000`.
4. Never share or commit `.env`; it is already excluded by `.gitignore`.
5. Run `npm start`, then open http://localhost:4000.

## Agent graph
```mermaid
graph LR
 context-->analyze-->|chat|respond
 analyze-->|goal|planner-->|user approves|execute-->respond
 analyze-->|memory, briefing, or recalibration|tool-->respond
 analyze-->|needs info|End
```

 ## Goal workspace data
 The app uses additive Mongoose models in MongoDB. Existing `Memory`, `Goal`, `Run`, and user records are retained; the new `MemoryItem`, `Milestone`, and `AgentAuditLog` collections are created when first written. The safe backfill for nullable DOB, autonomy default, and missing legacy goal status/progress can be rerun with `npm run db:migrate:additive`; it only updates missing fields and never resets collections.

 Authenticated workspace APIs include `GET /api/goals`, `POST /api/goals/approve`, `PATCH /api/milestones/:id/toggle`, `/api/memory` CRUD, goal timeline proposal/application routes, and `GET /api/briefing`. Legacy `/api/memories` and task-completion routes remain supported.
## Limits
LangGraph conversation checkpoints are held in memory, so a partially completed run cannot be resumed after a server restart. Goal proposals are also stored on their `Run` record until approved or discarded.

## Not built yet
React/Vite/Tailwind UI, age wheel and age-adaptive companion, theme toggle, roadmap/planner/progress/reminder pages, node-cron reminders, proactive suggestions, password reset, account deletion, privacy notice, automated tests, deployment.
