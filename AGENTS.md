# AGENTS.md

Guidance for Codex and other AI coding agents working in this repository.

This file is a living project manual. Update it when the workflow, architecture, commit standards, or safety expectations change.

## Project Snapshot

AI Trader Backend is a Node.js/TypeScript service that sits between n8n market signals and Alpaca broker execution.

The backend owns:

- signal ingestion
- subscription-driven order resolution
- centralized risk checks
- async broker order submission
- broker activity ingestion
- tracked position lifecycle management
- exit evaluation
- account snapshots
- system event audit trails
- web UI APIs and authentication

The web UI lives in `apps/web/` and is a React/Vite app that talks to the backend HTTP API.

The Prisma schema in `prisma/schema.prisma` is the source of truth for the database model.

## Collaboration Workflow

The normal feature workflow uses three layers:

1. The main ChatGPT conversation is used for higher-level planning.
   The user discusses what they want to build, why it matters, and how it may affect the project as a whole.

2. ChatGPT produces a detailed task handoff for Codex.
   The handoff should include the goal, relevant context, constraints, expected validation, and any known risks.

3. Codex works in VS Code on the implementation.
   Codex should inspect the repo, make focused code changes, run checks, create commits, and provide concise progress updates.

When a feature is complete, the user may ask Codex for a summary to hand back to ChatGPT. That summary should focus on what changed, why it changed, files touched, tests run, deployment notes, and any remaining risks or follow-up work.

## Branch Workflow

New features should be developed on a new Git branch created from `main`.

Typical flow:

```bash
git checkout main
git pull origin main
git checkout -b feature-or-fix-name
```

All work for a feature should stay on that branch until it is complete and ready to merge back into `main`.

Usually there should only be one open feature branch besides `main`, because this is a solo project. Emergency fixes may be created separately when production needs a quick repair.

Do not create a new branch unless the user asks for one or the current task clearly starts a new feature. If the user says to continue an existing branch, stay on that branch.

Never run destructive Git commands such as `git reset --hard` or `git checkout -- <file>` unless the user explicitly asks for that exact action.

## Commit Standards

Use conventional commit-style subjects where practical:

```text
feat(scope): describe change
fix(scope): describe change
refactor(scope): describe change
docs: describe change
chore(scope): describe change
```

Every commit should include a detailed body, not only a subject.

Commit body rules:

- Capitalize the first word of each sentence unless it is a code symbol, field name, function name, or other case-sensitive identifier.
- Use line breaks between logical thoughts.
- Explain what changed, why it changed, and any tests or validation.
- Mention schema, migration, deployment, or operational implications when relevant.
- Keep the body factual and specific to the commit.

Preferred format:

```bash
git commit -m "fix(scope): concise subject" -m "First paragraph explains the main behavior change.

Second paragraph explains implementation details and important tradeoffs.

Third paragraph explains tests, validation, migrations, or operational notes."
```

Before committing, inspect the staged diff:

```bash
git status --short
git diff --cached --stat
```

Do not include unrelated changes in a commit. If unrelated local changes exist, leave them alone unless the user asks otherwise.

## Core Commands

Backend commands from the repo root:

```bash
npm run dev
npm run check
npm run test
npm run test:watch
npm run build
npm run start
npm run dev:tunnel
```

On Windows PowerShell, use `npm.cmd` if script execution blocks the `npm.ps1` shim:

```bash
npm.cmd run check
npm.cmd test
npm.cmd run build
```

Web UI commands from `apps/web/`:

```bash
npm run dev
npm run build
npm run lint
```

Database commands:

```bash
docker compose up -d postgres
npx prisma migrate dev
npx prisma generate
npx tsx src/db/seed.ts
```

Run `npx prisma generate` after Prisma schema changes.

## Validation Expectations

For backend changes, run at least:

```bash
npm run check
npm run test
npm run build
```

`npm run check` validates both `src/` and all maintained TypeScript files under
`scripts/`. Use `npm run check:scripts` when iterating on developer scripts alone;
it performs static validation only and does not execute script entry points.

For web UI changes, run the relevant UI checks:

```bash
cd apps/web
npm run build
npm run lint
```

Run targeted tests first when iterating, then the broader suite before committing.

If a command cannot be run, report that clearly with the reason.

## Architecture Rules

Prefer existing project boundaries:

- `src/routes/` defines Express routers.
- `src/controllers/` parses requests and shapes responses.
- `src/services/` owns business logic.
- `src/integrations/` wraps external APIs such as Alpaca.
- `src/workers/` owns background polling loops.
- `src/validators/` owns Zod request schemas.

Controllers should stay thin. Put lifecycle, risk, reconciliation, reporting, and broker behavior in services.

Do not bypass the service layer from UI or route code.

Use Prisma and typed data structures instead of ad hoc string parsing when a structured model exists.

## Trading Safety Rules

This project controls broker-facing trading behavior. Treat lifecycle and safety changes carefully.

Preserve these principles:

- n8n sends signals, but the backend decides whether an entry is allowed.
- The risk gate is the centralized entry safety boundary.
- Alpaca orders must use stable idempotency keys.
- Background workers must avoid duplicate broker submissions.
- Position lifecycle transitions should be guarded against overlapping worker ticks.
- Broker-confirmed data belongs in `BrokerActivity`.
- Significant transitions and uncertainty should be visible through `SystemEvent`.
- Ambiguous broker/order/position attribution should remain unresolved rather than guessed.

Be especially careful when editing:

- `src/services/risk-gate.service.ts`
- `src/services/place-order.service.ts`
- `src/workers/order.worker.ts`
- `src/services/position-tracking.service.ts`
- `src/services/broker-activity.service.ts`
- `src/services/close-position.service.ts`
- `src/services/exit-evaluator.service.ts`
- `src/services/trailing-stop-exit.service.ts`
- `src/services/reconciliation.service.ts`
- `prisma/schema.prisma`

## Trade Lifecycle Notes

Phase 4A M2.1A.1 adds the inert, prospective PAPER
`TrackedPositionOwnership` and append-only transition schema in migration 118.
Only pending or conflict evidence can be written by the migration owner.
The restricted runtime is read-only. Verification and terminal disposition
remain database-denied until their separate evidence contract is accepted.
Future writers must enter the reviewed catalog/exposure/marked-graph
transaction before taking dependent position and exit-state locks, including
pre-locking foreign-key targets. Do not activate an ownership-based exit gate
or write authority until all affected writers and readers are integrated.
See `docs/architecture/tradingview-pending-ownership-m211a1.md`.

The Tiingo Phase 0/1 foundation adds additive market evidence and universe schema plus
a disconnected REST client. Massive retains all runtime market-data authority until an
explicit out-of-hours session cutover in a later phase. `Security.enabled` is trading
eligibility, never an observation-universe filter; create observation-only Securities
with `enabled=false` explicitly. See `docs/architecture/tiingo-market-data-migration.md`.
Phase 2 makes Trend, Volatility, Participation and Intraday Stress's daily ATR baseline
read persisted splits. A monitored worker extends strict Massive split coverage after
the current logical New York date within each `SESSION_BOUNDARIES_V2` Massive-authority
segment, including current-session and closed boundary dates; it does not derive coverage
from DAY_1 bars. The manual bootstrap remains for operator/backfill use. Uncovered dates fail
closed. See `docs/production/market-split-bootstrap.md`.
Phase 8 adds an independent, default-unset Tiingo `DAY_1` session cutover for the
SPY/QQQ/DIA/IWM/RSP market-sensor panel. An optional, strictly later Massive resume
session permits only an operator-approved future-boundary rollback; provider failures
still fail closed without fallback. The four daily consumers read canonical provider
segments and persisted splits; Tiingo `splitFactor` verifies coverage rather than
normalizing twice. See `docs/production/tiingo-market-daily-phase8.md`.
Phase 3's six owned observation universes use a sparse, header-driven CSV importer.
Only explicit nonblank cells on supplied rows mutate state; membership removal requires
an explicit `0`. The owner-only Securities console previews
imports, exports current database state, and freezes Breadth revisions only by explicit
action. Imports are immediate on the current New York date unless a future membership
date is explicitly scheduled; metadata and new Security creation still apply now.
Same-day membership corrections converge before an immutable Breadth revision.
New observation-only Securities are created with `enabled=false`; existing
trading gates are untouched. Frozen observation revisions require `assetType=STOCK`.
No real constituents or Tiingo OHLCV are imported by this
tooling. See `docs/production/owned-security-universes.md`.

PARTICIPATION_V1 has an immutable publisher with zero trading authority.
`publishParticipationAssessments` bootstraps exactly the latest due full session,
pins failed targets, and catches up at most 20 chronological targets under its own
transaction advisory lock. It requires persisted reviewed calendar evidence, exact
20-session five-symbol windows, and deadline-bounded strict splits. Predecessors
are lineage only; raw/effective states are equal. See
`docs/production/participation-v1.md`.
Owner-run/read HTTP routes exist under `/api/market-data/participation-assessments`, plus
a monitored 15-minute worker (`participation_assessment_publication`, informational) with an
abortable, drainable scheduler (`docs/production/participation-v1.md`). It has no trading authority.
`research:participation` compares prior 20/40
full-session median volume across SPY/QQQ/DIA/IWM/RSP using a local Massive evidence
cache and the reviewed research calendar, with no DB access. Early closes are
excluded; missing expected full sessions must not be skipped. All five RVOL values
are required for each panel. Research is frozen at prior-20-session median volume,
panel median, QUIET <0.75 / NORMAL <1.25 / ACTIVE <1.50 / INTENSE >=1.50,
with no hysteresis or agreement gate. The 40-session baseline is a research control.
`analyze:participation` reads an existing report only; coverage gaps are distinct
from provider request failures. Research has no publication or trading authority.
The shared production daily acquisition panel is SPY/QQQ/DIA/IWM/RSP; TrendSymbol
remains SPY/RSP. Strict split evidence rejects duplicate IDs/dates before deduplication.
Production calculation requires exactly 20 named full-session baseline dates.
See `docs/production/participation-v1.md`.
See `docs/development/research/participation/research.md`.
The manually launched Alpaca IEX Phase A harness under `src/dev/alpaca-iex/` is
research-only. It uses dedicated `ALPACA_MARKET_DATA_*` config, native Node 24
WebSocket, append-only ignored journals and offline replay. Never import application
env, Prisma, account/broker services or publishers into it, or wire it into startup.
SPY/RSP IEX capture does not accept IEX or change Intraday Stress authority. See
`docs/development/archive/provider-experiments/intraday-stress-alpaca-iex-phase-a.md` for operator-only capture.

