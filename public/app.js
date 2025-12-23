let autoTimer = null;
let lastState = null;
let liveEvents = [];
let streamConnected = false;

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error ?? "Request failed");
  return data;
}

function fmtTime(tsMs) {
  const d = new Date(tsMs);
  return d.toLocaleTimeString();
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c]));
}

function countByStatus(tasks) {
  const counts = {};
  for (const t of Object.values(tasks || {})) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return counts;
}

function renderTable(headers, rows) {
  const thead = headers.map(h => `<th>${esc(h)}</th>`).join("");
  const tbody = rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
  const empty = `<tr><td colspan="${headers.length}">—</td></tr>`;
  return `<table class="table"><thead><tr>${thead}</tr></thead><tbody>${tbody || empty}</tbody></table>`;
}

function setTab(tab) {
  document.querySelectorAll(".tabBtn").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  document.getElementById("tab-alloc").classList.toggle("hidden", tab !== "alloc");
  document.getElementById("tab-paths").classList.toggle("hidden", tab !== "paths");
  document.getElementById("tab-conflicts").classList.toggle("hidden", tab !== "conflicts");
}

function renderTimeline(tickHistory) {
  if (!Array.isArray(tickHistory) || tickHistory.length === 0) return "—";
  const last = tickHistory[tickHistory.length - 1];
  const cards = (last.steps || []).map(s => {
    const inStr = Object.entries(s.inputs || {}).map(([k,v]) => `${k}: ${v}`).join(", ");
    const outStr = Object.entries(s.outputs || {}).map(([k,v]) => `${k}: ${v}`).join(", ");
    return `
      <div class="card mini">
        <div><b>${esc(s.step)}</b> <span class="muted">(${esc(s.durationMs)} ms)</span></div>
        <div class="muted"><b>in:</b> ${esc(inStr || "—")}</div>
        <div class="muted"><b>out:</b> ${esc(outStr || "—")}</div>
      </div>`;
  }).join("");
  return `
    <div class="muted">tickId: <b>${esc(last.tickId)}</b> | total: ${esc(last.durationMs)} ms | ${esc(fmtTime(last.tsMs))}</div>
    <div class="miniGrid">${cards}</div>`;
}

function renderProposals(st) {
  const alloc = st.proposals?.taskAllocations || [];
  const paths = st.proposals?.paths || [];
  const conflicts = st.proposals?.conflicts || [];

  const allocRows = alloc.slice().sort((a,b) => (b.score - a.score)).slice(0, 200).map(p => [
    p.taskId, p.robotId, p.distance, Number(p.score).toFixed(3), p.reason
  ]);
  document.getElementById("tab-alloc").innerHTML = renderTable(["taskId","robotId","distance","score","reason"], allocRows);

  const pathRows = paths.map(p => [p.taskId, p.robotId, p.cost, (p.path?.length ?? 0), p.note]);
  document.getElementById("tab-paths").innerHTML = renderTable(["taskId","robotId","cost","pathLen","note"], pathRows);

  const confRows = conflicts.map(c => [c.type, (c.robots||[]).join(","), `${c.cell?.x ?? "?"},${c.cell?.y ?? "?"}`, c.suggestion]);
  document.getElementById("tab-conflicts").innerHTML = renderTable(["type","robots","cell","suggestion"], confRows);
}

function renderDecisionExplanation(st) {
  const expl = st.decision?.explanations || {};
  const chosenTaskId = st.decision?.lastChosenTaskId;
  const chosenRobotId = st.decision?.lastChosenRobotId;

  const keys = Object.keys(expl);
  if (keys.length === 0) return "— (No allocation explanations yet. Add a NEW task and tick.)";

  const blocks = keys.map(taskId => {
    const e = expl[taskId];
    const chosen = e?.chosen;
    const candidates = e?.candidates || [];
    const chosenLine = chosen
      ? `Chosen: <b>${esc(chosen.robotId)}</b> (score ${esc(Number(chosen.score).toFixed(3))}, distance ${esc(chosen.distance)})`
      : "Chosen: —";
    const candList = candidates.map(c => `${esc(c.robotId)} (s=${esc(Number(c.score).toFixed(3))}, d=${esc(c.distance)})`).join("<br/>") || "—";
    const focus = (taskId === chosenTaskId) ? "focus" : "";
    return `
      <div class="exBlock ${focus}">
        <div><b>Task ${esc(taskId)}</b> <span class="muted">${esc(e?.policy || "")}</span></div>
        <div class="muted">${chosenLine}</div>
        <div class="muted" style="margin-top:6px;"><b>Top candidates:</b><br/>${candList}</div>
      </div>`;
  }).join("");

  return `
    <div class="muted">Last chosen: <b>${esc(chosenRobotId ?? "—")}</b> for task <b>${esc(chosenTaskId ?? "—")}</b></div>
    <div class="exBlocks">${blocks}</div>`;
}

