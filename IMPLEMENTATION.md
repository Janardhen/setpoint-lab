# Setpoint Lab — How It Works, End to End

*An implementation report with the exact code, written 2026-12-16.
Repo: github.com/Janardhen/setpoint-lab · Live: https://setpoint-lab.onrender.com*


## Plain-English glossary (no shortcuts)

Every shortened term used in this report, spelled out:

- **SSE — Server-Sent Events.** A way for the server to *push* updates to
  the browser over one connection that stays open. The alternative is
  "polling": the browser asking "anything new?" every few seconds. Polling
  is you calling the restaurant every minute to ask if your table is
  ready; SSE is the restaurant keeping your number and calling *you* the
  moment it is. SSE flows one way only (server → browser), which fits a
  plant: the server pushes new sensor numbers every second, and when the
  browser needs to talk back (an approval), it sends an ordinary request.
- **KPI — Key Performance Indicator.** The few numbers that define whether
  things are going well. Here: recovery %, production kg/h, energy per kg,
  reagent kg/h.
- **Set-point.** A dial setting the plant is told to hold — e.g. "flow rate
  = 122 L/min". The optimizer proposes set-point changes.
- **Feed grade.** How much copper is dissolved in the incoming liquid
  (grams per liter). Set by the upstream process; the control room cannot
  change it, only react to it.
- **Envelope (safety envelope).** The set of hard limits a set-point must
  satisfy, including derived ones (the temperature a setting would cause).
- **API — Application Programming Interface.** The fixed set of web
  addresses the browser uses to talk to the server (`/api/state`,
  `/api/proposals/:id/approve`, …). A contract: ask this way, get that back.
- **JSON — JavaScript Object Notation.** The text format those answers are
  written in: `{ "recovery": 83.3 }`. Humans can read it; programs parse it.
- **Training example.** One recorded proposal plus everything known about
  it: the situation (context), the suggested move, the human's decision
  (label), and the measured outcome (reward).
- **Context.** The situation a proposal was made in, written as
  `dial:direction:feed-band` — e.g. `flowRate:up:mid`.
- **Label.** The human's verdict on an example: approved (positive) or
  rejected (negative). No verdict = unlabeled.
- **Reward.** A measured outcome used for learning — here, the realized
  dollar-per-hour gain 30 seconds after an approval, compared with what
  was predicted.
- **Weight.** A learned number attached to a context that nudges future
  rankings: approvals push it up, rejections push it down at half
  strength, measured rewards adjust it further.
- **Contextual bandit.** The learning algorithm used here. Named after a
  gambler facing many slot machines ("bandits") who must learn which pays
  best *while* playing: it balances using what it has learned (exploit)
  against the current best knowledge. "Contextual" = the best choice
  depends on the situation, so it learns per situation, not globally. It
  is the standard step between fixed rules and full reinforcement
  learning.
- **RL — Reinforcement Learning.** Learning by trial, error, and reward
  over long sequences of decisions — the technique Mariana's public
  PlantOS material describes. Our bandit is its simpler ancestor: it
  learns from single decisions and their immediate rewards.
- **RLHF — Reinforcement Learning from Human Feedback.** Training a system
  using human approvals/rejections as the reward signal — the same label
  idea this demo uses, at much larger scale.
- **Deploy.** Publishing the program so it runs on a public server
  (here: pushing code to GitHub, which Render picks up automatically).

## 0. The whole system on one page

Setpoint Lab is a single Node.js program (`server.js`, ~500 lines) plus two
static web pages. There is no database and no build step. One dependency:
Express.

```
┌─────────────────────────────────────────────────────────────┐
│ server.js (one process)                                     │
│                                                             │
│  tick() every 1 s ──► simulated plant (modelKPIs)           │
│        │                                                    │
│        ├──► SSE stream (/events) ──► control room page      │
│        │                                                    │
│  runOptimizer() every 30 s ──► proposals (max 5 pending)    │
│        │                       ▲                            │
│        │                  safety envelope (checkEnvelope)   │
│        │                                                    │
│  operator clicks Approve/Reject ──► learning layer          │
│        │                       (contexts, weights, rewards) │
│        ▼                                                    │
│  data/audit.jsonl  ·  data/learning.json                    │
└─────────────────────────────────────────────────────────────┘
        ▲ HTTP                    │ git push
        │                         ▼
   browser pages            GitHub ──► Render (auto-deploy)
   /            control room
   /training-data   the ML dataset, inspectable
```

**Files**

| File | What it is |
|---|---|
| `server.js` | Everything server-side: plant simulation, optimizer, safety envelope, learning layer, HTTP API, SSE stream |
| `public/index.html` | The control room (KPIs, charts, proposals, audit log) |
| `public/training-data.html` | The training-data page: weights by context + every training example |
| `data/audit.jsonl` | Append-only audit log (one JSON object per line) |
| `data/learning.json` | The training dataset + learned weights (see §6) |

