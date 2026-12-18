# TradingView PAPER execution contract — Phase 4A M1-R1

Review candidate on `feat/tradingview-trade-signal-routing`, based on `30f44b1f38ce76d14c84a26e1ae407311516ea0a` and development migration 117. This revision specifies the future executable boundary. M2 owns ENTRY implementation and M3 owns EXIT implementation. Production activation requires a separate review. The accepted B2-B evidence foundation and its production denials remain binding.

## Checkpoint 1 acceptance matrix

Hermes accepted Checkpoint 1 subject to A2, a documentation-only correction to restore the original requirement identities. The matrix below retains the original C1 coverage and the three added regression scenarios. The independent focused qualification reported 258/258 passes on both PostgreSQL 16.15 and 17.11 with zero unexpected deadlocks.

| Original ID | Acceptance invariant | Repository qualification |
| --- | --- | --- |
| C1.1 | All first-position writes serialize on account and Security exposure identity. Two observers reuse the committed winner. In either admission/observation order, one exposure claim survives and only exact origin can attach it. | Lifecycle suite: PAPER/LIVE observer race with an exposure-lock barrier and table lock NOWAIT, observation-first admission conflict, and new admission-first race using observed PostgreSQL lock waiters before allowing either writer to commit. |
| C1.2 | Late GTC BUY fills and early partial BUY fills attach to the exact opening episode, including when fill evidence arrives after initial observation. Repeated observations are idempotent. Repeating the same unresolved position emits no attachment conflict. A distinct bound position ID is contradictory and remains deduplicated. An unbound claim has no contradictory position ID. Existing intent conflict and unverified-origin checks still apply. | Lifecycle suite: PAPER/LIVE GTC and early partial-fill attachment cases, including the 48-hour-old GTC intent, later partial-fill attachment with the original exit snapshot preserved, and verified-close release. New repeated-observation regression checks one initial observation event, zero same-position conflicts and one conflict across repeated observations of another episode. |
| C1.3 | Exact committed opening attribution may freeze EXTERNAL_SIGNAL ownership. Unique observer fallback can assign a Subscription and its configuration while the snapshot remains BACKEND_MANAGED, allowing ordinary backend exit evaluation. Later metadata or exact legacy linkage cannot rewrite the frozen mode. Exact origin requires matching account, Security, broker, side, assignment and fill evidence. An intent created after the episode opened is ineligible even with a matching client ID and fill. | Position tracking unit contracts and new DB case with an EXTERNAL_SIGNAL fallback Subscription, no opening intent, and BACKEND_MANAGED snapshot without provenance. Lifecycle mismatch cases cover conflicting client ID, different account and different Security. New dated fixture confirms a newer intent, order, fill and claim remain unattached. |
| C1.4 | Local attachment respects position-before-intent and intent-before-claim ordering. The position writer must wait on a held intent row without taking or mutating the claim first. | Lifecycle test: `waits for the intent row before an attachment locks or mutates the claim`. It confirms the intent-row wait with `pg_blocking_pids`, takes the claim with `FOR UPDATE NOWAIT` while attachment is blocked, and then verifies successful attachment after the blockers release. |
| C1.5 | Account deactivation and legacy admission cleanup serialize against position creation. Keep catalog/account-before-exposure ordering and acquire exposure before intent/claim cleanup. Recheck attribution under the locks when another writer wins. | Lifecycle probes: deactivation wins the account row while position sync waits, catalog key-share with non-key updates uncommitted, PAPER/LIVE admission failure cleanup waiting for the exposure lock while the holder can still lock the intent, and rolled-back cleanup followed by stale admission recovery. These exercise the position-creation lock boundary and legacy cleanup in both environments. |
| C1.6 | New position, origin and claim linkage roll back together on an injected attachment-audit failure. A clean retry attaches once. | Lifecycle test: `rolls back creation and origin linkage on a failed attachment audit, then retries once`. The injected claim-event failure leaves no new position or intent/order/claim attachment, and retry commits exactly one attachment. |
| C1.7 | Inert position observation cannot attach marked claims or advance their fence. Marked C2, F, P, A and withdrawal retain their canonical serialization and evidence. Legacy partial, terminal and recovery paths retain exposure until exact terminal proof. | Consumption guard probes cover marked C2 versus creation, F/P after position commit, withdrawal queued behind sync, and observation after waiting for in-flight A. The lifecycle and fence/claim lock-order suites cover legacy ownership and marked lock-order controls. |
| C1.8 | Preserve the complete 117-migration inventory, catalog manifest and restricted-role denials. Qualify both PostgreSQL engine versions and distinguish deliberate deadlock negative controls from unexpected deadlocks. | Existing B2-B audit records clean replay, seeded upgrade, zero drift, exact manifest and restricted-role/grants checks on PG16.13 and PG17.11. Local C1 focused suite counters are 0/1/7 on each engine, with every increment accounted for by the deliberate controls. Hermes independently reported 258/258 on PG16.15 and PG17.11 and zero unexpected deadlocks. See qualification evidence below. |