Phase B adds explicit manual historical ALPACA/IEX and MASSIVE reference fetches,
immutable disk snapshots, a shared Massive daily ATR baseline and offline source
comparison. Historical references may label sparse minutes but never replace live
captured prices. Preserve strict 15/15 diagnostics and original capture journals.
No provider calls run automatically or in tests. See
`docs/development/archive/provider-experiments/intraday-stress-alpaca-iex-phase-b.md`; no IEX authority is granted.

The manual three-provider experiment under `src/dev/intraday-providers/` launches
independent Alpaca/IEX, Tiingo consolidated reference-price and Twelve Data REST
captures. Preserve derived-price provenance, null Tiingo stream volume, append-only
versions, shared frozen ATR/calendar evidence, strict 15/15 and failure isolation.
Only explicit Node env-file research commands load `.env.iex`; no startup wiring.
See `docs/development/archive/provider-experiments/intraday-stress-provider-comparison.md`. Automated tests must never call providers.
The provider experiment predates the later explicit Tiingo Intraday Stress cutover.
It grants no authority by itself and does not authorize Alpaca, Twelve Data, or provider fallback.

INTRADAY_STRESS_V1 publishes immutable production assessments from canonical daily
and 15-minute SPY/RSP evidence selected by explicit provider session boundaries, with
zero trading authority and no fallback. Its monitored
market-minute-data and assessment workers remain account-independent. See
`docs/production/intraday-stress-v1.md`.
`research:intraday-stress` caches unadjusted Massive bars locally and reads the
database under a read-only transaction; it must never publish assessments or enter
trading pipelines. Research reuses pure daily
Wilder ATR and split normalization, freezes the prior-session baseline, enforces
regular-session continuity, and excludes the closing bar from actionable targets.
The final research clarification recommends freezing Candidate B with current-close
acute collapse and fixed absolute HIGH safeguards (1% closing downside / 2.5% session
drawdown). The original low-excursion evidence and comparison remain preserved. See
`docs/development/research/intraday-stress/calibration.md`. Research tooling has no production authority.

Market data, Trend calibration, and authoritative TREND_V1 publication are account-independent.
MarketBar is immutable, unadjusted evidence selected through explicit Massive/Tiingo
session-authority boundaries; never use Alpaca or implicit provider fallback, and never
rewrite stored OHLCV. Calendar exceptions are mutable operator configuration.
TIGHT/MIDDLE/LOOSE are research-only profiles; Trend Lab must never insert into
MarketRegimeDimensionAssessment or affect evaluation/trading. Production TREND_V1
uses independently frozen thresholds selected from TIGHT. Its separate monitored
worker publishes one replay-initialized bootstrap, then strictly chronological
immutable attempts under a transaction advisory lock. Unresolved sessions block
later publication. Persisted predecessor evidence owns hysteresis continuation.
No trading consumer exists. See `docs/architecture/market-data-trend.md`.

`MARKET_REGIME_COMPOSITION_V1` is an immutable as-of vector of exactly the five
authoritative V1 assessments. It has no directional aggregate, policy interpretation,
or trading authority. Its fingerprint changes only when expected targets, selected
source identities, or source health changes; every consumer must still recheck
`validUntil`. Breadth V2 remains excluded. See
`docs/architecture/market-regime-composition.md`.

VOLATILITY_V1 adopts the frozen daily classifier and asymmetric hysteresis without
threshold tuning. Its account-independent publisher follows Trend's transaction
advisory lock, immutable attempts, one replay-initialized bootstrap and chronological
continuation; it has no trading consumer. Historical replay requires every expected
session using persisted calendar exceptions. `npm run calendar:bootstrap -- --apply`
explicitly inserts the verified 2021–2026 closures and early closes, skips equivalent rows, and refuses
all writes on conflicts. Workers never seed calendars. The research CLI remains
read-only. See `docs/production/volatility-v1.md`.

The original BREADTH calibration CLI remains research-only: `npm run research:breadth`
uses a resumable, gitignored disk cache and never publishes assessments. Production
BREADTH_V1 now publishes immutable Massive-backed assessments, while the separate
BREADTH_V2_TERTILE_V1 chain consumes immutable Tiingo measurement sets under a
disabled-by-default shadow worker. Neither version has trading authority. See
`docs/development/research/breadth/breadth-v1-calibration.md`, `docs/production/breadth-v1.md`,
and `docs/production/breadth-v2-assessment-phase6b.md`.