function buildBoard(st) {
  const w = st.grid?.width ?? 24;
  const h = st.grid?.height ?? 24;
  const boardEl = document.getElementById("board");
  boardEl.style.gridTemplateColumns = `repeat(${w}, var(--cell))`;
  boardEl.style.gridTemplateRows = `repeat(${h}, var(--cell))`;

  const chosenRobotId = st.decision?.lastChosenRobotId;

  const obstacleAt = new Set(Object.values(st.obstacles || {}).map(ob => `${ob.x},${ob.y}`));
  const robotsAt = new Map();
  for (const r of Object.values(st.robots || {})) {
    const k = `${r.pos.x},${r.pos.y}`;
    robotsAt.set(k, (robotsAt.get(k) ?? []).concat([r]));
  }
  const activePaths = st.activePaths || {};

  // Helpers
  const addList = (map, key, val) => map.set(key, (map.get(key) ?? []).concat([val]));
  const inc = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const mark = (count, label) => !count ? "" : (count === 1 ? label : `${label}×${count}`);

  // Determine if a task has been picked up (box removed from pickup):
  // If its assigned robot has an active path with idx >= pickupIndex, we treat it as picked.
  const pickedTaskIds = new Set();
  for (const [rid, ap] of Object.entries(activePaths)) {
    if (!ap?.taskId) continue;
    const idx = Number.isInteger(ap.idx) ? ap.idx : 0;
    const pidx = Number.isInteger(ap.pickupIndex) ? ap.pickupIndex : null;
    if (pidx != null && idx >= pidx) pickedTaskIds.add(ap.taskId);
    if (ap.carrying) pickedTaskIds.add(ap.taskId);
  }

  // Task markers:
  // - Pickup shows BOX = "B" (not "P")
  // - When picked, "B" disappears from pickup
  // - Dropoff "D" stays until COMPLETED, then disappears
  const boxCount = new Map();      // pickup markers
  const dropoffCount = new Map();  // dropoff markers
  const boxTasks = new Map();
  const dropoffTasks = new Map();

  for (const t of Object.values(st.tasks || {})) {
    if (t.status === "COMPLETED") continue; // remove B and D when done
    const pk = `${t.pickup.x},${t.pickup.y}`;
    const dk = `${t.dropoff.x},${t.dropoff.y}`;

    // Box at pickup only if not yet picked up
    if (!pickedTaskIds.has(t.id)) {
      inc(boxCount, pk);
      addList(boxTasks, pk, t.id);
    }

    // Dropoff marker always while active (until completed)
    inc(dropoffCount, dk);
    addList(dropoffTasks, dk, t.id);
  }

  const cells = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const key = `${x},${y}`;
      let cls = "cell";
      let txt = "";
      const titleParts = [`(${key})`];

      const isObstacle = obstacleAt.has(key);
      if (isObstacle) {
        cls += " obstacle";
        txt = "■";
        titleParts.push("Obstacle");
      }

      const robotsHere = robotsAt.get(key) ?? [];

      const bN = boxCount.get(key) ?? 0;
      const dN = dropoffCount.get(key) ?? 0;
      const bMark = mark(bN, "B");
      const dMark = mark(dN, "D");

      if (bN > 0) { cls += " pickup"; titleParts.push(`Box pickup: ${(boxTasks.get(key) ?? []).join(",")}`); }
      if (dN > 0) { cls += " dropoff"; titleParts.push(`Dropoff: ${(dropoffTasks.get(key) ?? []).join(",")}`); }

      const marks = [bMark, dMark].filter(Boolean).join("/");

if (robotsHere.length > 0) {
  cls += " robot";
  // If any robot busy, mark busy (cosmetic)
  if (robotsHere.some(r => r.state === "BUSY")) cls += " busy";
  // highlight if chosen robot is in this cell
  if (chosenRobotId && robotsHere.some(r => r.id === chosenRobotId)) cls += " chosen";

  for (const r of robotsHere) titleParts.push(`Robot ${r.id} (${r.state})`);

  // Requested: if multiple robots overlap, show "R1+R2" (and include B if carrying)
  const robotLabels = robotsHere
    .map(r => {
      const carrying = Boolean(activePaths?.[r.id]?.carrying);
      return carrying ? `${r.id}+B` : r.id;
    })
    .sort();

  // If task markers also exist, append them after robots: "R1+R2+B/D"
  txt = robotLabels.join("+") + (marks ? `+${marks}` : "");
} else if (!isObstacle) {
  txt = marks;
}

      cells.push(`<div class="${cls}" title="${esc(titleParts.join(" | "))}">${esc(txt)}</div>`);
    }
  }
  boardEl.innerHTML = cells.join("");
}

