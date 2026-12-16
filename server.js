// Setpoint Lab — a small-scale simulation of a plant optimization loop.
//
//   sensors (simulated) -> state -> optimizer PROPOSES set-point changes
//   -> safety envelope checks -> operator approves/rejects -> audit log
//
// Nothing is applied automatically. Every event is appended to
// data/audit.jsonl and streamed to the UI over Server-Sent Events.

import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4300;
const AUDIT_FILE = path.join(__dirname, "data", "audit.jsonl");
const LEARNING_FILE = path.join(__dirname, "data", "learning.json");
fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });

// ---------------------------------------------------------------------------
// Safety envelope — hard limits. A proposal or manual entry outside these is
// clamped/rejected and the reason is shown to the operator and audited.
// ---------------------------------------------------------------------------
const ENVELOPE = {
  flowRate:      { min: 60,  max: 160, unit: "L/min", label: "Flow rate" },
  currentDensity:{ min: 200, max: 400, unit: "A/m²",  label: "Current density" },
  acidConc:      { min: 140, max: 210, unit: "g/L",   label: "Acid concentration" },
  cellTemp:      { min: 30,  max: 65,  unit: "°C",    label: "Cell temperature" },
};

function checkEnvelope(setpoints) {
  // Returns { ok, violations: [string] } — checks raw set-points and the
  // cell temperature those set-points would produce.
  const violations = [];
  for (const key of ["flowRate", "currentDensity", "acidConc"]) {
    const { min, max, unit, label } = ENVELOPE[key];
    if (setpoints[key] < min) violations.push(`${label} ${setpoints[key].toFixed(1)} ${unit} is below safe minimum ${min} ${unit}`);
    if (setpoints[key] > max) violations.push(`${label} ${setpoints[key].toFixed(1)} ${unit} exceeds safe maximum ${max} ${unit}`);
  }
  const predictedTemp = predictTemp(setpoints.currentDensity);
  if (predictedTemp > ENVELOPE.cellTemp.max)
    violations.push(`Predicted cell temperature ${predictedTemp.toFixed(1)} °C exceeds safe cell temperature ${ENVELOPE.cellTemp.max} °C`);
  if (predictedTemp < ENVELOPE.cellTemp.min)
    violations.push(`Predicted cell temperature ${predictedTemp.toFixed(1)} °C is below safe minimum ${ENVELOPE.cellTemp.min} °C`);
  return { ok: violations.length === 0, violations };
}

function predictTemp(currentDensity) {
  // Joule heating: temperature rises with current density. Tuned so the
  // DERIVED temperature limit (65 °C) binds before the raw current-density
  // maximum (400 A/m²) does — at 395 A/m² the predicted temperature is
  // ~65.1 °C, so the envelope rejects on temperature, not on the raw limit.
  return 28 + (currentDensity - 200) * 0.192;
}