Strategy market policies are versioned, Strategy-owned, and strictly `SHADOW_ONLY` in
Phase 2C. Every revision explicitly describes all five authoritative V1 dimensions as
REQUIRED or IGNORED; required rules use version-specific effective-state vocabularies.
Only PREPARED revisions are editable. Activation validates and atomically retires the
prior ACTIVE revision. The Phase 2D evaluator records immutable, explainable
`STRATEGY_MARKET_ELIGIBILITY_V1` shadow evidence against exact compositions, including
disabled strategies. It recomputes required source health at evaluation time and does
not treat whole-vector DEGRADED status as an automatic block. No signal integration or
trading enforcement exists yet. See `docs/architecture/strategy-market-policies.md` and
`docs/architecture/strategy-market-eligibility.md`.

External signal ingestion and routing are a separate evidence-only subsystem:
`/api/external-signals/:webhookKey` authenticates and records terminal `SignalDelivery`
and immutable `Signal` rows. Revision-owned authority may permit immutable
`SignalRoutingRun` / `SignalRoute` and per-route `SignalEvaluation` / ordered gate
evidence, but all modes stop before trading. Evaluation must never write trading
models or invoke entry/exit pipelines. Pre-evaluation routes have a null evaluationVersion
and must not be retroactively evaluated. Subscription exit ownership is prospective:
PositionExitState freezes ownership and verified origin at position creation. External
ownership suppresses normal strategy exits, not operator/protective/recovery actions.
Only PREPARED revision authority is mutable. Enabled account assignments
are database-unique per Account + Strategy + Security; routing additionally requires
an enabled catalog Subscription and never applies execution gates. It must not invoke the existing `/api/signals` trading
pipeline or create trading side effects. Sources and strategy bindings are mutable
configuration; binding source/key/Strategy identity is fixed. Do not add normal
application update/delete paths for Signal or SignalDelivery. Keep URL credentials
out of logs and persisted evidence. See `docs/integrations/external-signals.md`.

Phase 4A.1 adds an explicit v2 ingress contract while preserving implicit v1 and all
historical identities. V2 requires exact 1-128 byte ASCII `externalEventId` and
`externalTradeCycleRef`; event IDs are unique per source, including across bindings.
A duplicate must match the original binding and canonical payload. Cross-binding or
changed-content reuse is a durable conflict checked before source-cycle creation.
One source cycle permits at most one ENTRY Signal, protected by a partial unique index.
Source and account cycle identities are frozen evidence. Account-cycle writers lock
the source-cycle parent before the account cycle so terminalization cannot hide an
unresolved account; later assignment catalog changes never redirect the frozen cycle.
All Phase 4A.1 rollout generations are database-enforced `SHADOW`, and none of these
models authorizes OrderIntent, position, exit, or broker mutation.

Phase 4A.2A preserves historical SHADOW correlation while adding an independently
activated, default-off PAPER ENTRY execution generation and exact append-preserving
assignment/source/binding/revision authorization. It still has no admission producer or
broker authority. A future TradingView OrderIntent must carry both an independent
account-cycle origin marker and an immutable execution obligation created atomically;
  the marker is insert-only, the legacy order worker excludes every marked intent and
  PostgreSQL denies marked `submitting` transitions. `ENTRY_INTENT_CREATED` is distinct
  from SHADOW reservation states; SHADOW enablement/outcomes are never execution gates.
  EXIT and LIVE execution remain
database-prohibited. See `docs/architecture/tradingview-paper-execution-authority.md`.

Phase 4A.2B admits only post-activation, post-authorization PAPER ENTRY cycles marked
`ENTRY_EXECUTION_PROSPECTIVE`. Correlation freezes the original Signal, route,
assignment, Subscription and Security; the durable admission coordinator never
rediscovers a target. The shared Market Intelligence boundary atomically creates the
EntryExposureClaim, marked `received` OrderIntent, both immutable obligations and the
account-cycle link. Accepted EXIT Signals preempt by direct source-cycle evidence.
Marked intents may become `pending` after centralized risk evaluation but remain
database-prohibited from entering `submitting`; Phase 4A.2C alone may add dispatch
authority. See `docs/architecture/tradingview-paper-execution-authority.md`.

Phase 4A.2C1 adds only the inert TradingView broker-dispatch database foundation. Its
separate SYSTEM_OWNER activation state starts disabled, uses the existing execution-rollout
serialization lock, and establishes a strict post-activation epoch. Immutable worker claims and
paired TradingView/Market Intelligence final-dispatch consumption evidence are schema-protected,
but no application worker creates them and marked intents remain unable to enter `submitting` or
create broker evidence. Never relax the complete marked-intent quarantine until the reviewed C2
combined claim transaction and deferred lifecycle work are implemented. See
`docs/architecture/tradingview-paper-execution-authority.md`.