function filterEvents(events, { kind, q, onlyTick, tickId }) {
  let out = events || [];
  if (kind) out = out.filter(e => e.kind === kind);
  if (q) {
    const qq = q.toLowerCase();
    out = out.filter(e => (e.message || "").toLowerCase().includes(qq) || JSON.stringify(e.data || {}).toLowerCase().includes(qq));
  }
  if (onlyTick && tickId != null) out = out.filter(e => Number(e.data?.tickId) === Number(tickId));
  return out;
}

function renderEvents(st) {
  const kind = document.getElementById("kindFilter").value;
  const q = document.getElementById("searchFilter").value;
  const onlyTickEl = document.getElementById("onlyThisTick");
  const onlyTick = onlyTickEl ? onlyTickEl.checked : false;
  const tickId = st?.version;

  const out = filterEvents(liveEvents, { kind, q, onlyTick, tickId })
    .slice(-400)
    .map(e => {
      const tid = e.data?.tickId;
      const step = e.data?.step;
      const tag = tid != null ? `t${tid}` : "";
      const stepTag = step ? `/${step}` : "";
      return `[${fmtTime(e.tsMs)}] (${e.kind}) ${tag}${stepTag} ${e.message}`;
    })
    .join("\n");

  document.getElementById("events").textContent = out || "(no events)";
}

async function refreshFromState(st) {
  if (!st) return;
  lastState = st;

  document.getElementById("state").textContent = JSON.stringify({
    grid: st.grid,
    version: st.version,
    robots: st.robots,
    tasks: st.tasks,
    obstacles: st.obstacles,
    proposals: st.proposals,
    decision: st.decision,
    activePaths: st.activePaths
  }, null, 2);

  // Summary
  const robotCount = Object.keys(st.robots || {}).length;
  const taskCount = Object.keys(st.tasks || {}).length;
  const obstacleCount = Object.keys(st.obstacles || {}).length;
  const byStatus = countByStatus(st.tasks);
  const conflicts = (st.proposals?.conflicts || []).length;
  const statusLines = Object.entries(byStatus).length ? Object.entries(byStatus).map(([k,v]) => `${k}: ${v}`).join(", ") : "—";

  document.getElementById("summary").innerHTML = `
    <div><b>Robots:</b> ${robotCount}</div>
    <div><b>Tasks:</b> ${taskCount} <span class="muted">(${esc(statusLines)})</span></div>
    <div><b>Obstacles:</b> ${obstacleCount}</div>
    <div><b>Conflicts:</b> ${conflicts}</div>`;

  // Execution status
  let exec = { running:false, intervalMs:"?", activeCount:0 };
  try { exec = await api("/api/execute/status"); } catch(e) { /* ignore */ }
  document.getElementById("execStatus").innerHTML = `
    <div><b>Running:</b> ${exec.running ? "YES" : "NO"}</div>
    <div><b>Interval:</b> ${exec.intervalMs} ms</div>
    <div><b>Active paths:</b> ${exec.activeCount}</div>
    <div class="muted" style="margin-top:6px;">ActivePaths are stored on the Blackboard (bb_meta.active_paths).</div>
  `;

  buildBoard(st);
  document.getElementById("timeline").innerHTML = renderTimeline(st.tickHistory);
  renderProposals(st);
  document.getElementById("decisionExplain").innerHTML = renderDecisionExplanation(st);
  renderEvents(st);

  document.getElementById("status").textContent = `tickId (bb.version) = ${st.version} | SSE: ${streamConnected ? "ON" : "OFF"}`;
}