Setup is deliberately minimal — the port comes from the environment
(Render sets it; locally it defaults to 4300):

```js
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
```

## 1. The simulated plant — `modelKPIs()`

There is no real plant. A small deterministic model converts the three
set-points (flow rate, current density, acid concentration) plus the feed
grade into the four KPIs. This one function is used for *everything*: the
live display, the optimizer's predictions, and the safety checks — so the
optimizer can never predict something the "plant" wouldn't do.

The model was tuned (after a first version that behaved unrealistically) so
every dial has an **interior optimum** — it helps up to a point, then hurts:

```js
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
```

The objective function prices everything in rough dollars per hour — copper
produced is revenue, total energy and acid are costs:

```js
function score(k) {
  const totalEnergyKwhPerH = k.energyPerKg * k.productionKgPerH;
  return k.productionKgPerH * 7.5 - totalEnergyKwhPerH * 1.1 - k.reagentKgPerH * 2.2;
}
```

Because recovery *falls* as flow rises while throughput rises, and energy
and reagent costs scale with the dials, the best move changes with
conditions — the optimizer sometimes raises flow, sometimes lowers current,
sometimes does nothing. That is the property that makes the demo believable.

## 2. The tick — how live data reaches your screen

Once per second the plant advances: the feed grade wanders (mostly small
drift, occasionally a step change, like a real upstream process), the KPIs
are recomputed with a little sensor noise, and the new snapshot is pushed
to every connected browser over Server-Sent Events:

```js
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
```

## 3. The safety envelope — the guardrails

Every set-point change — from the optimizer, from an approval, or typed in
manually — passes through the same check. It validates the raw limits *and*
a derived quantity: the cell temperature the new current density would
produce. That derived check is why a manual entry of 395 A/m² is rejected
even though 395 is inside the raw 200–400 range: it would push the
predicted temperature to 65.4 °C, over the 65 °C limit.

```js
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
```

## 4. The optimizer — propose, never apply

Every 30 seconds (and once 3 s after startup) the optimizer tries small
moves on each dial, in both directions, scores each candidate with the same
model the plant runs on, discards anything the envelope forbids, and
proposes the single best move — as a *proposal object* a human must decide
on. Three refinements came from live testing:

- **No duplicates:** if the best move is already sitting undecided in the
  queue, it stays one standing recommendation instead of stacking copies.
- **Queue cap:** at most 5 pending proposals; the oldest expires (and the
  expiry is audited).
- **Silence at the optimum:** if no candidate beats the current score by
  more than $2/h, it proposes nothing and logs why.

```js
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
```

## 5. The learning layer — the "ML code"

There is no neural network here, and the report should be honest about
that: the learning algorithm is a **contextual bandit** — the standard
first rung between a fixed rule-based recommender and full reinforcement
learning. It learns from exactly the data a human-in-the-loop system
produces, which is the point: the approvals are the on-ramp to the RL
controller Mariana describes publicly.

### 5.1 What a "context" is

Every proposal is tagged with the situation it was made in:

```js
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
```

Contexts look like `flowRate:up:mid` — "flow rate, raised, while the feed
grade was mid-strength". There are 3 variables × 2 directions × 3 feed
bands = 18 possible contexts, each with its own learned weight.

### 5.2 The label rule

- **Approve → positive label.** Weight up by **+1.2** per approval (capped
  at +6).
- **Reject → negative label.** Weight down by **−0.6** — half strength,
  because a rejection is a noisier signal: usually "wrong move", sometimes
  only "wrong moment".
- **Neither → unlabeled.** No change at all. We don't know if it was right
  or wrong, so it teaches nothing.
- **Reward → measured reality.** 30 s after an approval, the objective is
  re-measured and compared to the prediction. The average realized gain
  adjusts the weight too (clipped to ±8, scaled ×0.25). Rewards can pull a
  weight *down* if approved moves keep losing money — that's the plant
  talking, not an ambiguous human signal.

The weight itself is a dollar-per-hour bonus added to a candidate's model
score during ranking:

```
weight(context) = min(6, 1.2 × approvals) − min(4, 0.6 × rejections)
                + clip(0.25 × avg realized gain, −8, +8)
```

And the guardrail that keeps it honest — **learning promotes, physics
vetoes**: in `runOptimizer()` a candidate must beat the status quo on the
*raw model score* before its learned bonus is even added, so a popular but
physically bad move can never be promoted into a proposal.

### 5.3 Where the learning happens — the approve endpoint

This is the exact code that runs when you click **Approve & apply**: it
applies the move, records the label, and schedules the reward measurement:

```js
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
```

