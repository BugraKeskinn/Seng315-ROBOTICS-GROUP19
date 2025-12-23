import { nowMs } from "./utils.js";
import { proposeTaskAllocations, proposePaths, detectConflicts, chooseBestAllocationsWithExplanation } from "./model.js";
import { getRobots, getTasks, getObstacles, updateTaskAssignment, updateRobotState, logEvent, getMetaJson, setMetaJson } from "./repo.js";
import { bumpVersion } from "./db.js";

function countByState(robots) {
  const c = {};
  for (const r of Object.values(robots)) c[r.state] = (c[r.state] ?? 0) + 1;
  return c;
}
function countByStatus(tasks) {
  const c = {};
  for (const t of Object.values(tasks)) c[t.status] = (c[t.status] ?? 0) + 1;
  return c;
}

export class Controller {
  constructor() {
    this.grid = { width: 24, height: 24 };
    this.maxHistory = 30;
  }

  async tick() {
    const tickId = await bumpVersion();
    const tickStart = nowMs();
    const steps = [];
    const ran = [];

    const [robots0, tasks0, obstacles0] = await Promise.all([getRobots(), getTasks(), getObstacles()]);

    // PerceptionKS
    {
      const t0 = nowMs();
      const inputs = { robots: Object.keys(robots0).length, tasks: Object.keys(tasks0).length, obstacles: Object.keys(obstacles0).length };
      await logEvent(nowMs(), "ks", "Perception checked environment (simulated).", { tickId, step: "PerceptionKS", inputs });
      steps.push({ step: "PerceptionKS", inputs, outputs: {}, durationMs: nowMs() - t0 });
      ran.push("PerceptionKS");
    }

    // TaskAllocationKS
    let taskAllocations = [];
    let allocationExplain = {};
    {
      const t0 = nowMs();
      const inputs = {
        newTasks: Object.values(tasks0).filter(t => t.status === "NEW").length,
        idleRobots: Object.values(robots0).filter(r => r.state === "IDLE").length
      };

      if (inputs.newTasks > 0 && inputs.idleRobots > 0) {
        taskAllocations = proposeTaskAllocations({ robots: robots0, tasks: tasks0 });
        const { explanations } = chooseBestAllocationsWithExplanation(taskAllocations);
        allocationExplain = explanations;

        await logEvent(nowMs(), "ks", `Proposed ${taskAllocations.length} task allocations.`, {
          tickId, step: "TaskAllocationKS", inputs, outputs: { proposals: taskAllocations.length, tasksWithCandidates: Object.keys(explanations).length }
        });
        ran.push("TaskAllocationKS");
      } else {
        await logEvent(nowMs(), "ks", "TaskAllocation skipped (no NEW tasks or no IDLE robots).", {
          tickId, step: "TaskAllocationKS", inputs, outputs: { proposals: 0 }, skipped: true
        });
        ran.push("TaskAllocationKS(skipped)");
      }

      steps.push({
        step: "TaskAllocationKS",
        inputs,
        outputs: { proposals: taskAllocations.length, tasksWithCandidates: Object.keys(allocationExplain).length },
        durationMs: nowMs() - t0
      });
    }

    // DecisionPolicy
    let decided = false;
    let lastChosenRobotId = null;
    let lastChosenTaskId = null;
    {
      const t0 = nowMs();
      const inputs = { allocationProposals: taskAllocations.length };
      let assignmentsApplied = 0;

      if (taskAllocations.length > 0) {
        const { chosen } = chooseBestAllocationsWithExplanation(taskAllocations);
        for (const p of chosen) {
          const task = tasks0[p.taskId];
          const robot = robots0[p.robotId];
          if (!task || task.status !== "NEW") continue;
          if (!robot || robot.state !== "IDLE") continue;

          await updateTaskAssignment(task.id, robot.id);
          await updateRobotState(robot.id, "BUSY");
          await logEvent(nowMs(), "ctrl", `Assigned task ${task.id} to ${robot.id}`, {
            tickId, step: "DecisionPolicy", taskId: task.id, robotId: robot.id, score: p.score, distance: p.distance, policy: "highest-score"
          });

          decided = true;
          assignmentsApplied += 1;
          lastChosenRobotId = robot.id;
          lastChosenTaskId = task.id;
        }
        ran.push("DecisionPolicy(taskAllocations)");
      } else {
        await logEvent(nowMs(), "ctrl", "DecisionPolicy: no allocation proposals to apply.", { tickId, step: "DecisionPolicy", skipped: true });
        ran.push("DecisionPolicy(skipped)");
      }

      steps.push({ step: "DecisionPolicy", inputs, outputs: { assignmentsApplied }, durationMs: nowMs() - t0 });
    }

    const [robots1, tasks1] = decided ? await Promise.all([getRobots(), getTasks()]) : [robots0, tasks0];

    // PathPlanningKS
    let paths = [];
    {
      const t0 = nowMs();
      const inputs = { assignedTasks: Object.values(tasks1).filter(t => t.status === "ASSIGNED").length, obstacles: Object.keys(obstacles0).length };
      paths = proposePaths({ robots: robots1, tasks: tasks1, obstacles: obstacles0, ...this.grid });
      await logEvent(nowMs(), "ks", `Planned ${paths.length} paths.`, { tickId, step: "PathPlanningKS", inputs, outputs: { paths: paths.length } });
      steps.push({ step: "PathPlanningKS", inputs, outputs: { paths: paths.length }, durationMs: nowMs() - t0 });
      ran.push("PathPlanningKS");
    }

    // ConflictResolverKS
    let conflicts = [];
    {
      const t0 = nowMs();
      const inputs = { paths: paths.length };
      conflicts = detectConflicts({ paths });
      await logEvent(nowMs(), "ks", `Detected ${conflicts.length} conflicts.`, { tickId, step: "ConflictResolverKS", inputs, outputs: { conflicts: conflicts.length } });
      steps.push({ step: "ConflictResolverKS", inputs, outputs: { conflicts: conflicts.length }, durationMs: nowMs() - t0 });
      ran.push("ConflictResolverKS");
    }

    const proposals = { taskAllocations, paths, conflicts };
    const decision = await getMetaJson("decision", { assignments: {}, explanations: {}, lastChosenRobotId: null, lastChosenTaskId: null });

    const assignments = {};
    for (const t of Object.values(tasks1)) {
      if (t.status === "ASSIGNED" && t.assignedRobot) assignments[t.id] = { robotId: t.assignedRobot, policy: "highest-score" };
    }
    decision.assignments = assignments;
    decision.explanations = allocationExplain;
    decision.lastChosenRobotId = lastChosenRobotId;
    decision.lastChosenTaskId = lastChosenTaskId;

    await setMetaJson("proposals", proposals);
    await setMetaJson("decision", decision);

    // history summary
    const history = await getMetaJson("tick_history", []);
    const summary = {
      tickId,
      tsMs: nowMs(),
      durationMs: nowMs() - tickStart,
      steps,
      robots: { total: Object.keys(robots1).length, byState: countByState(robots1) },
      tasks: { total: Object.keys(tasks1).length, byStatus: countByStatus(tasks1) },
      obstacles: Object.keys(obstacles0).length,
      highlights: { lastChosenRobotId, lastChosenTaskId }
    };
    const nextHistory = Array.isArray(history) ? history.concat([summary]).slice(-this.maxHistory) : [summary];
    await setMetaJson("tick_history", nextHistory);

    await logEvent(nowMs(), "bb", "Tick completed.", { tickId, step: "TickEnd", durationMs: summary.durationMs });

    return { tickId, ran, summary };
  }
}