For traceability to the pre-A2 reconstructed matrix, its C1.1, C1.2 and C1.3 remain in the corresponding original rows. Its C1.4 origin identity and newer-intent eligibility material belongs in original C1.3, with late partial-fill coverage in C1.2. Its C1.5 attachment rollback belongs in original C1.6. Its C1.6 lock-order material is restored across original C1.4 (intent/claim), C1.5 (deactivation and legacy cleanup) and C1.7 (marked graph). Its C1.7 and C1.8 evidence remains in the corresponding original rows, with the original C1.8 migration, engine, manifest and role evidence explicitly restored.

### Correction and commit plan

The production diff adds one early return to the already-UNRESOLVED attachment branch. The genuine position conflict audit, prior-event deduplication, lock acquisition, intent conflict path and lifecycle transitions retain their existing order. The repository tests belong with the correction. Capture the focused results and inspect the entire diff before the requested review. After approval, stage the correction, tests and documentation together for review, or split the contract into a separate docs commit if independently approved. Use conventional subjects with detailed bodies and record the disposable engine results. No commit was made for this delivery.

### Focused qualification on December 16, 2026

The three new scenarios ran before the service change against PostgreSQL 16. The
admission-first and newer-intent cases passed. Repeated unattributed observation
failed with the extra `POSITION_ATTACHMENT_CONFLICT` beside the expected
`OBSERVED_UNATTRIBUTED_BROKER_POSITION`. After the correction, the full focused
run passed 258 tests on each engine, including all 50 lifecycle tests.

| Disposable suite database | PG16.13 before → after | PG17.11 before → after | Expected controls |
| --- | ---: | ---: | --- |
| Entry exposure lifecycle | 0 → 0 | 0 → 0 | None |
| C3B.2-1 consumption guard | 0 → 1 | 0 → 1 | One `40P01` after disabling the lock prelude in the test database |
| C3B.2-1 fence/claim lock order | 0 → 7 | 0 → 7 | S1 at three isolation levels and one each for S1r, S2, S3 and S3d on the deliberately uncorrected functions |
| Unexpected deadlocks | 0 | 0 | All nonzero counts are accounted for by the controls |

The runner measured counters after migration and after suite connections closed,
before dropping each database. Both runs used a fresh, dedicated Docker cluster
bound to loopback. To reproduce with another disposable cluster, set
`DATABASE_URL` to its maintenance connection and set
`RUN_ENTRY_EXPOSURE_PRISMA_TESTS=1` and `RUN_DATABASE_INTEGRITY_TESTS=1`, then run
the same three suites:

```powershell
npx.cmd vitest run --disableConsoleIntercept --maxWorkers=3 `
  src/db/__tests__/entry-exposure-lifecycle.prisma.integration.test.ts `
  src/db/__tests__/external-signal-c3b2-1-consumption-guard.integration.test.ts `
  src/db/__tests__/external-signal-c3b2-1-fence-claim-lock-order.integration.test.ts
