# Talking Points — Setpoint Lab (for the Mariana Minerals screen)

**Framing, say it up front:** "I read about how PlantOS works — inline sensing
instead of weekly sampling, a model proposing set-points, operators staying in
the loop. I wanted to understand that loop properly, so I built a small
simulation of it over a couple of days. The process model is toy heuristics —
the architecture and the operator workflow are the real part."

## Feature → PlantOS loop → my real experience

| Setpoint Lab feature | Mariana's published PlantOS loop | What I can honestly connect it to at Thryv |
|---|---|---|
| 1 s simulated sensor ticks streamed over SSE | Inline sensing replacing weekly manual sampling — decisions on live data, not stale samples | My personal WebSocket livestreaming project — same push-not-poll pattern; I chose SSE here because the stream is one-directional and SSE is simpler and auto-reconnects |
| Optimizer proposes, never applies | The world-model/RL loop *proposes* plant set-points; it doesn't silently actuate | At Thryv I built automated AI jobs that fetch and analyze application logs and vulnerability reports and **suggest fixes** — same propose-don't-apply pattern, a human reviews before anything changes |
| Hard safety envelope, incl. a *derived* limit (predicted cell temperature) | Safety and operator trust are first-class — a proposal the plant can't safely take is worse than no proposal | Owning Content Assistant end-to-end through a real security incident (a years-old source leak in main.js, stopped an attack) taught me guardrails belong *in* the system, not in a wiki page |
| Approve / Reject queue; applied changes visibly move telemetry | Operator trust comes from seeing the effect of a decision quickly | Content Assistant + PBAP: I own requirements → design → build → deploy → support, so I think in feedback loops, not tickets |
| Append-only JSONL audit log of every proposal, clamp, and decision | In a regulated, safety-critical plant, "what did the system suggest, who approved it, what happened" must be reconstructable | Marketing Center work — RBAC, JWT, OAuth 2.0: I think about *who* is allowed to do *what*, and being able to prove it afterwards |
| Manual set-point entry through the same envelope + audit path | Operators can always drive manually — but never outside safe bounds | Same RBAC instinct: one policy path for every actor, human or model, no side doors |

## 90-second demo script

1. *(0:00, telemetry already running)* "This is a simulated SX–EW line. Feed
   grade, flow, current density, acid — recovery, energy per kilo, production
   updating every second. That's the inline-sensing idea: no weekly sample,
   the state is always current."
2. *(0:20, a proposal is pending — or click "Run optimizer now")* "Every thirty
   seconds the optimizer looks at the current state and proposes a set-point
   change — with its reasoning and predicted effect in plain language. It
   cannot apply it. I have to approve it." *(Click Approve.)* "Watch recovery
   and energy move over the next few ticks — the operator sees the consequence
   of their decision fast, which is how you build trust in the system."
3. *(0:50, click "Feedstock disturbance")* "Now the ore changes — feed grade
   drops. Recovery sags, and notice the optimizer's next proposal is
   different: it's reacting to the plant as it is now, not as it was."
4. *(1:10, manual entry: current density 395)* "If I try to push current
   density to 395 myself, the safety envelope rejects it — predicted cell
   temperature over 65 — and that rejection, like everything else, is in the
   audit log on the right. Model, operator, safety layer — one audit trail."

## Three likely questions — and honest answers

**Q: "Your process model is obviously simplified. What's different in a real plant?"**
A: "Almost everything about the model, very little about the loop. A real
PlantOS model is a learned world model over real sensor history, with lag,
dead time, and equipment constraints my heuristics don't have. What I kept
faithful is the decision architecture around the model: proposals with
rationales, a hard envelope that also checks derived quantities, a human
approval step, and a complete audit trail. In my experience the model gets
the attention, but the trust layer is what decides whether operators use it."

**Q: "Why propose-and-approve instead of closed-loop control?"**
A: "Trust and accountability. I built the same pattern at Thryv — automated
jobs that analyze logs and vulnerability reports and *suggest* fixes rather
than applying them. When a system is new, a wrong silent action costs more
trust than a missed optimization. Propose-and-approve also generates the
training signal — every approval and rejection is labelled data about what
operators actually accept — so you can earn your way toward more automation
with evidence. I'd want the same ramp here. In fact the demo already takes
the first step: a small contextual-bandit layer learns from my decisions and
from whether approved moves actually delivered their predicted gain, and it
re-ranks proposals accordingly — physics still vetoes, learning only
promotes. The audit log is the dataset an RL controller would eventually
train on; the approvals are how you earn the right to build it."

**Q: "How would this scale to a real plant with hundreds of sensors?"**
A: "Three changes. First, decouple ingestion from the loop — a time-series
store and a streaming layer instead of in-memory state, which is what I'd
reach for first in production. Second, the envelope and audit become
services with real identity — role-based permissions on who can approve what,
which is the RBAC/JWT work I've done on Marketing Center. Third, the
optimizer becomes asynchronous and model-served rather than in-process. The
interfaces I built — proposal object, envelope check, audit event — were
shaped so each of those swaps is local. That's deliberate: it's how I
structured Content Assistant and PBAP so pieces could be replaced without
rewriting the whole."

## If asked "did you really build this?"

Yes — walk the code: `server.js` (model, optimizer, envelope, audit),
`public/index.html` (UI + SSE client). Be ready to explain: why SSE over
WebSocket (one-way stream, simpler, auto-reconnect), why the optimizer and
plant share one model function (predictions stay honest), and why the
envelope checks a *derived* temperature instead of only raw inputs.
