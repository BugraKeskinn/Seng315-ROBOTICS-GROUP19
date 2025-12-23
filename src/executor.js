import { nowMs } from "./utils.js";
import { getMetaJson, setMetaJson, getRobots, getTasks, updateRobotPos, decRobotBattery, updateTaskStatus, updateRobotState, logEvent } from "./repo.js";

function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

/**
 * active_paths structure:
 * {
 *   R1: { taskId, path: [{x,y}...], idx: 0, pickupIndex, phase: "toPickup"|"toDropoff" }
 * }
 */
export async function loadPathsFromProposals() {
  const proposals = await getMetaJson("proposals", { paths: [] });
  const paths = proposals.paths || [];
  const active = {};
  for (const p of paths) {
    if (!p.robotId || !p.taskId || !Array.isArray(p.path) || p.path.length < 2) continue;
    active[p.robotId] = {
      taskId: p.taskId,
      path: p.path,
      idx: 0,
      pickupIndex: Number.isInteger(p.pickupIndex) ? p.pickupIndex : null,
      phase: "toPickup"
    };
  }
  await setMetaJson("active_paths", active);
  return active;
}

export async function clearActivePaths() {
  await setMetaJson("active_paths", {});
}

export async function getActivePaths() {
  const a = await getMetaJson("active_paths", {});
  return (a && typeof a === "object") ? a : {};
}

export async function stepExecutionOnce() {
  const active = await getActivePaths();
  const robots = await getRobots();
  const tasks = await getTasks();

  const completedTaskIds = [];
  let moved = 0;
  const nextActive = clone(active);

  for (const [robotId, st] of Object.entries(active)) {
    const robot = robots[robotId];
    if (!robot) { delete nextActive[robotId]; continue; }

    const task = tasks[st.taskId];
    if (!task) { delete nextActive[robotId]; continue; }

    const path = st.path || [];
    const idx = Number.isInteger(st.idx) ? st.idx : 0;
    const pickupIndex = Number.isInteger(st.pickupIndex) ? st.pickupIndex : null;

    // Mark task IN_PROGRESS once
    if (task.status === "ASSIGNED") {
      await updateTaskStatus(task.id, "IN_PROGRESS");
      await logEvent(nowMs(), "ctrl", `Execution started for task ${task.id} by ${robotId}`, { step: "ExecutionStart", taskId: task.id, robotId });
    }

    // If path is invalid or already done, finalize immediately
    if (!Array.isArray(path) || path.length < 2 || idx >= path.length - 1) {
      await updateTaskStatus(task.id, "COMPLETED");
      completedTaskIds.push(task.id);
      await updateRobotState(robotId, "IDLE");
      await logEvent(nowMs(), "ctrl", `Task ${task.id} completed by ${robotId}`, { step: "ExecutionDone", taskId: task.id, robotId });
      delete nextActive[robotId];
      continue;
    }

    // Move one step
    const nextIdx = idx + 1;
    const next = path[nextIdx];

    await updateRobotPos(robotId, next.x, next.y);
    await decRobotBattery(robotId, 1);
    moved += 1;

    // Pickup event: when arriving at pickupIndex, start carrying box
    if (pickupIndex != null && nextIdx === pickupIndex) {
      nextActive[robotId].carrying = true;
      nextActive[robotId].phase = "toDropoff";
      await logEvent(nowMs(), "ctrl", `Robot ${robotId} picked up BOX (B) for task ${task.id}`, { step: "PickupReached", taskId: task.id, robotId });
    }

    // Always log movement
    await logEvent(nowMs(), "bb", `Robot ${robotId} moved to (${next.x},${next.y})`, { step: "RobotMove", robotId, taskId: task.id, x: next.x, y: next.y });

    // If this move reaches the final cell, complete immediately (no extra step)
    if (nextIdx >= path.length - 1) {
      await updateTaskStatus(task.id, "COMPLETED");
      completedTaskIds.push(task.id);
      await updateRobotState(robotId, "IDLE");
      await logEvent(nowMs(), "ctrl", `Task ${task.id} delivered (BOX dropped). Completed by ${robotId}`, { step: "ExecutionDone", taskId: task.id, robotId });
      delete nextActive[robotId];
      continue;
    }

    nextActive[robotId].idx = nextIdx;
  }

  await setMetaJson("active_paths", nextActive);
  return { moved, activeCount: Object.keys(nextActive).length, completedTaskIds };
}
