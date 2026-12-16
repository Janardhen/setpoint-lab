// PlantOS-Lite — a small-scale simulation of a plant optimization loop.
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
  // Recovery: helped by current density and acid up to an optimum, hurt by
  // excessive flow (less residence time) and low feed grade.
  let recovery =
    78 +
    (s.currentDensity - 280) * 0.045 +
    (s.acidConc - 165) * 0.06 -
    Math.max(0, s.flowRate - 110) * 0.05 -
    Math.max(0, 24 - feedGrade) * 0.55;
  recovery = Math.max(55, Math.min(96, recovery));
  // Energy per kg Cu rises steeply with current density, falls with recovery.
  const energyPerKg = Math.max(
    1.1,
    1.55 + (s.currentDensity - 300) * 0.006 + (92 - recovery) * 0.012
  );
  // Reagent (acid) consumption scales with flow and acid set-point.
  const reagentKgPerH = (s.flowRate * s.acidConc) / 1000;
  // Production: flow * grade * recovery.
  const productionKgPerH = (s.flowRate * 60 * feedGrade * (recovery / 100)) / 1000;
  return { temp, recovery, energyPerKg, reagentKgPerH, productionKgPerH };
}

// Optimizer objective: reward recovery and production, penalize energy.
function score(k) {
  return k.recovery * 1.0 + k.productionKgPerH * 0.25 - k.energyPerKg * 2.2;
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
  // Slow drift on the feed grade target + pull toward it + noise.
  if (Math.random() < 0.02) state.feedGradeTarget += noise(1.2);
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
// Optimizer — every ~10s, search small candidate moves, PROPOSE the best.
// ---------------------------------------------------------------------------
let proposalSeq = 0;
const proposals = new Map(); // id -> proposal

function runOptimizer(reason = "scheduled") {
  const current = modelKPIs(state.setpoints, state.feedGrade);
  const currentScore = score(current);
  const steps = { flowRate: [-8, 8], currentDensity: [-12, 12], acidConc: [-5, 5] };
  let best = null;

  for (const [key, deltas] of Object.entries(steps)) {
    for (const d of deltas) {
      const candidate = { ...state.setpoints, [key]: +(state.setpoints[key] + d).toFixed(1) };
      const check = checkEnvelope(candidate);
      if (!check.ok) continue; // optimizer never proposes outside the envelope
      const k = modelKPIs(candidate, state.feedGrade);
      const s = score(k);
      if (s > currentScore + 0.15 && (!best || s > best.score)) {
        best = { key, delta: d, candidate, kpis: k, score: s };
      }
    }
  }

  if (!best) {
    audit({ type: "optimizer", action: "no-proposal", reason, detail: "No candidate move improved the objective within the safety envelope." });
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
    rationale:
      `${label} ${state.setpoints[best.key]} → ${best.candidate[best.key]} ${unit}: ` +
      `feed grade is ${state.feedGrade.toFixed(1)} g/L and the model favours this move at current conditions.`,
    predicted: `${fmt(dRec)}% recovery, ${fmt(dEnergy)} kWh/kg energy, ${fmt(dProd)} kg/h production`,
    createdAt: new Date().toISOString(),
  };
  proposals.set(proposal.id, proposal);
  // Keep at most 5 pending proposals — expire the oldest so the queue
  // always shows the most recent thinking, never an overwhelming stack.
  const pending = [...proposals.values()].filter((p) => p.status === "pending");
  while (pending.length > 5) {
    const oldest = pending.shift();
    oldest.status = "expired";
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
  state.setpoints[p.variable] = p.to;
  p.status = "approved";
  audit({ type: "operator", action: "approve", proposalId: p.id, variable: p.variable, from: p.from, to: p.to });
  broadcast("proposal", p);
  res.json({ ok: true, proposal: p, setpoints: state.setpoints });
});

app.post("/api/proposals/:id/reject", (req, res) => {
  const p = proposals.get(Number(req.params.id));
  if (!p || p.status !== "pending") return res.status(404).json({ error: "No pending proposal with that id." });
  p.status = "rejected";
  audit({ type: "operator", action: "reject", proposalId: p.id, variable: p.variable, from: p.from, to: p.to });
  broadcast("proposal", p);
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
  for (const p of proposals.values()) if (p.status === "pending") p.status = "superseded";
  audit({ type: "operator", action: "reset", detail: "Plant reset to nominal set-points and feed grade." });
  broadcast("tick", snapshot());
  res.json({ ok: true });
});

setInterval(tick, 1000);
setTimeout(() => runOptimizer("startup"), 3000);
setInterval(() => runOptimizer("scheduled"), 30000);

app.listen(PORT, () => {
  audit({ type: "system", action: "start", detail: `PlantOS-Lite started on port ${PORT}.` });
  console.log(`PlantOS-Lite running at http://localhost:${PORT}`);
});