The reject endpoint does the mirror image: marks the proposal rejected,
increments the context's `rejected` count, saves, and broadcasts the new
learning summary. Neither endpoint ever lets an out-of-envelope move
through — an approval whose set-point fails the envelope at apply time is
refused and audited as a safety event.

## 6. Where the training data is stored

Two files, both under `data/`:

**`data/learning.json`** — the dataset and the learned weights. Written on
every decision and every reward measurement (`saveLearning()`), loaded at
startup, so learning survives restarts. Shape:

```json
{
  "contexts": {
    "flowRate:up:mid":        { "approved": 2, "rejected": 0, "payoffSum": 219.4, "payoffCount": 2 },
    "currentDensity:down:mid":{ "approved": 1, "rejected": 1, "payoffSum": 24.0,  "payoffCount": 1 }
  },
  "history": [
    { "id": 1, "at": "2026-12-16T21:38:02.114Z", "context": "flowRate:up:mid",
      "variable": "flowRate", "from": 110, "to": 122, "predictedGain": 72.9,
      "status": "approved", "realizedGain": 148.5 }
  ]
}
```

`contexts` holds the aggregate statistics per context (the weights are
*derived* from these numbers by `learningBonus()` — nothing else is
stored). `history` holds one **training example** per proposal ever made:
its context, the move, the predicted gain, its label (`pending` /
`approved` / `rejected` / `expired` / `superseded`), and its reward once
measured. Capped at the 300 most recent examples.

**`data/audit.jsonl`** — the append-only audit log: every proposal,
decision, safety rejection, disturbance, reset, and payoff measurement,
one JSON object per line, timestamped. It is both the compliance trail and
a second copy of the training signal.

**Persistence caveat, stated plainly:** on a normal machine (your Mac) both
files persist across restarts. On Render's free tier the disk is ephemeral
— the files reset when the instance recycles or redeploys. The mechanism is
identical; only the retention differs. A production version would move both
to a real database, which is a storage swap, not a redesign.

The store itself is loaded once at boot:

```js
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
```

## 7. The training-data page — `/training-data`

The dataset is not hidden in a file: it has its own page. The server
exposes it as JSON and serves the page at a clean route:

```js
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
```

`public/training-data.html` polls `/api/training-data` every 3 seconds and
renders three things: a plain-English explainer of the learning rule, the
**weights table** (per context: proposed / approved / rejected counts,
average realized gain, payoffs measured, current weight), and **all
training examples** with their labels, rewards, and weight effects
("weight ↑", "weight ↓ (half)", "none (unlabeled)").

## 8. The control room page

`public/index.html` bootstraps from `GET /api/state`, then lives on the SSE
stream: `tick` events repaint the KPIs and charts, `proposal` events add or
update cards, `proposal-expired` removes cards, `learning` events update
the "Optimizer learning: N approvals and M rejections recorded…" line.
Because proposals live in server memory, the page is **self-healing**: if
an Approve/Reject ever returns "no pending proposal" (the server restarted
underneath it — a redeploy, a free-tier sleep), it discards its queue and
re-syncs from `/api/state`; it also re-syncs automatically whenever the
SSE connection reopens.

## 9. Timers and deployment

```js
  res.json({ ok: true });
});

setInterval(tick, 1000);
setTimeout(() => runOptimizer("startup"), 3000);
setInterval(() => runOptimizer("scheduled"), 30000);

app.listen(PORT, () => {
  audit({ type: "system", action: "start", detail: `Setpoint Lab started on port ${PORT}.` });
  console.log(`Setpoint Lab running at http://localhost:${PORT}`);
});
```

Deployment is: `git push` to `github.com/Janardhen/setpoint-lab` → Render
(free tier, Node runtime, build `npm install`, start `npm start`) rebuilds
and replaces the instance automatically. The Render GitHub app is scoped to
this one repository. Free-tier instances sleep after ~15 idle minutes and
take ~30–50 s to wake.

## 10. Honest limits — what this is and is not

- The process model is a **toy**: plausible curves, invented constants. A
  real PlantOS model is learned from sensor history, with lag, dead time,
  and equipment constraints.
- The reward signal is **confounded**: the 30-second window includes feed
  drift and any other moves approved in between. The audit entry for every
  payoff says so. A production system would attribute outcomes more
  carefully.
- The bandit's contexts are **coarse** (18 buckets) and its weights are
  simple counts, not a fitted model. That is deliberate: with dozens of
  examples, not millions, simple counts are what the data can support.
- What *is* real: the architecture — sensing → model → proposal → safety
  envelope → human label → measured reward → re-ranked proposals → audit.
  Swap the toy model for a learned world model and the file layout of the
  training data for a database, and the loop is the one described in
  Mariana's own PlantOS material. The dataset this loop accumulates is
  precisely what a future RL controller would train on — which is the
  argument for building the human-in-the-loop version first.
