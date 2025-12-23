import express from "express";
import path from "path";
import { fileURLToPath } from "url";

import { waitForDb, getMeta } from "./src/db.js";
import { Controller } from "./src/controller.js";
import { uid8, nowMs, clampInt } from "./src/utils.js";
import {
  getRobots, getTasks, getObstacles, getRecentEvents,
  insertTask, insertObstacle, logEvent,
  getMetaJson, resetSystem
} from "./src/repo.js";
import { addClient, removeClient, broadcast } from "./src/bus.js";
import { loadPathsFromProposals, stepExecutionOnce, getActivePaths, clearActivePaths } from "./src/executor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const controller = new Controller();
const GRID_MAX = 23;

let execTimer = null;
let execIntervalMs = 400;

async function snapshot() {
  const [robots, tasks, obstacles, events, proposals, decision, version, tickHistory, activePaths] = await Promise.all([
    getRobots(),
    getTasks(),
    getObstacles(),
    getRecentEvents(300),
    getMetaJson("proposals", { taskAllocations: [], paths: [], conflicts: [] }),
    getMetaJson("decision", { assignments: {}, explanations: {}, lastChosenRobotId: null, lastChosenTaskId: null }),
    getMeta("version"),
    getMetaJson("tick_history", []),
    getMetaJson("active_paths", {})
  ]);

  return {
    grid: { width: 24, height: 24 },
    version: typeof version === "number" ? version : Number(version ?? 0),
    robots, tasks, obstacles, proposals, decision, tickHistory, activePaths, events
  };
}

async function snapshotLite() {
  const [robots, tasks, obstacles, proposals, decision, version, tickHistory, activePaths] = await Promise.all([
    getRobots(), getTasks(), getObstacles(),
    getMetaJson("proposals", { taskAllocations: [], paths: [], conflicts: [] }),
    getMetaJson("decision", { assignments: {}, explanations: {}, lastChosenRobotId: null, lastChosenTaskId: null }),
    getMeta("version"),
    getMetaJson("tick_history", []),
    getMetaJson("active_paths", {})
  ]);
  return { grid: { width: 24, height: 24 }, version: typeof version === "number" ? version : Number(version ?? 0), robots, tasks, obstacles, proposals, decision, tickHistory, activePaths };
}

async function broadcastState() {
  const st = await snapshotLite();
  broadcast("state", st);
}


async function ensurePlannedPaths() {
  const proposals = await getMetaJson("proposals", { paths: [] });
  const hasPaths = Array.isArray(proposals?.paths) && proposals.paths.length > 0;
  if (hasPaths) return true;

  await logEvent(nowMs(), "info", "No planned paths found — running tick automatically.", { step: "AutoTick" });
  await controller.tick();
  return true;
}

async function stopExecutionInternal() {
  if (execTimer) {
    clearInterval(execTimer);
    execTimer = null;
    await logEvent(nowMs(), "info", "Execution stopped.", { step: "ExecutionStop" });
  }
}

async function startExecutionInternal(intervalMs) {
  if (execTimer) return;
  execIntervalMs = intervalMs ?? execIntervalMs;

  // If no active paths, ensure we have planned paths (auto-tick if needed) then load them
  const active = await getActivePaths();
  if (!active || Object.keys(active).length === 0) {
    await ensurePlannedPaths();
    await loadPathsFromProposals();
    await logEvent(nowMs(), "info", "Loaded active paths from latest planned proposals.", { step: "ExecutionLoadPaths" });
  }

  execTimer = setInterval(async () => {
    try {
      const r = await stepExecutionOnce();
      await broadcastState();
      if (r?.completedTaskIds && r.completedTaskIds.length > 0) {
        await controller.tick();
        await broadcastState();
      }
      if (r.activeCount === 0) {
        await stopExecutionInternal();
        await clearActivePaths();
        await broadcastState();
      }
    } catch (e) {
      await logEvent(nowMs(), "info", `Execution error: ${String(e?.message ?? e)}`, { step: "ExecutionError" });
      await stopExecutionInternal();
    }
  }, execIntervalMs);

  await logEvent(nowMs(), "info", `Execution started (interval ${execIntervalMs}ms).`, { step: "ExecutionStart", intervalMs: execIntervalMs });
  await broadcastState();
}