Phase 4A.2C3C.1B.1 adds the broker-inert Transaction A database contract. Exactly one
`CONSUMED` send resolution and its relationally identified C3C
`ADAPTER_INVOCATION_STARTED` marker must commit together under current authority and the canonical
dispatch graph locks. An early relational marker prelude takes that graph before the existing C2
claim/fence triggers. The immutable permission anchors A at P's `V + 1`; the marker supplies the
existing exact `+2` advancement to `V + 3`, enforced only in A's transaction, while the resolution
does not advance the fence. Withdrawal, broker evidence, runtime writers, adapter capability and
transport remain disabled. A committed pair means possible delivery and permanently prohibits a
second POST. See `docs/architecture/tradingview-paper-execution-authority.md`.

Phase 4A.2C3C.1B.2A adds atomic broker-inert withdrawal for an exact unarmed pair,
with or without P. The READ COMMITTED transaction takes the canonical dispatch graph
locks and uses a database-clock deadline, explicit execution-authorization revocation,
or accepted EXIT evidence. The database-stamped same-transaction resolution anchors
the ordered not-sent event, intent block, claim release and release event at exactly
+5 fence advancement. Keep all withdrawal writers test-only until a later checkpoint.

Phase 4A.2C3C.1B.2B.1 classifies marked PAPER entries through a single account-scoped
read of the immutable dispatch graph. The linked Market Intelligence decision and
TradingView authorization define the effective deadline. A matching CONSUMED marker
means possible delivery. Definitive withdrawal requires the committed resolution,
its exact audit events, the blocked intent, and released exposure. Expiry, accepted
EXIT, and authorization revocation are observations. The classifier owns a read-only READ
COMMITTED transaction with one evidence SELECT. A pre-pair C2 refusal
with matching not-sent and release evidence is `TERMINAL_PRE_PAIR_NO_BROKER_EXPOSURE`.
A committed C2 refusal waiting for release remains `UNRESOLVED`.
`DEFINITIVELY_WITHDRAWN` requires the complete C3C withdrawal evidence.

Phase 4A.2C3C.1B.2B.2A recognizes producer-specific terminal sweep, stale admission,
and account deactivation releases as `TERMINAL_PRE_PAIR_RECOVERY_RELEASED`.
Keep the exact claim audit, producer evidence and lifecycle checks in the same
read-only snapshot. Phase 4A.2C3C.1B.2B.2B.1 exposes that snapshot through the
account-authorized OrderIntent Operations API. The read skips bearer-session
activity writes, returns observation-only evidence with `Cache-Control: no-store`,
and grants no execution or recovery authority. Preserve L1 and L2 as prerequisites
for any Operational Attention automation. See
`docs/architecture/tradingview-paper-execution-authority.md`.

Phase 4A.2C3C.1B.2B.2B.3B.1 adds an independent missing local BrokerOrder
observation to that same snapshot. Exact account, intent and exposure-claim
evidence determines attribution. Keep historical event IDs and timestamps
after terminal recovery, preserve ambiguous evidence, and keep this observation
independent of recovery classification and Operational Attention lifecycle.

Phase 2E associates ENTRY_LONG routes with independently evaluated, immutable
`SIGNAL_ROUTE_MARKET_ELIGIBILITY_V1` attempts. These append-only attempts link exact
Phase 2D decisions without changing SignalEvaluation gates or outcomes. Failures are
nonblocking and bounded; EXIT_LONG is explicitly not applicable. UI and API consumers
must keep route applicability, shadow policy outcome, and trading authority distinct.

Phase 3A adds PAPER-only assignment market-policy enrollment as configuration
evidence. PREPARED/ACTIVE/DISABLED generations bind an exact
TradingAccountSubscription and active Strategy-owned policy revision, but
ACTIVE is explicitly `CONFIGURATION_ONLY` and never enforcement authority.
Future enforcement requires a separate explicit authorization boundary and
must not infer authority from existing ACTIVE rows. Preview GETs only read
persisted shadow projections. See
`docs/architecture/assignment-market-policy-enrollment.md`.

Phase 3B.1 adds default-off, PostgreSQL-triggered exact OrderIntent market-policy
coverage. All evidence is immutable `COMPARE_ONLY` with `tradingEffect=NONE`.
Missing expected post-epoch capture is `CAPTURE_UNKNOWN` and must never be rebuilt
from current enrollment. Superseded ACTIVE generations preserve their original
revision identity as `SUPERSEDED_COMPARE_ONLY`. No evaluation, broker hook, OA
producer, or trading authority exists. See
`docs/architecture/order-intent-market-policy-coverage.md`.
Phase 3B.3A adds separate immutable broker POST-opportunity and compare-only evidence,
with disabled capture/comparison epochs and no broker-path integration. Applicability
comes only from frozen intent coverage; LIVE, unenrolled, unknown and legacy contexts
remain non-applicable. See `docs/architecture/broker-time-market-policy-evidence.md`.
Phase 3B.3B anchors best-effort observation only after the shared entry idempotency
lookup confirms absence and before a new Alpaca BUY POST. Lifecycle events mirror
dispatch, response, delivery certainty and recovery without changing any decision;
comparison remains asynchronous, default-off and non-authoritative.
Broker-boundary evidence uses a dedicated, default-two-connection PrismaPg pool with
a finite driver acquisition timeout. One monotonic 250 ms budget covers each grouped
pre-POST, post-response, or recovery observation sequence; never race and abandon an
evidence write to reach the broker boundary.

