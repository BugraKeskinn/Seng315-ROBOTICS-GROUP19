import { pool } from "./db.js";
import { broadcast } from "./bus.js";

export async function logEvent(tsMs, kind, message, data = {}) {
  const payload = { tsMs, kind, message, data };
  await pool.query(
    "INSERT INTO events(ts_ms, kind, message, data) VALUES ($1, $2, $3, $4::jsonb)",
    [tsMs, kind, message, JSON.stringify(data)]
  );
  // Push to UI immediately
  broadcast("event", payload);
}

export async function getRobots() {
  const r = await pool.query("SELECT id, x, y, battery, state FROM robots ORDER BY id");
  const robots = {};
  for (const row of r.rows) {
    robots[row.id] = { id: row.id, pos: { x: row.x, y: row.y }, battery: row.battery, state: row.state };
  }
  return robots;
}

export async function getTasks() {
  const r = await pool.query(`
    SELECT id, name, pickup_x, pickup_y, dropoff_x, dropoff_y, status, assigned_robot
    FROM tasks
    ORDER BY id
  `);
  const tasks = {};
  for (const row of r.rows) {
    tasks[row.id] = {
      id: row.id,
      name: row.name,
      pickup: { x: row.pickup_x, y: row.pickup_y },
      dropoff: { x: row.dropoff_x, y: row.dropoff_y },
      status: row.status,
      assignedRobot: row.assigned_robot
    };
  }
  return tasks;
}

export async function getObstacles() {
  const r = await pool.query("SELECT id, x, y FROM obstacles ORDER BY id");
  const obstacles = {};
  for (const row of r.rows) obstacles[row.id] = { id: row.id, x: row.x, y: row.y };
  return obstacles;
}

export async function getRecentEvents(limit = 300) {
  const r = await pool.query(
    "SELECT ts_ms, kind, message, data FROM events ORDER BY id DESC LIMIT $1",
    [limit]
  );
  return r.rows.reverse().map(e => ({
    tsMs: Number(e.ts_ms),
    kind: e.kind,
    message: e.message,
    data: e.data ?? {}
  }));
}

export async function insertTask(task) {
  await pool.query(
    `INSERT INTO tasks(id, name, pickup_x, pickup_y, dropoff_x, dropoff_y, status, assigned_robot)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [task.id, task.name, task.pickup.x, task.pickup.y, task.dropoff.x, task.dropoff.y, task.status, task.assignedRobot]
  );
}

export async function insertObstacle(ob) {
  await pool.query("INSERT INTO obstacles(id, x, y) VALUES ($1, $2, $3)", [ob.id, ob.x, ob.y]);
}

export async function updateTaskAssignment(taskId, robotId) {
  await pool.query("UPDATE tasks SET status='ASSIGNED', assigned_robot=$2 WHERE id=$1 AND status='NEW'", [taskId, robotId]);
}

export async function updateTaskStatus(taskId, status) {
  await pool.query("UPDATE tasks SET status=$2 WHERE id=$1", [taskId, status]);
}

export async function updateRobotState(robotId, state) {
  await pool.query("UPDATE robots SET state=$2 WHERE id=$1", [robotId, state]);
}

export async function updateRobotPos(robotId, x, y) {
  await pool.query("UPDATE robots SET x=$2, y=$3 WHERE id=$1", [robotId, x, y]);
}

export async function decRobotBattery(robotId, amount = 1) {
  await pool.query("UPDATE robots SET battery = GREATEST(0, battery - $2) WHERE id=$1", [robotId, amount]);
}

export async function getMetaJson(key, fallback) {
  const r = await pool.query("SELECT v FROM bb_meta WHERE k=$1", [key]);
  if (r.rowCount === 0) return fallback;
  return r.rows[0].v ?? fallback;
}

export async function setMetaJson(key, value) {
  await pool.query(
    "INSERT INTO bb_meta(k, v) VALUES ($1, $2::jsonb) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v",
    [key, JSON.stringify(value)]
  );
}

export async function resetSystem({ seedRobots = true } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM tasks");
    await client.query("DELETE FROM obstacles");
    await client.query("DELETE FROM events");

    if (seedRobots) {
      await client.query("DELETE FROM robots");
      await client.query(`
        INSERT INTO robots(id, x, y, battery, state) VALUES
        ('R1', 2, 2, 100, 'IDLE'),
        ('R2', 10, 2, 100, 'IDLE'),
        ('R3', 2, 12, 100, 'IDLE')
      `);
    } else {
      await client.query("UPDATE robots SET battery=100, state='IDLE'");
    }

    const set = (k,v) => client.query("INSERT INTO bb_meta(k, v) VALUES ($1, $2::jsonb) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v", [k, JSON.stringify(v)]);
    await set("version", 0);
    await set("proposals", {});
    await set("decision", {});
    await set("tick_history", []);
    await set("active_paths", {});

    const ts = Math.floor(Date.now());
    await client.query(
      "INSERT INTO events(ts_ms, kind, message, data) VALUES ($1, $2, $3, $4::jsonb)",
      [ts, "info", "System reset from UI.", JSON.stringify({ tickId: 0, step: "reset" })]
    );

    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }

  // notify stream listeners quickly (best-effort)
  broadcast("event", { tsMs: Date.now(), kind: "info", message: "System reset from UI.", data: { step: "reset" } });
}
