import { manhattan } from "./utils.js";

export function proposeTaskAllocations({ robots, tasks }) {
  const proposals = [];
  for (const task of Object.values(tasks)) {
    if (task.status !== "NEW") continue;
    for (const robot of Object.values(robots)) {
      if (robot.state !== "IDLE") continue;
      const d = manhattan(robot.pos, task.pickup);
      const score = 1 / (1 + d);
      proposals.push({ taskId: task.id, robotId: robot.id, distance: d, score, reason: "nearest-idle-robot" });
    }
  }
  return proposals;
}

export function astarGrid({ start, goal, obstaclesSet, width, height }) {
  const [sx, sy] = start, [gx, gy] = goal;
  const key = (x, y) => `${x},${y}`;
  const h = (x, y) => Math.abs(x - gx) + Math.abs(y - gy);

  const open = [{ f: h(sx, sy), g: 0, x: sx, y: sy }];
  const came = new Map();
  const gScore = new Map([[key(sx, sy), 0]]);
  const closed = new Set();

  const popMin = () => {
    let minIdx = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[minIdx].f) minIdx = i;
    return open.splice(minIdx, 1)[0];
  };

  while (open.length) {
    const cur = popMin();
    const ck = key(cur.x, cur.y);
    if (closed.has(ck)) continue;
    closed.add(ck);

    if (cur.x === gx && cur.y === gy) {
      const path = [{ x: cur.x, y: cur.y }];
      let k = ck;
      while (came.has(k)) {
        k = came.get(k);
        const [px, py] = k.split(",").map(Number);
        path.push({ x: px, y: py });
      }
      path.reverse();
      return path;
    }

    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const nx = cur.x + dx, ny = cur.y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      if (obstaclesSet.has(key(nx, ny))) continue;

      const nk = key(nx, ny);
      const tentative = cur.g + 1;
      if (tentative < (gScore.get(nk) ?? Infinity)) {
        gScore.set(nk, tentative);
        came.set(nk, ck);
        open.push({ f: tentative + h(nx, ny), g: tentative, x: nx, y: ny });
      }
    }
  }
  return null;
}

export function proposePaths({ robots, tasks, obstacles, width, height }) {
  const obstaclesSet = new Set(Object.values(obstacles).map(o => `${o.x},${o.y}`));
  const paths = [];
  for (const task of Object.values(tasks)) {
    if (!task.assignedRobot || task.status !== "ASSIGNED") continue;
    const robot = robots[task.assignedRobot];
    if (!robot) continue;

    const start = [robot.pos.x, robot.pos.y];
    const pickup = [task.pickup.x, task.pickup.y];
    const dropoff = [task.dropoff.x, task.dropoff.y];

    const p1 = astarGrid({ start, goal: pickup, obstaclesSet, width, height });
    const p2 = p1 ? astarGrid({ start: pickup, goal: dropoff, obstaclesSet, width, height }) : null;

    if (p1 && p2) {
      const full = p1.concat(p2.slice(1));
      // pickup index is where pickup occurs in full path
      const pickupIndex = p1.length - 1;
      paths.push({ robotId: robot.id, taskId: task.id, path: full, cost: full.length, pickupIndex, note: "grid-astar-demo" });
    }
  }
  return paths;
}

export function detectConflicts({ paths }) {
  const nextSteps = new Map();
  for (const p of paths) {
    if (p.path && p.path.length >= 2) {
      const s = p.path[1];
      nextSteps.set(p.robotId, `${s.x},${s.y}`);
    }
  }
  const robots = Array.from(nextSteps.keys());
  const conflicts = [];
  for (let i = 0; i < robots.length; i++) {
    for (let j = i + 1; j < robots.length; j++) {
      const a = robots[i], b = robots[j];
      if (nextSteps.get(a) === nextSteps.get(b)) {
        const [x, y] = nextSteps.get(a).split(",").map(Number);
        conflicts.push({ type: "next-step-collision", robots: [a, b], cell: { x, y }, suggestion: `delay ${b} or replan` });
      }
    }
  }
  return conflicts;
}

export function chooseBestAllocationsWithExplanation(taskAllocations, { topK = 5 } = {}) {
  const byTask = new Map();
  for (const p of taskAllocations) {
    const arr = byTask.get(p.taskId) ?? [];
    arr.push(p);
    byTask.set(p.taskId, arr);
  }
  const chosen = [];
  const explanations = {};
  for (const [taskId, arr] of byTask.entries()) {
    arr.sort((a, b) => b.score - a.score);
    const best = arr[0];
    if (best) chosen.push(best);
    explanations[taskId] = {
      chosen: best ? { robotId: best.robotId, score: best.score, distance: best.distance, reason: best.reason } : null,
      candidates: arr.slice(0, topK).map(x => ({ robotId: x.robotId, score: x.score, distance: x.distance, reason: x.reason })),
      policy: "highest-score (1/(1+distance))"
    };
  }
  return { chosen, explanations };
}