// ---------------------------------------------------------------------------
// Process model — deliberately simple, deterministic heuristics so the
// optimizer's predictions and the plant's response use the SAME model.
// ---------------------------------------------------------------------------
function modelKPIs(s, feedGrade) {
  const temp = predictTemp(s.currentDensity);
  // Recovery has INTERIOR optima — every dial helps up to a point, then hurts:
  // - current density: saturating gain (current efficiency), plus an
  //   over-temperature penalty once the cells run hot
  // - acid: peaks near ~178 g/L; too little starves the reaction, too much
  //   wastes reagent and corrodes
  // - flow: residence time — faster flow ALWAYS trades recovery away,
  //   slower flow always buys it back (at the cost of throughput)
  const cdGain = 13 * (1 - Math.exp(-(s.currentDensity - 170) / 95));
  const acidPenalty = Math.abs(s.acidConc - 178) * 0.055;
  const heatPenalty = Math.max(0, temp - 57) * 0.55;
  // Residence-time penalty is convex: gentle at first, then steep — past
  // ~125 L/min the liquid simply doesn't sit in the cells long enough.
  // It bites HARDER when the feed is weak: with less copper per liter,
  // contact time is worth more, so the right response to a grade drop is
  // to slow down, not speed up.
  const flowPenalty =
    ((s.flowRate - 105) * 0.085 + Math.pow(Math.max(0, s.flowRate - 125), 2) * 0.013) *
    (1 + Math.max(0, 26 - feedGrade) * 0.07);
  let recovery =
    74 +
    cdGain -
    acidPenalty -
    heatPenalty -
    flowPenalty -
    Math.max(0, 24 - feedGrade) * 0.55;
  recovery = Math.max(48, Math.min(95, recovery));
  // Energy per kg Cu rises steeply with current density, falls with recovery.
  const energyPerKg = Math.max(
    1.05,
    1.5 +
      (s.currentDensity - 300) * 0.0075 +
      (92 - recovery) * 0.012 +
      Math.max(0, s.flowRate - 120) * 0.004 // pumping + current-efficiency loss at high flow
  );
  // Reagent (acid) consumption scales with flow and acid set-point.
  const reagentKgPerH = (s.flowRate * s.acidConc) / 1000;
  // Production: flow * grade * recovery.
  const productionKgPerH = (s.flowRate * 60 * feedGrade * (recovery / 100)) / 1000;
  return { temp, recovery, energyPerKg, reagentKgPerH, productionKgPerH };
}

// Optimizer objective, in rough $/h: copper produced is revenue; total
// energy and acid are costs. Because recovery falls as flow rises while
// throughput rises, and energy/reagent scale with the dials, the best move
// CHANGES with conditions — sometimes flow up, sometimes flow down,
// sometimes current or acid — instead of ratcheting one dial to its max.
function score(k) {
  const totalEnergyKwhPerH = k.energyPerKg * k.productionKgPerH;
  return k.productionKgPerH * 7.5 - totalEnergyKwhPerH * 1.1 - k.reagentKgPerH * 2.2;
}

// ---------------------------------------------------------------------------
// Plant state
// ---------------------------------------------------------------------------
const state = {
  t: 0,
  setpoints: { flowRate: 110, currentDensity: 315, acidConc: 172 },
  feedGrade: 27.5, // g/L Cu in feed — drifts, can be disturbed
  feedGradeTarget: 27.5,
  kpis: null,
  history: [], // {t, recovery, temp, currentDensity, feedGrade}
};
state.kpis = modelKPIs(state.setpoints, state.feedGrade);

const noise = (amp) => (Math.random() - 0.5) * 2 * amp;

function tick() {
  state.t += 1;
  // Feed grade wanders like a real upstream process: mostly small drift,
  // occasionally a step change when the ore body / blend shifts.
  if (Math.random() < 0.02) state.feedGradeTarget += noise(1.2);
  if (Math.random() < 0.004) state.feedGradeTarget += noise(4.5);
  state.feedGradeTarget = Math.max(16, Math.min(34, state.feedGradeTarget));
  state.feedGrade += (state.feedGradeTarget - state.feedGrade) * 0.08 + noise(0.15);

  const base = modelKPIs(state.setpoints, state.feedGrade);
  state.kpis = {
    temp: base.temp + noise(0.4),
    recovery: Math.max(0, base.recovery + noise(0.25)),
    energyPerKg: Math.max(0, base.energyPerKg + noise(0.02)),
    reagentKgPerH: Math.max(0, base.reagentKgPerH + noise(0.15)),
    productionKgPerH: Math.max(0, base.productionKgPerH + noise(0.4)),
  };
  state.history.push({
    t: state.t,
    recovery: +state.kpis.recovery.toFixed(2),
    temp: +state.kpis.temp.toFixed(2),
    currentDensity: state.setpoints.currentDensity,
    feedGrade: +state.feedGrade.toFixed(2),
  });
  if (state.history.length > 120) state.history.shift();
  broadcast("tick", snapshot());
}