Phase 3B.4 has a disposable, read-only browser-acceptance harness documented in
`scripts/ui-acceptance/README.md`. PostgreSQL and the acceptance API stay exclusively
on an `internal: true` Docker network; a fixed-upstream proxy alone publishes
`127.0.0.1:3304`, and the Vite acceptance mode uses `127.0.0.1:5174`. Preserve the
exact environment and database identity guards, pre-route write denial, inert broker
transport, and explicit Compose project teardown. The harness must never import
`src/app/server.ts`, start workers, or gain trading authority.

Phase 3C.0 enforces durable account/security entry exclusivity with an
append-preserving `EntryExposureClaim`. The claim is acquired atomically with the
entry OrderIntent, remains active through broker uncertainty and the entire
TrackedPosition lifecycle, and is released only on authoritative no-exposure
evidence. Pre-claim lifecycle evidence fails closed and is handled by the
operator readiness workflow. See `docs/architecture/entry-exposure-exclusivity.md`.

Phase 3C.1 adds explicit SYSTEM_OWNER grant and revoke of PAPER market-policy
enforcement authority for one exact ACTIVE enrollment generation. Authority lives in
a separate, append-preserving `AssignmentMarketPolicyEnforcementAuthorization` row
with trigger-written immutable events, never in the permanently null generation
fields. PostgreSQL invalidates a grant when its generation is disabled, its revision
is superseded, its holder changes, or its assignment identity changes. See
`docs/architecture/market-policy-enforcement-authorization.md`.

Phase 3C.2 adds authoritative, fail-closed pre-intent enforcement for explicitly
authorized PAPER assignments behind a default-disabled, PAPER-only, versioned runtime
rollout (`MarketPolicyEnforcementRuntimeRollout`). Never infer activation from grants
or enrollments, and never enable it outside isolated test fixtures. Grants are
`PAPER_MARKET_POLICY_ENFORCEMENT_V2` and bind the exact Subscription and canonical
Security. Row-level triggers invalidate on direct, BEFORE-trigger-derived and
FK-cascaded identity changes. V1 grants were invalidated for reapproval, never
reinterpreted. PostgreSQL computes fingerprints and timestamps. Lapse semantics:
never-authorized keeps existing behavior; automatic INVALIDATED fails closed until
reauthorization or an audited owner `resolve-lapse`; owner REVOKED is explicitly
non-enforced. Every BUY entry intent is created only through
`admitEntryOrderIntent` (via `submitOrder`). It locks rollout, account, assignment,
Subscription, Security and the latest authorization in that order before the
entry-exposure advisory lock. It evaluates the exact bound revision synchronously on
the current committed composition (no provider calls, no shadow-decision reuse).
Rejections commit immutable `MarketPolicyEnforcementAdmissionAttempt` evidence before
raising stable `MARKET_POLICY_*` codes. ALLOWED freezes an immutable
`OrderIntentMarketPolicyEnforcementObligation` atomically with the claim and intent.
A deferred PostgreSQL backstop rejects enforced BUY intents without one. Risk gates
still apply; SELL, protective and lifecycle orders are never gated; there is no LIVE
authority. See `docs/architecture/market-policy-pre-intent-enforcement.md`.

Phase 3C.3 consumes frozen obligations at broker time, regardless of the rollout. The
only guard is `prepareEntryBrokerDispatch`, called by `submitOrderToBroker` after the
stable-ID lookup confirmed absence (an existing exact order is recovered, never
re-gated or re-sent). It re-locks in the 3C.2 order and requires the exact frozen
authorization to be AUTHORIZED, latest and fingerprint-equal, with its generation and
revision ACTIVE, and freshly evaluates the frozen revision. Owner revoke or opt-out
never un-gates a frozen intent. Immutable `MarketPolicyBrokerDispatchDecision` rows
are authoritative; an ALLOWED decision is single-use, expires within 30 seconds, and
is consumed (`MarketPolicyBrokerDispatchConsumption`, at most one per intent) as the
linearization point just before the adapter. Refusals happen in the `NOT_DISPATCHED`
phase and are definite non-sends; never treat an unclassified exception that way.
Under the active rollout, un-obligated queued BUYs for assignments that require
enforcement are quarantined. Every un-obligated PAPER entry gets a final serialized
authorization immediately before the adapter: an immutable
`MarketPolicyBrokerUnenforcedDispatch` record (one per intent, PostgreSQL-verified) or
an `..._AT_FINAL_AUTHORIZATION` quarantine. Its commit is the linearization point; a
grant or activation committed after it cannot recall the POST.

