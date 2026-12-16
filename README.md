# Setpoint Lab

**Live demo: https://setpoint-lab.onrender.com** (free tier — may take ~30s to wake)

A small-scale, runnable simulation of a plant optimization loop for a copper
SX–EW (solvent extraction → electrowinning) line — built to explore, in code,
the pattern behind Mariana Minerals' PlantOS: **inline sensing replaces manual
sampling, a model proposes set-point changes, a safety envelope bounds what is
allowed, and a human operator makes the final call — with everything audited.**

> Honest note: this is an interview exploration project. It is a simulation
> with deliberately simple heuristics — not production mining software, and not
> built from any real plant data. The point is the *control-loop architecture*
> and the operator/safety workflow, which are the parts that transfer.

## Run it

```bash
npm install
npm start
# open http://localhost:4300
```

Node 18+. No build step, no database. State is in memory; the audit log is an
append-only file at `data/audit.jsonl`.

**Learning layer.** Operator decisions are training data: every proposal is
tagged with a context (variable, direction, feed-grade band) and kept as a
training example. An approval is a positive label and raises that context's
weight; a rejection is a negative label and lowers it at **half strength**
(a rejection is a noisier signal — usually "wrong move", sometimes only
"wrong moment"); a proposal that is neither approved nor rejected is
unlabeled and changes nothing. Thirty seconds
after each approval the objective is re-measured and the realized gain vs.
the predicted one is stored as the reward; rewards are measured reality, so
losing approvals can pull a weight back down. The learned bonus re-ranks
future proposals toward moves that were approved and actually paid off —
physics still vetoes, since a candidate must improve the raw model score
before any learned weight applies. Everything is inspectable at
**`/training-data`** (weights by context + every example with its label and
reward). Stats persist in `data/learning.json`. It is deliberately the first
rung of the ladder: supervised, human-in-the-loop learning now; the dataset
it accumulates is what a future RL controller would train on.

## What to try

1. Watch the telemetry tick (1 s) — feed grade, recovery, energy/kg.
2. Wait ~10 s (or click **Run optimizer now**) — the optimizer *proposes* a
   set-point change with a rationale and predicted KPI effect. Nothing applies
   itself: **Approve** or **Reject** it and watch the plant respond.
3. Click **Feedstock disturbance** — feed grade drops; watch recovery sag and
   the optimizer's proposals change character.
4. Try a manual set-point of current density **395 A/m²** — the safety
   envelope rejects it because the predicted cell temperature would exceed
   65 °C, and the rejection lands in the audit log.

## Architecture (10 lines)

1. `server.js` holds a deterministic process model: set-points + feed grade → KPIs.
2. A 1-second tick advances the plant: slow drift + noise on feed grade, KPIs recomputed.
3. The optimizer and the plant share the *same* model function, so predictions are honest.
4. Every ~10 s the optimizer grid-searches small moves and proposes the best one.
5. It never proposes outside the safety envelope; manual entries are checked too.
6. The envelope checks raw limits **and** derived limits (predicted cell temperature).
7. Proposals sit in a queue with status pending → approved / rejected / rejected-by-envelope.
8. Approving mutates the set-points; the next ticks show the plant actually moving.
9. Every event (proposal, clamp, decision, disturbance, reset) is appended to `data/audit.jsonl`.
10. The UI is one static page; telemetry streams over Server-Sent Events (`/events`).

## API

| Endpoint | What |
|---|---|
| `GET /api/state` | Current set-points, KPIs, history, proposals |
| `GET /events` | SSE stream: `tick`, `proposal`, `audit` events |
| `POST /api/proposals/:id/approve` · `/reject` | Operator decision |
| `POST /api/setpoint` `{variable, value}` | Manual set-point (envelope-checked) |
| `POST /api/disturbance` | Drop the feed grade sharply |
| `POST /api/optimizer/run` | Run the optimizer immediately |
| `POST /api/reset` | Back to nominal set-points |
| `GET /api/audit` | Last 100 audit entries |

## The safety envelope

| Variable | Min | Max |
|---|---|---|
| Flow rate | 60 | 160 L/min |
| Current density | 200 | 400 A/m² |
| Acid concentration | 140 | 210 g/L |
| Cell temperature (derived) | 30 | 65 °C |