function snapshot() {
  return {
    t: state.t,
    setpoints: state.setpoints,
    feedGrade: +state.feedGrade.toFixed(2),
    kpis: Object.fromEntries(Object.entries(state.kpis).map(([k, v]) => [k, +v.toFixed(2)])),
    history: state.history,
    envelope: ENVELOPE,
    learning: learningSummary(),
  };
}

// ---------------------------------------------------------------------------
// Audit log — append-only JSONL on disk + live stream to the UI.
// ---------------------------------------------------------------------------
function audit(event) {
  const entry = { at: new Date().toISOString(), t: state.t, ...event };
  fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + "\n");
  broadcast("audit", entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Learning layer — a contextual bandit over operator decisions.
// Every proposal carries a context: (variable, direction, feed-grade band).
// Approvals/rejections are preference labels; 30 s after an approval we
// measure the objective again and record the REALIZED gain vs. what was
// predicted — a reward signal. Future candidates in a context earn a bonus
// (or penalty) from that history, so the optimizer gradually proposes moves
// this operator accepts AND that actually paid off. Physics still vetoes:
// a candidate must improve the raw model score before any bonus applies.
// Stats persist to data/learning.json so learning survives restarts.
// ---------------------------------------------------------------------------
const learning = (() => {
  try {
    const parsed = JSON.parse(fs.readFileSync(LEARNING_FILE, "utf8"));
    if (!parsed.contexts) parsed.contexts = {};
    if (!Array.isArray(parsed.history)) parsed.history = [];
    return parsed;
  } catch {
    return { contexts: {}, history: [] };
  }
})();
// One training example per proposal, kept forever (capped) so the
// /training-data page can show EVERYTHING the optimizer has learned from:
// pending examples carry no label and change no weights; an approval is a
// positive label that raises the context's weight; a rejection lowers it;
// a measured payoff adds the reward signal.
function historyEntry(id) {
  return learning.history.find((h) => h.id === id);
}
function saveLearning() {
  fs.writeFileSync(LEARNING_FILE, JSON.stringify(learning, null, 2));
}
function gradeBand(g) {
  return g < 23 ? "low" : g > 29 ? "high" : "mid";
}
function contextKey(variable, delta, feedGrade) {
  return `${variable}:${delta > 0 ? "up" : "down"}:${gradeBand(feedGrade)}`;
}
function ctxStats(key) {
  if (!learning.contexts[key]) learning.contexts[key] = { approved: 0, rejected: 0, payoffSum: 0, payoffCount: 0 };
  return learning.contexts[key];
}
function learningBonus(key) {
  // Labels (operator's rule): approval = positive label, weight up.
  // Rejection = negative label, weight down — at HALF strength, because a
  // rejection is a noisier signal (usually "wrong move", sometimes "wrong
  // moment"). Neither approved nor rejected = unlabeled, no change at all.
  const c = learning.contexts[key];
  if (!c || (c.approved === 0 && c.rejected === 0)) return { bonus: 0, note: null };
  let bonus = Math.min(6, c.approved * 1.2) - Math.min(4, c.rejected * 0.6);
  let payoffNote = "";
  if (c.payoffCount > 0) {
    const avg = c.payoffSum / c.payoffCount;
    bonus += Math.max(-8, Math.min(8, avg * 0.25));
    payoffNote = `, realized ${avg >= 0 ? "+" : ""}$${avg.toFixed(0)}/h avg over ${c.payoffCount} measured`;
  }
  const note =
    c.approved + c.rejected >= 2
      ? `Learned: operators approved ${c.approved} and rejected ${c.rejected} similar moves${payoffNote}.`
      : null;
  return { bonus, note };
}
function learningSummary() {
  let approved = 0, rejected = 0, measured = 0;
  for (const c of Object.values(learning.contexts)) {
    approved += c.approved; rejected += c.rejected; measured += c.payoffCount;
  }
  return { decisions: approved + rejected, approved, rejected, measured };
}

// ---------------------------------------------------------------------------
// Optimizer — every 30 s, search small candidate moves, PROPOSE the best.
// ---------------------------------------------------------------------------
let proposalSeq = 0;
const proposals = new Map(); // id -> proposal

function runOptimizer(reason = "scheduled") {
  const current = modelKPIs(state.setpoints, state.feedGrade);
  const currentScore = score(current);
  const steps = { flowRate: [-12, -6, 6, 12], currentDensity: [-20, -10, 10, 20], acidConc: [-8, -4, 4, 8] };
  let best = null;

  for (const [key, deltas] of Object.entries(steps)) {
    for (const d of deltas) {
      const candidate = { ...state.setpoints, [key]: +(state.setpoints[key] + d).toFixed(1) };
      const check = checkEnvelope(candidate);
      if (!check.ok) continue; // optimizer never proposes outside the envelope
      const k = modelKPIs(candidate, state.feedGrade);
      const s = score(k);
      // Learning may promote a physically-good move, never resurrect a bad
      // one: the raw model score must still beat the status quo.
      const { bonus, note } = learningBonus(contextKey(key, d, state.feedGrade));
      const effective = s + bonus;
      if (s > currentScore && effective > currentScore + 2.0 && (!best || effective > best.score)) {
        best = { key, delta: d, candidate, kpis: k, score: effective, modelScore: s, learnedNote: note };
      }
    }
  }

  if (!best) {
    audit({ type: "optimizer", action: "no-proposal", reason, detail: "No candidate move improved the objective within the safety envelope." });
    return null;
  }

  // Don't stack duplicates: if this exact move is already sitting in the
  // queue undecided, it stays ONE standing recommendation. A real control
  // room doesn't re-issue the identical advice every cycle — the operator
  // hasn't answered yet, so the state (and the best move) hasn't changed.
  const duplicate = [...proposals.values()].find(
    (p) => p.status === "pending" && p.variable === best.key && p.to === best.candidate[best.key]
  );
  if (duplicate) {
    audit({ type: "optimizer", action: "no-proposal", reason, detail: `Best move (${best.key} → ${best.candidate[best.key]}) is already pending as proposal #${duplicate.id} — not duplicated.` });
    return null;
  }

  const { label, unit } = ENVELOPE[best.key];
  const dRec = best.kpis.recovery - current.recovery;
  const dEnergy = best.kpis.energyPerKg - current.energyPerKg;
  const dProd = best.kpis.productionKgPerH - current.productionKgPerH;
  const fmt = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
  const proposal = {
    id: ++proposalSeq,
    status: "pending",
    variable: best.key,
    from: state.setpoints[best.key],
    to: best.candidate[best.key],
    context: contextKey(best.key, best.delta, state.feedGrade),
    predictedGain: +(best.modelScore - currentScore).toFixed(1),
    rationale:
      `${label} ${state.setpoints[best.key]} → ${best.candidate[best.key]} ${unit}: ` +
      `feed grade is ${state.feedGrade.toFixed(1)} g/L and the model favours this move at current conditions.` +
      (best.learnedNote ? ` ${best.learnedNote}` : ""),
    predicted: `${fmt(dRec)}% recovery, ${fmt(dEnergy)} kWh/kg energy, ${fmt(dProd)} kg/h production`,
    createdAt: new Date().toISOString(),
  };
  proposals.set(proposal.id, proposal);
  learning.history.push({
    id: proposal.id,
    at: proposal.createdAt,
    context: proposal.context,
    variable: proposal.variable,
    from: proposal.from,
    to: proposal.to,
    predictedGain: proposal.predictedGain,
    status: "pending", // no label yet — contributes nothing until decided
    realizedGain: null,
  });
  if (learning.history.length > 300) learning.history.splice(0, learning.history.length - 300);
  saveLearning();
  // Keep at most 5 pending proposals — expire the oldest so the queue
  // always shows the most recent thinking, never an overwhelming stack.
  const pending = [...proposals.values()].filter((p) => p.status === "pending");
  while (pending.length > 5) {
    const oldest = pending.shift();
    oldest.status = "expired";
    const he = historyEntry(oldest.id);
    if (he) he.status = "expired"; // never decided — no weight change
    proposals.delete(oldest.id);
    audit({ type: "proposal", action: "expired", proposalId: oldest.id, variable: oldest.variable, from: oldest.from, to: oldest.to });
    broadcast("proposal-expired", { id: oldest.id });
  }
  audit({ type: "proposal", action: "proposed", proposalId: proposal.id, variable: proposal.variable, from: proposal.from, to: proposal.to, rationale: proposal.rationale, predicted: proposal.predicted });
  broadcast("proposal", proposal);
  return proposal;
}

// ---------------------------------------------------------------------------
// SSE plumbing
// ---------------------------------------------------------------------------
const clients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/state", (_req, res) => res.json({ ...snapshot(), proposals: [...proposals.values()] }));

// The full training dataset behind the learning layer — every proposal ever
// made, its label (approved / rejected / undecided), its reward once
// measured, and the learned weight per context. Approval raises a weight,
// rejection lowers it at half strength, indecision changes nothing.
app.get("/api/training-data", (_req, res) => {
  const contexts = Object.entries(learning.contexts).map(([key, c]) => {
    const [variable, direction, band] = key.split(":");
    const { bonus } = learningBonus(key);
    return {
      context: key, variable, direction, band,
      proposed: learning.history.filter((h) => h.context === key).length,
      approved: c.approved,
      rejected: c.rejected, // negative label — lowers the weight at half strength
      avgRealizedGain: c.payoffCount ? +(c.payoffSum / c.payoffCount).toFixed(1) : null,
      payoffsMeasured: c.payoffCount,
      weight: +bonus.toFixed(2),
    };
  }).sort((a, b) => b.weight - a.weight);
  res.json({ summary: learningSummary(), contexts, history: [...learning.history].reverse() });
});

app.get("/training-data", (_req, res) => res.sendFile(path.join(__dirname, "public", "training-data.html")));

app.get("/api/audit", (_req, res) => {
  if (!fs.existsSync(AUDIT_FILE)) return res.json([]);
  const lines = fs.readFileSync(AUDIT_FILE, "utf8").trim().split("\n").filter(Boolean);
  res.json(lines.slice(-100).map((l) => JSON.parse(l)));
});

app.get("/events", (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`event: tick\ndata: ${JSON.stringify(snapshot())}\n\n`);
  clients.add(res);
  req.on("close", () => clients.delete(res));
});