A consumption or un-enforced dispatch record is evidence that a POST may have started,
never proof of receipt. It is never deleted, relaxed or reused, and it permanently
prohibits another POST for that intent. Such a claim is never released by
`releaseUnsubmittedEntryExposureClaim`. Failures after the record are recorded on the
claim (`DISPATCH_OUTCOME_RECORDED`, claim `UNRESOLVED`) and released only by
`entry-dispatch-recovery.service.ts`. Release requires a definite local non-send, or a
definitive and settled HTTP rejection, plus fresh exact broker verification and a locked
local revalidation. Delivery uncertainty is never released on absence, and there is no
force or time-based release. `EntryExposureClaimEvent` is append-only. Operator release
uses the fingerprinted `entry-exposure-remediation.service.ts`.

Phase 3C.4 adds a final deployment-owned boundary for every Alpaca PAPER mutation.
Development is observation-only for Bobby Paper; production owns that brokerage
account. A PAPER executor must allowlist the exact verified Alpaca account identifier
and active credential key fingerprint. Local account IDs, account state and global
entry controls never grant this authority. Mutations denied at the shared request
boundary are `NOT_SENT_BLOCKED` before `fetch`; LIVE semantics are unchanged. See
`docs/architecture/paper-broker-write-authority.md` and
`docs/production/paper-broker-write-authority.md`.

Observer lifecycle authority Phase 0 defines account operation authority and durable
position provenance as independent requirements. Broker reads never establish local
trade ownership, executor role alone never proves origin, and observer-created
positions cannot be promoted by a later role change. The Phase 0 writer inventory is
an explicit known-debt allowlist, not runtime enforcement. See
`docs/architecture/paper-position-lifecycle-observer-authority.md`.

Phase 1A adds only the nullable immutable `TrackedPosition` creation-role snapshot and
the append-only `PositionLifecycleProvenanceDecision` chain. It has no current pointer,
no legacy backfill and no runtime caller. `LEGACY_EXIT_CONTINUITY` is a reviewed
permission flag, never an origin. PostgreSQL owns decision timestamps, enforces linear
supersession and rejects decision update/delete; existing exits remain unchanged.

Ordering invariant: no claim-release decision may run before its delivery
classification is durable. On any entry failure the worker commits the terminal intent
state together with `NOT_SENT_EVIDENCE_RECORDED` (proven not sent) or
`DISPATCH_OUTCOME_RECORDED` (`OBSERVED`, claim `UNRESOLVED`) and only then decides. If
that transaction fails, nothing is released. Every HTTP response, including every 4xx
(408 and 409 especially), means the request reached Alpaca, so it is never a
never-submitted release, even with no dispatch record (the LIVE case).
`submitOrderToBroker` writes `ADAPTER_INVOCATION_STARTED` just before the adapter. A
marker-protocol claim without it never invoked the adapter; an unclosed marker is an
unknown outcome. Never infer non-dispatch from a missing dispatch record or from free
text. `classifyTerminalEntryClaim` is the single recovery-state definition shared by
the sweep, account enumeration and readiness. Sweep attempts are leased (60 s minimum,
three per tick, oldest first). Run
`npm run market-policy:broker-readiness` before activation. See
`docs/architecture/market-policy-broker-time-enforcement.md` and
`docs/production/market-policy-enforcement-rollout.md`.

The intended lifecycle is:

```text
n8n signal
-> backend validation
-> subscription resolution
-> risk gate
-> OrderIntent
-> async order worker
-> BrokerOrder
-> BrokerActivity fill import
-> TrackedPosition
-> ExitProfile evaluation
-> broker close or trailing stop
-> close fill attribution
-> position closure
-> trade cycle and performance reporting
```

`GET /api/trade-cycles` and `GET /api/trade-cycles/:id` are the canonical lifecycle review APIs.

`GET /api/trade-performance` should derive from canonical trade-cycle summaries instead of recomputing from raw tables independently.

Trade-cycle config snapshots should remain immutable once captured. If subscription context is recovered after position creation, capture the snapshot then, but do not overwrite an existing snapshot.

## Database And Migration Rules

Stop and tell the user before creating a migration if a schema change is not clearly necessary or if there may be a simpler event-based or JSON-snapshot-based approach.

When a schema change is required:

1. Update `prisma/schema.prisma`.
2. Create a Prisma migration.
3. Regenerate Prisma client if needed.
4. Commit the generated `docs/database/ai-trader.dbml` update from Prisma generation alongside the schema and migration files.
5. Update services, tests, and docs in the same branch.
6. Call out migration/deployment implications in the final summary and commit body.

Do not run `prisma format` in this repository. The Prisma schema intentionally uses hand-aligned whitespace for readability, so schema edits should preserve existing formatting and only change the lines required for the model change.

Do not backfill production data casually. Treat historical trading data as audit-sensitive.

## Web UI Guidance

The web UI is an operational console, not a marketing site.