async function afterWriteBroadcast(kind, message, data) {
  // Centralized helper: write event + broadcast state
  await logEvent(nowMs(), kind, message, data);
  await broadcastState();
}

// SSE stream
app.get("/api/stream", async (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "Access-Control-Allow-Origin": "*"
  });
  res.write("event: hello\n");
  res.write(`data: ${JSON.stringify({ ok: true, tsMs: Date.now() })}\n\n`);

  addClient(res);
  req.on("close", () => removeClient(res));

  // send current state immediately
  try {
    const st = await snapshotLite();
    res.write("event: state\n");
    res.write(`data: ${JSON.stringify(st)}\n\n`);
  } catch (_) {}
});

app.get("/api/state", async (req, res) => {
  try { res.json(await snapshot()); }
  catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

app.post("/api/task", async (req, res) => {
  try {
    const { name, pickupX, pickupY, dropoffX, dropoffY } = req.body ?? {};
    const pX = clampInt(pickupX, 0, GRID_MAX);
    const pY = clampInt(pickupY, 0, GRID_MAX);
    const dX = clampInt(dropoffX, 0, GRID_MAX);
    const dY = clampInt(dropoffY, 0, GRID_MAX);
    if (typeof name !== "string" || pX === null || pY === null || dX === null || dY === null) return res.status(400).json({ error: "Invalid body. Coords must be integers in 0..23." });

    const task = { id: uid8(), name, pickup: { x: pX, y: pY }, dropoff: { x: dX, y: dY }, status: "NEW", assignedRobot: null };
    await insertTask(task);
    await afterWriteBroadcast("bb", `Task created: ${name}`, { taskId: task.id, step: "CreateTask" });
    res.json({ taskId: task.id });
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

app.post("/api/obstacle", async (req, res) => {
  try {
    const ox = clampInt(req.body?.x, 0, GRID_MAX);
    const oy = clampInt(req.body?.y, 0, GRID_MAX);
    if (ox === null || oy === null) return res.status(400).json({ error: "Invalid body. x,y must be integers in 0..23." });

    const ob = { id: uid8(), x: ox, y: oy };
    await insertObstacle(ob);
    await afterWriteBroadcast("bb", "Obstacle added", { obstacleId: ob.id, x: ox, y: oy, step: "AddObstacle" });
    res.json({ obstacleId: ob.id });
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

app.post("/api/tick", async (req, res) => {
  try {
    const out = await controller.tick();
    await broadcastState();
    res.json(out);
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

app.post("/api/reset", async (req, res) => {
  try {
    await stopExecutionInternal();
    await resetSystem({ seedRobots: true });
    await broadcastState();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

// Execution controls
app.get("/api/execute/status", async (req, res) => {
  const active = await getActivePaths();
  res.json({ running: Boolean(execTimer), intervalMs: execIntervalMs, activeCount: Object.keys(active || {}).length });
});

app.post("/api/execute/start", async (req, res) => {
  try {
    const ms = Number.isInteger(req.body?.intervalMs) ? req.body.intervalMs : undefined;
    await startExecutionInternal(ms);
    res.json({ ok: true, intervalMs: execIntervalMs });
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

app.post("/api/execute/stop", async (req, res) => {
  try {
    await stopExecutionInternal();
    await broadcastState();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

app.post("/api/execute/step", async (req, res) => {
  try {
    const active = await getActivePaths();
    if (!active || Object.keys(active).length === 0) {
      await ensurePlannedPaths();
      await loadPathsFromProposals();
    }
    const r = await stepExecutionOnce();
    await broadcastState();
    if (r?.completedTaskIds && r.completedTaskIds.length > 0) {
      await controller.tick();
      await broadcastState();
    }
    res.json(r);
  } catch (e) { res.status(500).json({ error: String(e?.message ?? e) }); }
});

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
(async () => {
  await waitForDb();
  app.listen(PORT, () => console.log(`App running at http://localhost:${PORT}`));
})();