app.post("/api/proposals/:id/approve", (req, res) => {
  const p = proposals.get(Number(req.params.id));
  if (!p || p.status !== "pending") return res.status(404).json({ error: "No pending proposal with that id." });
  const candidate = { ...state.setpoints, [p.variable]: p.to };
  const check = checkEnvelope(candidate);
  if (!check.ok) {
    p.status = "rejected-by-envelope";
    audit({ type: "safety", action: "clamp-reject", proposalId: p.id, detail: check.violations.join("; ") });
    broadcast("proposal", p);
    return res.status(422).json({ error: check.violations.join("; "), proposal: p });
  }
  const baselineScore = score(modelKPIs(state.setpoints, state.feedGrade));
  state.setpoints[p.variable] = p.to;
  p.status = "approved";
  const st = ctxStats(p.context);
  st.approved += 1;
  const heA = historyEntry(p.id);
  if (heA) heA.status = "approved";
  saveLearning();
  audit({ type: "operator", action: "approve", proposalId: p.id, variable: p.variable, from: p.from, to: p.to });
  broadcast("proposal", p);
  broadcast("learning", learningSummary());
  // Reward measurement: 30 s later, compare the objective to the baseline
  // captured just before the move was applied. Feed drift confounds this —
  // it's a toy reward signal, and the audit entry says so.
  setTimeout(() => {
    const realized = +(score(modelKPIs(state.setpoints, state.feedGrade)) - baselineScore).toFixed(1);
    const c = ctxStats(p.context);
    c.payoffSum += realized;
    c.payoffCount += 1;
    const heP = historyEntry(p.id);
    if (heP) heP.realizedGain = realized;
    saveLearning();
    audit({ type: "learning", action: "payoff", proposalId: p.id, context: p.context, detail: `Realized gain ${realized >= 0 ? "+" : ""}$${realized}/h vs predicted +$${p.predictedGain}/h (30 s window, feed drift included).` });
    broadcast("learning", learningSummary());
  }, 30000);
  res.json({ ok: true, proposal: p, setpoints: state.setpoints });
});