```

`npm.cmd run check`, `npm.cmd run build` and `git diff --check` passed.
The initial default test run hit a momentum scanner route setup timeout. The
full default rerun with `npm.cmd test -- --maxWorkers=4` passed 3,205 tests
with 1,323 opt-in tests skipped. This qualification covers the focused C1 suites
and leaves the accepted B2-B qualification at its existing baseline.

### C1.8 baseline and independent review evidence (A2)

The [B2-B qualification audit](prospective-paper-assurance-qualification-audit.md)
records the original PG16.13/PG17.11 migration and role evidence separately from
the focused C1 run. Clean replay applied the canonical 117 migrations on both
engines. The seeded 116-to-117 upgrade, Prisma validation and zero-drift
comparison passed. The reviewed [database security manifest](../../src/services/database-security-manifest.ts)
contains 203 routines and 228 triggers. Both engines reproduced the exact catalog
inventory in the restricted-role suite, including after reapplication of the
canonical search-path block. The restricted-role suite passed 96/96 on each
engine, confirming the applicable ACL and B2-B production denials. The focused
consumption guard suite also includes a restricted-role DML and temporary-shadow
probe for withdrawal evidence guards.

Migration 117 (`20261204160000_prospective_paper_assurance_foundation`) has
SHA-256 `568B0CF6A8667DDAC2928AA450F6F82DDF4461B6D772E3EA0F56C795482549AB`,
matching the recorded qualification and the current local file. The review package baseline Git tree inventory supplies the path and blob
identity for every migration. All 117 migration paths and contents (with
checkout line endings normalized) match that inventory. No migration,
manifest or grants change is part of this candidate.

Hermes subsequently reported independent focused qualification of 258/258 on
PG16.15 and PG17.11 with zero unexpected deadlocks. The per-suite 0/1/7
counter deltas above are the original local PG16.13/PG17.11 measurements.
The independent result is recorded as reported and does not substitute new
per-suite counter or role measurements. Checkpoint 1 is accepted subject to
this documentation-only correction. The executable contract is approved for
bounded M2 implementation subject to the existing Product Owner decisions and
M2 prerequisites. No new PostgreSQL run is required for A2.

## B1 — Pending ownership before marked position observation

A unique fallback Subscription can carry a usable legacy ExitProfile. The marked-claim attachment guard by itself leaves this door open: a broker position that appears before exact marked BUY evidence can receive BACKEND_MANAGED authority from symbol fallback. An automated exit can then race a marked ENTRY or preempt the eventual owner's intended policy.

Introduce a prospective one-per-position ownership record with account, Security, Alpaca account UUID and verified account number, PAPER environment, asset ID, first observation evidence, held claim and marked intent IDs. Absence of the record means normal legacy handling, subject to the marked-claim guard below. Persist immutable transitions and a current version. Store order and fill link IDs and the evidence range on resolution. Use cross-row database guards and a uniqueness rule for the marked opening episode. Keep observed broker position quantities visible from the first poll.

- **PENDING_MARKED_ORIGIN.** Position sync takes catalog and exposure locks and re-reads active position and held claim before selecting authority. If a marked claim could explain the position, insert the observation and pending ownership atomically. Withhold fallback Subscription, automated profile and normal strategy EXIT authority. A held marked claim with an existing incompatible legacy episode produces an ownership conflict overlay and attention. Preserve the existing snapshot and keep ordinary automated exits gated while the conflict is outstanding. Apply this prerequisite before marked ENTRY can send.
- **VERIFIED_MARKED_ORIGIN.** A dedicated marked evidence transaction links the exact account, Security/asset, held claim, intent, stable client ID, broker order, fills and position episode. It needs a verified flat starting boundary, coherent fill continuity and a quantity ledger that explains the episode, including intervening authorized protective reductions. Anchor eligibility to first observation and broker execution time, allowing late ingestion. Take canonical marked graph locks before dependent mutations. Recheck the observation generation and immutable broker evidence under those locks. If separate read/writer lock orders cannot coexist, hand off from polling via durable evidence and retry in a dedicated transaction. Atomically attach the claim, intent, order and fills, and create the first frozen `PositionExitState` from exact frozen authorization and origin. Consumers must consult the ownership record before any implicit BACKEND_MANAGED default. A pending row has no final snapshot.
- **OWNERSHIP_CONFLICT.** Preserve candidates and quantities for reconciliation. A pre-send claim or incompatible existing legacy episode can explain a conflict requiring review, while it supplies no proof of a marked fill. Authority remains gated until the exact episode is adjudicated. A later ordinary position requires proved separation from the disputed episode through terminal/flat evidence and a new observed episode. Historical snapshots remain immutable.
- **TERMINAL_WITH_EVIDENCE.** Verified risk-reducing actions can close a pending episode before attribution resolves. Retain the pending record and marked claim until the terminal proof rules are met. Resolve any outstanding possible delivery independently of the local position status.

Ordinary PAPER and LIVE positions keep current fallback and frozen snapshots. Existing native protective orders remain monitored and retain their broker-side coverage. Pending positions may use explicitly authorized, ownership-independent protective and manual emergency paths for the exact observed asset and provably reducible quantity. These paths use B3 and the existing PAPER/LIVE write gates. An existing protection order or unresolved SELL reserves capacity. The emergency response to incomplete evidence is urgent operator escalation and broker-side supervision. Activation is blocked until equivalent independent protection and its operational response are qualified for pending positions.

A pending or conflicting observation committed before A invalidates the flat-entry
precondition. That observation is never a reason to arm a send. If A wins first,
polling still applies the same pending ownership rules. Existing snapshot readers
and configuration enrichment must consume this gate, including the evaluator,
trailing stops and any manual view that displays exit authority.

Freeze the approved post-fill exit mode with the prospective marked ENTRY
obligation before A, binding the authorized Subscription revision and protective
configuration provenance. Recommend explicit EXTERNAL_SIGNAL ownership for an
executable TradingView ENTRY/EXIT rollout, with normal strategy exits suppressed.
In an ENTRY-only pilot that choice means verified protection and authorized
operator/emergency reductions are the available exits until M3. Treat a different
exit mode as a distinct, explicitly authorized pilot configuration. The linker
reads the frozen choice even if the Subscription configuration later changes.

## B2 — Prepare before Transaction A

Preserve the existing final dispatch pair, permission P and A protocol. A atomically consumes the permission and records the relational ADAPTER_INVOCATION_STARTED marker, with the existing P fence anchor and exact A advancement. A adds the final prepared-request commitment under the same locks. No network I/O occurs inside A.

ENTRY remains prospective and PAPER-only. Resolve one accepted v2 ENTRY and its
frozen account cycle through the existing admission coordinator. Require exact
assignment authorization, the Market Intelligence obligation, held exposure and the
centralized risk outcome before the marked dispatch worker can advance the existing
fenced graph. F commits the paired dispatch evidence against current authority. P
freezes the single permission. Preparation may finish before or after P, provided
its observations are still current and it references the exact graph when A starts.
An accepted exact-cycle EXIT that wins canonical serialization before A preempts
send. An EXIT after A is recorded against the same episode and reconciled before
any subsequent close decision. Keep the existing legacy worker exclusion and require
database-level backstops for every new marked writer and broker evidence transition.

For review, the immutable prepared commitment is uniquely keyed by the A
resolution and references P, the exact worker/claim, request digest, risk decision,
identity/deployment generations, availability evidence and expiry. The deferred
constraint requires one commitment for each future executable A resolution and
requires the resolution and relational marker to commit with it. Historical inert
A fixtures keep their existing contract. The new executable generation is separately
versioned and default-disabled. Recovery reads the request digest and stable client
ID without accessing credentials or gaining a transport capability.

1. Resolve and locally validate account-scoped stable client ID, allowlisted PAPER HTTPS origin and fixed POST path, API metadata, asset identity, side, order type, TIF, size, increment and eligibility. Freeze canonical UTF-8 JSON bytes and a versioned digest. Reject ambiguous qty/notional combinations, invalid decimals and identity drift before A. Resolve credentials in memory. Bind credential row/generation, verified account number and UUID, environment, fingerprint, endpoint and deployment authorization version. Verify the credential resolves to that exact PAPER account and check exact client-ID absence with it. An exact found order goes to recovery, and contradictory or failed lookup blocks preparation.
2. Run PAPER broker-write authority, including duplicate local identity, executor declaration and credential allowlist. Reserve process-local rate-limit eligibility using the registry's real critical-write behavior. Use an expiring admission token with one owner and close it on every exit. Capture outstanding backoff/eligibility and reserve the request bookkeeping before A. If the deployed limiter cannot safely reserve that eligibility, implement the reservation boundary before adopting this transport. Remote throttling remains possible.
3. In A verify the digest and binding against the locked claim, pair, permission, accepted ENTRY, deployment epoch, account/credential identity generation, risk dependencies and broker evidence versions. Use a database-clock deadline bounded by all source expirations. Serialize credential rotation, account reassignment, duplicate identity checks and activation changes through shared database identity fences. Deployment policy must either have a durable version checked by A or be immutable for the lifetime of a draining executor generation. A must refuse before consumption if any dependency changed. Pre-A refusal allows re-preparation only where the original protocol and current permission/fence still allow it. Exact revocation, EXIT preemption or pre-arm expiry use existing withdrawal semantics where eligible.
4. Require positive COMMIT acknowledgment on the same execution attempt. The same process consumes its non-serializable one-shot context synchronously and invokes a dedicated transport exactly once. No generic adapter call that revalidates metadata, serializes JSON, resolves credentials, checks write authority or performs rate-limit admission after A. No awaits between acknowledgment and consuming the capability. Use redirect error mode, disabled client/proxy automatic POST retries, a bounded transport timeout and TLS verification. Disable authentication or redirect replay at every layer. Retained evidence contains IDs and digests only. A committed A record or an ambiguous commit acknowledgment gives recovery read authority. It never mints a new transport capability.

| Remaining post-A outcome | Disposition |
| --- | --- |
| Missing, expired or mismatched in-memory capability, shutdown before invocation, local hard stop, synchronous request startup failure or crash between commit and transport | Evidence may distinguish a witnessed local abort from a crash. Preserve possible delivery and the permanent single-POST fence. No second A and no reuse. |
| Unknown COMMIT outcome | Do not invoke. Recover from the durable graph. If A committed, preserve possible delivery even if this process never sent. |
| DNS, TLS, socket, abort/timeout, connection reset, redirect response, proxy failure or a response lost after potential delivery | Retain ownership and recover by exact broker identity. Transport exceptions and status codes alone cannot prove no exposure. |
| Broker 4xx/429/5xx, duplicate-client-ID response, malformed/mismatched acknowledgment, parse failure or failed response persistence | Preserve status and evidence. An exact proven terminal rejection with zero fills still requires settlement/continuity checks before release. A duplicate or ambiguous response enters read-only recovery. |
| Exact accepted response | Record immutable scoped broker evidence plus identity-checked order linkage. Keep the claim through partial fills and the entire position episode. |

The linearization point is A. Normal authority changes committed after A cannot recall the send. Any deliberate post-A local abort is terminal for the capability and enters the same conservative recovery path.

## B3 — One durable SELL owner per account/asset

| Producer or lifecycle path today | Common close contract |
| --- | --- |
| `exit-evaluator.service.ts` strategy decisions call `closePosition` in AUTOMATED_STRATEGY mode | Require exact eligible position/owner. Protective stop-loss decisions currently flow through the same route and must retain a distinct, ownership-independent protective reason. |
| `submitTrailingStopExitOrder` in the evaluator creates broker-native protection through `submitVerifiedExit` | Reserve before native stop placement. Existing linked native orders and activation/fill/cancel/replacement chains remain live reservations until terminal proof. |
| `syncProtectiveOrdersForAccount` monitors existing protective orders and diagnoses missing ones | Observe and reconcile the reservation. Missing order is uncertainty. Escalate without automatically re-placing the order. |
| Owner DELETE `/api/positions/:trackedPositionId` and DELETE `/api/positions/trading-accounts/:tradingAccountId/:trackedPositionId` call MANUAL_EMERGENCY_CLOSE | Authorize account/actor and exact position. Use the same reservation with emergency priority and the existing risk-reducing write policy. |
| Operational Attention GET `/:id/remaining-exposure-close-preview` and POST `/:id/remaining-exposure-close` under `/api/operational-attention`. Execution calls `executeRemainingExposureClose` → `submitVerifiedCorrectiveExitWithinAccountLock`. | Preview remains read-only. Execution revalidates the exact remainder and prior close reservation. A committed new reservation owns any new corrective intent. |
| `recoverDeterministicallyAbsentStaleCloseIntents`, submitted-order worker, activity ingestion, position reconciliation and `reconcileRemainingExposureCloseAfterPositionClosure` | Recover the original order and reservation. A deterministic legacy pre-send failure may release only under a compatible proven-unsent rule. Stale recovery grants no new marked POST. |
| Future marked EXIT account-cycle coordinator | Bind the accepted EXIT to the frozen ENTRY episode and use the same reservation without symbol-based rerouting. |

The SELL adapter boundary is `submitVerifiedAlpacaExitOrder` via `verified-exit-submission.service.ts`. Generic entry submission, cancel-only endpoints, and protective status monitoring confer no independent SELL authority. The registered broker DELETE-position metadata has no active call site. Any broker/manual external orders returned by inventory are capacity consumers regardless of producer.

Persist one active close reservation per executable account/asset, linked to the exact position episode and source, with immutable actor/authorization, intent and stable client ID once allocated. Take the account workflow boundary followed by the canonical account/Security exposure boundary and recheck position, intent, protection and reservation under ordered row locks. Perform broker reads outside the transaction, then validate evidence versions and deadlines. Cross-process correctness rests on the database fence and uniqueness. Adopt exact already-working legacy SELLs and local in-flight `closing` intents into reservations before marked eligibility. A bare `closing` flag or ambiguous/incomplete linkage becomes an unknown hold. A real pre-send reservation may be superseded by an emergency only with atomic proof of no send, withdrawal/audit and revalidated quantity. The same durable reservation may continue broker-native coverage. Cancel/replacement must prove terminal cancellation and account for raced fills before transferring any reserved quantity. Do not cancel protection solely to make a TradingView EXIT eligible.

A marked SELL send marker permanently binds that attempt and its client ID. Rejection, missing order and uncertain delivery retain reservation ownership until exact proof. Partial fills reduce residual exposure and keep the original order's outstanding quantity reserved. A terminal partially filled order may settle its reservation with complete fills and inventory, after which a separately authorized corrective or emergency intent may claim the verified residual using a new reservation and ID. Duplicate EXIT receipt and stale recovery cannot create that new intent automatically. Local `closing` is a projection of active close ownership. Release the entry exposure claim only after whole-episode terminal proof.

An ordinary marked EXIT waits while the opening BUY or a replacement can still
fill. A protective or emergency reduction may proceed against currently proven
available long quantity, while monitoring residual BUY execution and preserving
the entry claim. No account-cycle closure is inferred from that reduction. The
marked SELL boundary uses a separate single-use resolution and prepared transport
with equivalent acknowledgment and recovery rules to B2. Its final transaction
checks position and reservation versions, EXIT freshness, session, quantities and
write authority, and never acquires BUY dispatch permission.

## B4 — Exact quantity provenance

| Quantity | Source and keys | Existing storage and proposed boundary |
| --- | --- | --- |
| Opening BUY fills | Account activities FILL with `side=buy`, `id`, `order_id`, `transaction_time`, decimal-string `qty`. Exact OrderIntent and replacement lineage identify the opening episode. | Account-scoped BrokerActivity unique key `(tradingAccountId, broker, mode, activityId)`. Include verified broker account and asset ID in episode evidence. |
| Completed SELL reductions | Same activity format with `side=sell`, independently attributed to the episode and corresponding order or audited external reduction. Include individual fills from partially filled orders. | Sum distinct exact fill IDs. Compare payload digests on repeated ID. Changed economics or conflicting linkage fail closed. |
| Order cumulative fills | Order GET `filled_qty` decimal string, scoped `(tradingAccountId, broker, brokerOrderId)`. Stable `client_order_id` is a recovery lookup key. Activity `cum_qty` and `leaves_qty` are string cross-checks for the matching order. | `BrokerOrder.rawBrokerJson` can preserve strings, but is a mutable latest observation. Store immutable decision evidence and verify replacement semantics. Never add a cumulative quantity to individual fill sums. |
| Working remainder | Verified order `qty - filled_qty` per executable leaf, including pending cancel/replace, with both string operands and proven status. Missing quantity, notional-only remainder, unexplained order class/leg or ambiguous overlapping replacements block. | Dedup by exact broker order ID and graph lineage. Sum competing live SELL remainders once. A parent displaying nested legs contributes only an independently executable remainder. |
| Current held and available | Position GET by asset ID. `asset_id`, long `side`, string `qty`, string `qty_available` when provided. | Position tracking normalizes quantities to numbers. Its persisted normalized snapshot cannot supply exact operands. Capture raw strings and a fresh immutable observation scoped to account/environment/asset/generation. Missing available is unknown. |

Fields reflect the repository's Alpaca request and response types. Extend the qualified order read to preserve verified asset identity and any legs needed by the supported order shapes. The activity endpoint supports order-level collection and cursoring by activity ID. The orders endpoint has bounded pages and distinct before/after ID cursors and may return nested legs. Today's complete open BUY helper and the bounded generic open-order list cannot certify both-side inventory for this contract. Require full coverage, stable cursors and coherent status/leg identities before calling an inventory complete. [Alpaca activities API](https://docs.alpaca.markets/us/reference/getaccountactivities-2) · [Alpaca orders API](https://docs.alpaca.markets/us/reference/getallorders-1) · [Alpaca position API](https://docs.alpaca.markets/us/reference/getopenposition-1)

Use retained raw activity strings where present. Add nullable `BrokerActivity.qtyExact NUMERIC` at ingestion if the ledger needs typed queryable arithmetic. Activity cumulative and leaves may remain raw strings unless queried as typed operands. No exact legacy value may be synthesized from Float columns. Current activity upserts can replace raw payloads. Pin any fill used in an executable decision to an immutable observation with its source payload digest. Add an immutable decision evidence child keyed by observation and broker object identity for typed `orderQty`, `filledQty`, `heldQty` and `availableQty` when those facts lack a durable exact source. Store the raw strings, provider/endpoint, observation time, identity and digest in the same evidence row or immutable parent. Reuse existing raw evidence where its identity and trust level qualify. B2-B fixture authority and production denials stay intact. Persist authoritative reservation and requested quantities as NUMERIC in new models. Avoid a fixed-scale column that silently rounds inputs. Parse strict bounded ASCII decimals from the original string, reject exponents/invalid formats, preserve exact value with decimal arithmetic, and reject values beyond the approved instrument scale or bounds before any cast. Compare decimals by exact value. Any historical repair requires independently verified raw broker provenance and an append-only correction record.

Compute attributed exposure as exact opening BUY fill sum minus exact SELL reductions, adjusted only by explicitly qualified corporate-action evidence. The result must agree with fresh held quantity and terminal/cumulative fill checks. For a new SELL, cap by verified episode remainder, broker available and held minus disjoint executable SELL reservations. Broker available is an independent upper bound and may already reflect reservations. Unknown competing BUY activity or an external writer invalidates ordinary marked execution evidence. A mismatch, negative balance or unsupported action enters reconciliation.

Execution requires separately qualified production provenance for these reads.
The accepted inert B2-B foundation cannot authorize settlement, trusted acquisition
or executable dispatch. Two matching reads are a consistency check, with the
approved visibility and continuity contract still required. Until that contract is
qualified, possible delivery lacking positive broker proof remains held, including
when a position lookup returns no record.

## Runtime transitions

```mermaid
stateDiagram-v2
    [*] --> PendingRisk: admitted and exposure held
    PendingRisk --> PreSend: current ALLOW and canonical final pair
    PreSend --> Armed: P and valid prepare context both exist
    PreSend --> Withdrawn: exact withdrawal or eligible refusal
    Armed --> Withdrawn: withdrawal wins locks before A
    Armed --> PossibleDelivery: A commits CONSUMED plus marker
    PossibleDelivery --> BrokerOrderKnown: exact broker order evidence
    PossibleDelivery --> Unresolved: response or commit uncertain
    Unresolved --> BrokerOrderKnown: exact broker recovery
    Unresolved --> Settled: approved terminal proof
    BrokerOrderKnown --> PendingOwnership: broker position seen before complete origin
    PossibleDelivery --> PendingOwnership: position sync sees held marked claim
    PendingOwnership --> OwnedEpisode: exact opening episode committed
    PendingOwnership --> Conflicted: missing continuity or contradiction
    Conflicted --> OwnedEpisode: exact evidence resolves attribution
    Conflicted --> Settled: independently proven terminal episode
    BrokerOrderKnown --> Settled: terminal zero-fill proof
    OwnedEpisode --> Settled: complete closure proof