Keep UI changes:

- dense but readable
- predictable for repeated use
- consistent with existing feature folders under `apps/web/src/features/`
- connected to backend APIs through feature-specific `api.ts`, `hooks.ts`, and `types.ts`

Only rebuild the web UI when UI code changes.

The owner-only External Signals console lives at `/system/external-signals` under
`apps/web/src/features/externalSignals/`. Keep section, applied filter, pagination,
and detail state URL-authoritative. Webhook credentials belong only in transient
source-detail component state: never place them in query/mutation data, storage, browser URL state, or
logs. Owner-only retrieval decrypts stable source capability URLs using existing credential encryption; regenerate only for deliberate invalidation. New ingress derives eventFingerprint and internal schemaVersion instead of accepting them from senders. Keep Signals and Deliveries read-only and account-independent.

When building apps/web, Vite may report a large-chunk warning. This is expected for this internal web application and does not need to be highlighted unless the build fails or the warning materially changes.

## Documentation Rules

The root `README.md` is the project front door.

Detailed documentation should live under `docs/`:

- `docs/architecture/` for system design
- `docs/integrations/` for external contracts
- `docs/production/` for deployment and runbooks
- `docs/development/` for testing and local development notes

Update docs in the same commit as behavior changes when the docs would otherwise become stale.

## Operational Posture

Default production posture should remain conservative:

```text
tradingEnabled=false
paperMode=true
killSwitchEnabled=false
ALLOW_LIVE_TRADING=false
ALLOW_TRADING_ENABLED_ON_START=false
```

Routine production update flow:

```text
create feature branch from main
-> work locally on the feature branch
-> validate locally
-> commit
-> merge the completed feature branch back into main
-> push main to GitHub
-> SSH into VPS
-> pull latest
-> run migrations if needed
-> rebuild/restart containers
-> verify health
-> verify web UI
-> verify n8n behavior
```

Typical local branch flow before production deployment:

```bash
git checkout main
git pull origin main
git checkout -b feature-or-fix-name

# work, validate, and commit on the feature branch

git checkout main
git merge feature-or-fix-name
git push origin main
```

If the feature branch contains multiple commits, keep those commits meaningful. Do not squash by default unless the user asks for a squash merge.

Use the production compose file in production:

```bash
docker compose -f docker-compose.prod.yml ...
```

Do not use plain `docker compose down && docker compose up -d` on the production host.

## Final Response Expectations

When finishing a task, summarize:

- what changed
- files touched
- tests and checks run
- migrations or deployment implications
- anything intentionally not changed
- suggested next steps if useful

For commit-related tasks, include the final commit hash.

For handoff back to ChatGPT, provide a higher-level summary with enough context for the main planning conversation to resume without rereading the whole implementation thread.

## Graphify repository navigation

When `graphify-out/graph.json` exists, use the local code graph for broad architecture, dependency, lifecycle, or cross-file codebase questions.

1. Before broad grep/search exploration, run ONE focused Graphify query: `graphify query "<question>" --budget 2000`
2. Form the query around concrete domain symbols, model names, service names, and relationships already present in the user's request. Prefer named concepts over a broad prose restatement of the entire question.
3. Treat the result only as a navigation aid. Use it to identify likely symbols and files.
4. Verify important claims by reading the relevant source files.
5. Do not read the Graphify skill, Graphify reference documentation, GRAPH_REPORT.md, or graph.json directly.
6. Do not run additional Graphify queries unless the first query fails to identify useful candidate files or symbols.
7. Do not rebuild or update the graph unless explicitly asked.

If the graph does not exist, use normal repository exploration. Do not install or configure Graphify unless explicitly asked.

Phase C3C.1B.2B.2B.3B.2 adds a read-only, account-authorized related OA endpoint for
marked TradingView PAPER BUY intents. Producer-specific fingerprints require
relational corroboration. Missing-local-order diagnostic events belong to the
independent recovery read. See docs/architecture/operational-attention.md.

Phase 4A Checkpoint 1-R2-B1 adds dormant broker-evidence acquisition and diagnostic
quantity integrity. Acquisition receipts attest only to observed REST traversal.
UNVERIFIED, HELD and CLOSED have no ownership, claim or exit authority. Database
guards exclude VERIFIED. Keep this path independent from the legacy activity
importer and all execution workers. See docs/architecture/broker-evidence-b1.md.

Checkpoint 1-R2-B1-R1 adds restrictive evidence relationships and database-derived
diagnostic publication in migration 114. Keep raw response digests separate from
normalized economic fact identity. Preserve account contradiction history across
acquisitions and acquire B1 generation locks after exposure and dependent evidence.


Checkpoint 1-R2-B1-R2 compares exhausted account-wide acquisitions against all
applicable durable B1 facts under the account generation lock. Source attempts may
be filtered, failed, capped or still open. Use provider creation time or an accepted
contained source window for scope. A late fact invalidates diagnostics without
backdating a disappearance. Quantity diagnostics remain dormant and broker-inert.