app.post("/api/proposals/:id/reject", (req, res) => {
  const p = proposals.get(Number(req.params.id));
  if (!p || p.status !== "pending") return res.status(404).json({ error: "No pending proposal with that id." });
  p.status = "rejected";
  const st = ctxStats(p.context);
  st.rejected += 1; // negative label — lowers the context weight at half strength
  const heR = historyEntry(p.id);
  if (heR) heR.status = "rejected";
  saveLearning();
  audit({ type: "operator", action: "reject", proposalId: p.id, variable: p.variable, from: p.from, to: p.to });
  broadcast("proposal", p);
  broadcast("learning", learningSummary());
  res.json({ ok: true, proposal: p });
});

app.post("/api/setpoint", (req, res) => {
  const { variable, value } = req.body || {};
  if (!ENVELOPE[variable] || variable === "cellTemp" || typeof value !== "number") {
    return res.status(400).json({ error: "Body must be { variable: flowRate|currentDensity|acidConc, value: number }" });
  }
  const candidate = { ...state.setpoints, [variable]: value };
  const check = checkEnvelope(candidate);
  if (!check.ok) {
    audit({ type: "safety", action: "clamp-reject", source: "manual", variable, requested: value, detail: check.violations.join("; ") });
    return res.status(422).json({ error: check.violations.join("; ") });
  }
  const from = state.setpoints[variable];
  state.setpoints[variable] = value;
  audit({ type: "operator", action: "manual-setpoint", variable, from, to: value });
  res.json({ ok: true, setpoints: state.setpoints });
});