async function fetchStateOnce() {
  const st = await api("/api/state");
  // initialize liveEvents with DB history on first load
  if (liveEvents.length === 0 && Array.isArray(st.events)) liveEvents = st.events.slice(-300);
  await refreshFromState(st);
}


async function addTask() {
  const body = {
    name: document.getElementById("tName").value,
    pickupX: Number(document.getElementById("pX").value),
    pickupY: Number(document.getElementById("pY").value),
    dropoffX: Number(document.getElementById("dX").value),
    dropoffY: Number(document.getElementById("dY").value)
  };
  const out = await api("/api/task", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  document.getElementById("taskMsg").textContent = `Created taskId: ${out.taskId}`;
  // Force refresh in case SSE state update is delayed
  await fetchStateOnce();
}

async function addObstacle() {
  const body = { x: Number(document.getElementById("oX").value), y: Number(document.getElementById("oY").value) };
  const out = await api("/api/obstacle", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  document.getElementById("obsMsg").textContent = `Added obstacleId: ${out.obstacleId}`;
  await fetchStateOnce();
}

async function resetSystem() {
  const ok = confirm("Reset system? This will clear tasks/obstacles/events and reset robots.");
  if (!ok) return;
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null;
}
  await api("/api/reset", { method: "POST" });
  liveEvents = [];
  await fetchStateOnce();
}


async function startExec() {
  const ms = Number(document.getElementById("speedMs").value);
  await api("/api/execute/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ intervalMs: ms }) });
}

async function stopExec() {
  await api("/api/execute/stop", { method: "POST" });
}

async function stepExec() {
  await api("/api/execute/step", { method: "POST" });
}

function connectStream() {
  const es = new EventSource("/api/stream");
  streamConnected = true;

  es.addEventListener("hello", () => {
    streamConnected = true;
    document.getElementById("events").textContent = "Connected. Waiting for events…";
  });

  es.addEventListener("event", (msg) => {
    try {
      const e = JSON.parse(msg.data);
      liveEvents.push(e);
      if (liveEvents.length > 2000) liveEvents = liveEvents.slice(-2000);
      // render events without full refresh
      if (lastState) renderEvents(lastState);
    } catch (_) {}
  });

  es.addEventListener("state", (msg) => {
    try {
      const st = JSON.parse(msg.data);
      refreshFromState(st).catch(console.error);
    } catch (_) {}
  });

  es.onerror = () => {
    streamConnected = false;
  };
}

document.getElementById("resetBtn").addEventListener("click", () => resetSystem().catch(alert));
document.getElementById("addTaskBtn").addEventListener("click", () => addTask().catch(alert));
document.getElementById("addObsBtn").addEventListener("click", () => addObstacle().catch(alert));

document.getElementById("execStartBtn").addEventListener("click", () => startExec().catch(alert));
document.getElementById("execStopBtn").addEventListener("click", () => stopExec().catch(alert));
document.getElementById("execStepBtn").addEventListener("click", () => stepExec().catch(alert));

document.getElementById("kindFilter").addEventListener("change", () => lastState && renderEvents(lastState));
document.getElementById("searchFilter").addEventListener("input", () => lastState && renderEvents(lastState));
document.querySelectorAll(".tabBtn").forEach(b => b.addEventListener("click", () => setTab(b.dataset.tab)));

setTab("alloc");
fetchStateOnce().catch(console.error);
connectStream();