```

The diagram projects entry and position ownership together. The claim and send fence remain independent of whether a position visible to sync has resolved ownership. A settled episode cannot re-enter the send state. During M2, TradingView EXIT can preempt eligible pre-send entries and remain evidence for later handling. All post-fill reductions use the qualified existing protective/emergency boundary until M3 adds marked SELL authority.

```mermaid
stateDiagram-v2
    [*] --> Reserved: exact episode and capacity
    Reserved --> Released: proven withdrawal before marker
    Reserved --> PossibleSellDelivery: single marked send commit
    Reserved --> Working: adopted exact existing SELL
    PossibleSellDelivery --> Working: exact accepted order
    PossibleSellDelivery --> SellUnresolved: no coherent acknowledgment
    Working --> Working: partial fill and hold remainder
    Working --> SellUnresolved: missing or conflicting lifecycle evidence
    SellUnresolved --> Working: exact broker recovery
    SellUnresolved --> SettledWithResidual: terminal order and exact residual
    Working --> SettledWithResidual: terminal partial or zero fill
    Working --> FlatProved: complete episode terminal proof
    SellUnresolved --> FlatProved: complete episode terminal proof
    SettledWithResidual --> Reserved: separately authorized residual attempt
```

## Runtime acceptance matrix for implementation review

| Gate | Required evidence |
| --- | --- |
| B1, before M2 send | Real database overlap tests with position-before-ack, ack-before-position and both lock orderings. Missing or conflicting identity persists pending/hold. No symbol-based authority. Verified attachment freezes exactly once. Legacy PAPER and LIVE snapshots remain compatible. Test emergency/protective coverage for a pending position and broker-native stop preservation. |
| B2, before M2 send | Fake broker test with invalid metadata, payload, credential rotation, duplicate account, endpoint mismatch, deployment role change and rate deferral before A. Risk/EXIT/revoke races resolve under canonical locks. Crash tests before A, after COMMIT but before invocation, after wire send, on lost acknowledgment and during evidence writes demonstrate at most one original POST and zero replay, including redirect and 429. |
| B3, before M2 send | Interlock existing protective/native/manual/recovery writers for marked and pending episodes with exact capacity and one durable owner. Test legacy `closing` adoption and ambiguous hold, active protective order, cancel/fill race and manual emergency priority. This prerequisite can ship independently of marked SELL. |
| B3, before M3 send | Every producer in the inventory competes with marked EXIT on two processes. Test partial fills, broker rejection, send timeout, stale recovery, reauthorization and replacement ordering. Prove no duplicated or oversold capacity. |
| B4, before M2 send | Account/asset provenance, exact positive fractional opening fill and cumulative checks, duplicate/conflicting activity IDs, page gaps, replacement chain inconsistencies, missing raw strings, and false flat snapshots. Test decimal equivalence of differently formatted strings and binary rounding edge cases. |
| B4, before M3 send | Verify exact per-order remainder, held and available bounds under concurrent reductions. Test unknown reservations, manual external reductions, unsupported asset types and corporate actions. |
| Before any activation | Run upgrade and rollback qualification, fault-injection and focused real PostgreSQL suites on 16/17. Demonstrate authority stays off by default, no LIVE path, and readiness fails closed for incomplete inventory, uncertain claims and unqualified protection. Qualify broker semantics independently with explicit approval. |

## Product Owner decision register

All values below are recommendations awaiting approval. An approval to implement does not activate runtime authority.

| Decision and deadline | Recommended policy | Alternative and impact |
| --- | --- | --- |
| PO-1 Risk, before M2 implementation | Maximum risk age 30 seconds from DB recording, capped by the shortest dependency deadline. Pin exact inputs including request, assignment/allocation, account/kill switch, limits, strategy/exit-policy versions, exposure and working-order evidence, market reference and calendar/session state. Reassess full centralized risk before preparation when expired or changed. A rechecks the deadline, identity, all versions and hard gates without network calls. Recalculate dynamic aggregate limits under their account serialization boundary or invalidate conservatively. | Shorter 10 seconds reduces drift with more deferrals. A longer 60 seconds requires separately approved dependency freshness and more evidence that relevant dynamic inputs remain bounded. |
| PO-2 Identity and inventory, before M2 implementation | Start with PAPER US equities, one verified broker account number and UUID per local account, immutable verified asset UUID, single approved writer and complete both-side inventory. Request and validate all pages and relevant legs/replacement chains, fence concurrent local writers and reconcile overlapping polls/stream evidence. Fail closed on missing completeness, identity drift or untracked external writer. | A dedicated empty PAPER account and narrower supported order classes reduce inventory ambiguity. A symbol-only allowlist cannot confer executable authority. |
| PO-3 Fill continuity and settlement, before M2 implementation | Require exact account/asset starting flat baseline and contiguous activity coverage through the episode, including manual activity and corporate-action checks. Terminal zero-fill proof needs authoritative exact order status or an independently qualified negative-delivery proof, no outstanding BUY/SELL/replace legs, coherent activity high-water mark, and independently rechecked flat evidence after a verified visibility bound. A closed episode additionally needs exact net-zero ledger. Freeze time bounds and source visibility assumptions before activation. | Disable automated release for every possible-delivery uncertainty and hold for audited broker evidence. This supports conservative M2 development without assuming broker absence proves non-delivery. |
| PO-4 EXIT age and session, split | Before M2 implementation, accept exact-cycle EXIT as an immediately recorded pre-send veto even outside the session, with no retroactive rerouting. Before M3 implementation, recommend executable EXIT receipt age at most 60 seconds, exact current episode, verified regular session only, DAY, and no automatic next-session carry. Revalidate immediately before the marked SELL marker. Legacy protective and operator policies retain their independent gates. | A durable close request can survive session closure only with renewed authentication/approval and fresh exact position proof. Extended-hours limit exits require separate product and provider qualification. |
| PO-5 Operator disposition, split | Before M2 implementation, agree on the hold and recovery contract: account-scoped attention, evidence capture, no second POST, no blind release and actor/time/reason recorded. Before activation, approve SYSTEM_OWNER procedures with exact broker evidence and a second review before terminal disposition. Operator acknowledgment or quarantine is distinct from claim release. Use append-only decisions tied to the original send and evidence generations. | Read-only attention and indefinite quarantine until a separately approved proof-based workflow ships. This leaves the account/asset unavailable for new entries. |
| Pending protection and post-fill ownership, before M2 implementation | Adopt the B3 safety interlock for marked/pending episodes first. Freeze EXTERNAL_SIGNAL for the pilot only if verified protective and operator/emergency exit coverage is approved for the interval before M3. Define and prove pending protective/emergency behavior using exact broker-held capacity without weakening current broker-native protection. | Freeze explicitly authorized BACKEND_MANAGED pilot ownership after proven origin, or keep execution inert until the shared close foundation and marked EXIT ship. |
| Activation settings, before activation | Approve specific account/asset scope, minimum evidence cadence, maximum unresolved duration for escalation, operator coverage, rollback procedure and kill-switch behavior. | A narrower isolated PAPER pilot with manual monitoring and exact reviewed operator evidence. |

## Hermes re-review

1. Review the working-tree diff against the stated HEAD and verify the sole production change is the unresolved attachment guard. Confirm the three deterministic tests hit the intended writer paths, and check the new case reproduces the exact false conflict with the guard removed on a disposable database.
2. Match the C1 numbering against the original review record, then compare PostgreSQL 16/17 suite counters with the named deliberate controls. Check migration 117 and the B2-B production denials via the unchanged baseline. Review unexpected deltas separately from deliberate `40P01` and allowed snapshot serialization errors.
3. Trace the first marked position observation through fallback, backend strategy, protective and manual close paths. Attempt to derive exit authority while pending, reuse A after process loss, clear a reservation after a broker miss, or derive execution quantity from a Float. Each case should reach an explicit hold or refusal in this design.
4. Review the new credential/evidence fence and ownership transaction against the existing lock graph. Require lock-order and race fixtures before approving new writers. Check old and current deployment generations cannot share a transferable prepared capability or trade the same broker account.
5. Confirm owners and dates for open decision gates. Return separate verdicts for Checkpoint 1 and for M2 design readiness, identify any M3-only follow-ups, and keep activation a separate authorization.