app.post("/api/disturbance", (_req, res) => {
  state.feedGradeTarget = Math.max(14, state.feedGradeTarget - 8);
  audit({ type: "plant", action: "disturbance", detail: `Feedstock disturbance: feed grade target dropped to ${state.feedGradeTarget.toFixed(1)} g/L.` });
  res.json({ ok: true, feedGradeTarget: +state.feedGradeTarget.toFixed(1) });
});

app.post("/api/optimizer/run", (_req, res) => {
  const p = runOptimizer("manual");
  res.json({ ok: true, proposal: p });
});

app.post("/api/reset", (_req, res) => {
  state.setpoints = { flowRate: 110, currentDensity: 315, acidConc: 172 };
  state.feedGradeTarget = 27.5;
  state.feedGrade = 27.5;
  state.history = [];
  for (const p of proposals.values()) if (p.status === "pending") {
    p.status = "superseded";
    const he = historyEntry(p.id);
    if (he) he.status = "superseded"; // never decided — no weight change
  }
  audit({ type: "operator", action: "reset", detail: "Plant reset to nominal set-points and feed grade." });
  broadcast("tick", snapshot());
  res.json({ ok: true });
});

setInterval(tick, 1000);
setTimeout(() => runOptimizer("startup"), 3000);
setInterval(() => runOptimizer("scheduled"), 30000);

app.listen(PORT, () => {
  audit({ type: "system", action: "start", detail: `Setpoint Lab started on port ${PORT}.` });
  console.log(`Setpoint Lab running at http://localhost:${PORT}`);
});
