# B2-B qualification audit

B2-B and Checkpoint 1 remain unaccepted. The implementation stays uncommitted while qualification is incomplete.

## Acceptance blockers

1. **Replacement-chain attribution.** Both PostgreSQL versions accepted a new historically admissible fixture attempt when its opening order's replaces key named an order attributable to a different account. L returned a digest. Encoding the opaque replacement key without checking the relationship leaves this contradiction undetected. Production publication is still denied.
2. **Admissibility at the commit deadline.** Both versions accepted COMMIT after the inserted proof's stored deadline. The attempt stayed historically admissible and the episode and attempt revisions advanced. Read-time expiry keeps it from being currently qualified. Clarify commit-time enforcement against the required boundary before changing the trigger model.
3. **Closure predicate readiness.** The closure contract requires a constant-false predicate with no function configuration. The database readiness assessment requires a pinned search path on every application function. An exact catalog/manifest match therefore does not establish readiness. The contract and the readiness rule need focused review before either changes.

## Local projection coverage

| Evidence | Implementation and audit |
| --- | --- |
| Account and credentials | The configuration component frames account and credential identifiers, status, trading controls, broker identity, verification time, configuration revision, and the digest of the four explicitly framed ciphertext fields. Price marks, credential-use timestamps and display fields are outside the allowlist. |
| Assignment, subscription and security | The account component reads all assignments and exact routing strategy/Security keys. The digest refuses a missing or contradictory subscription-to-Security dependency. |
| Positions and exits | The position encoder includes position and exit state, quantity, lifecycle authority and native/trailing order identities. The account graph can attach an indirectly attributed position through exact links. Routine mark and sync fields remain excluded from L. B1 checks its separate sample. |
| Intents and orders | Typed rows include intent and order identities, quantities, order state, client IDs and provider asset/replacement keys. The attribution graph follows explicit intent and position links. It does not resolve replaces or replaced_by as graph edges. The replacement-conflict regression exercises a replacement key matching an order on another account. |
| Broker activity and claims | Direct account and explicit order/intent/position links are used. The provider order-key fallback requires established account scope and the same broker. The resolver rejects multiple matching orders, incompatible explicit links and unresolved fill keys. Claim status and audit events are encoded. Payloads and symbol-only ownership are outside the projection. |
| Dispatch and settlement evidence | The graph and encoders include market-policy decisions, obligations, enforced and unenforced dispatch, opportunity rows and lifecycle events, TradingView obligations, worker claims, consumption, permission, resolution, fence and account-cycle terminal fields. Claim audit events carry typed release/dispatch references. These records represent local lifecycle evidence. They supply no new settlement or trading authority. |
| Epoch | The component includes immutable configuration and fixture binding, epoch identity and version, active slot and termination event identity. Proof checks separately require an exact active slot and current binding. |

The optimized traversal propagates account anchors and a dangling-reference marker through bidirectional stored edges. It counts distinct accounts per node and refuses unowned nodes, scoped conflicts or dangling links. This optimization does not address missing edges. The source bodies and scope of the allowlist are in the [digest migration](../../prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql#L1909) and [accepted B2A contract](prospective-paper-assurance-b2a.md).

## Proof timing and lock scope

Hermes approved the ordered configuration
`["search_path=pg_catalog, public, pg_temp","jit=off"]` for
`public.b2_local_digest(integer,integer,integer,timestamp without time zone,uuid)`
only. The local JIT setting avoids spending the fixture proof lifetime on
compilation and restores the surrounding setting on return or error.
Every other applicable application routine outside extensions retains
`["search_path=pg_catalog, public, pg_temp"]`. Readiness checks the
full ordered array and the independent trusted-path requirement. The reviewed
manifest compares the complete JSON vector as a string alongside the function
identity and body hash. The digest remains migrator-owned and EXECUTE is denied
to PUBLIC and runtime roles. Both production authorization predicates keep
their singleton configuration and constant-false bodies.

Hermes recorded a LOW finding that JIT overhead may arise in other projection
routines as account graphs grow. The approved exception is limited to this digest.
Benchmarks record the outer session setting and PostgreSQL EXPLAIN ANALYZE
execution time for six samples per graph size on disposable fixtures.

For qualifying INSERTs, the trigger folds policy maximum lifetime and B1 observation age into expiresAt, samples clock_timestamp after acquiring the required locks, and checks clock_timestamp again after digest and evidence validation. The fixture owns the enclosing transaction and may park it after the trigger returns. The current SQL has no commit-time deadline check. The committed-after-deadline test distinguishes historically admissible stamping from the separate read-time expiry gate. The timing and attribution regressions preserve their fail-closed expectations for Hermes review.

The approved pre-DML protocol and [per-writer inventory](prospective-paper-assurance-fixture-lock-inventory.md) remain in place. Existing snapshots compare public heap/index modes before and after DML, and the qualifying attempt captures six advisory locks and no blockers at the parked success point. C-1 and C-2 cover the synthetic closure's account and position modes, separation from the B1 advisory keys, and both B1 publication orders. An exhaustive per-branch tuple/advisory/FK and contention ledger remains open under C-3.

### Observed C-3 coverage

| Branches | Observed evidence | Qualification gap |
| --- | --- | --- |
| Assumption and policy definitions | Approved setup writes run through before/after relation snapshots. Qualifying publication parks with the policy and fixture advisory keys. | Independent competing policy-definition key and assumption FK tuple probes across the full sequence. |
| Identity, epoch creation and termination | Duplicate broker UUID denial, active-slot rollback, conflicting relation preflight, and legacy writer survival are covered. | Complete parked tuple and advisory inventory for creation and termination in each lock order. |
| Account, epoch and episode scopes | Holds and invalidations traverse their declared plans. Cross-account scope, version enforcement, and uncommitted writer serialization are exercised. | Independent conflicting row probes at every scope and protected FK target. |
| FAILED and REJECTED attempts | Both outcomes advance attempt and shared history, with rejects leaving the prior head unchanged. | Full parked lock order and tuple-mode evidence for both outcomes. |
| QUALIFIED attempts | The parked publisher verifies its declared relation/index modes, six advisory locks, and empty pg_blocking_pids. A real account tuple conflict and expiry while a contender remains parked leave no head. | Per-statement tuple/FK/unique-key probes and both commit orders against epoch termination. The expired-COMMIT finding blocks qualification separately. |
| Evidence, terminal and shared head | Target-table, FK tuple, concurrent first-head and consumption protection, terminal rollback, and both real B1 concurrency orders are covered by the fixture suite. | Complete advisory ordering and independent tuple/FK sampling at every trigger boundary. |

### Digest measurements

Six EXPLAIN ANALYZE samples per shape, in milliseconds as minimum / median / maximum. The surrounding sessions reported jit on and statement_timeout 0. The contradictory case exercises early refusal, so its timings exclude full scoped encoding.

| Graph shape | PG16.13 | PG17.11 |
| --- | --- | --- |
| 0 attached intents | 7.23 / 8.01 / 19.69 | 7.63 / 7.87 / 19.03 |
| 100 attached intents | 22.79 / 23.30 / 25.40 | 21.79 / 22.88 / 25.61 |
| 1,000 attached intents | 150.11 / 160.74 / 178.35 | 145.02 / 147.04 / 156.01 |
| 1,250 intents with contradictory account links | 14.08 / 14.24 / 15.51 | 17.45 / 17.81 / 19.02 |

At 1,000 attached intents, one scoped digest took roughly 145 to 178 ms in this run. Publication can evaluate L twice, so the digest-only numbers do not establish the full cost inside the proof deadline. No statement timeout policy was introduced.

## Inspector access and authority

The current inspector is an owner-only, STABLE SECURITY INVOKER function. It accepts an exact internal account, position, Security and opened-at key, resolves the head/event/closure/evidence tuple, and reads scoped holds, historical admissibility and the latest attempt. Closure uses the independent false predicate, fixture mapping, exact current account and credential identity, epoch and position. Attempt viability additionally reads active epoch and termination evidence, policy and assumption history, B1 acquisition, terminal, page, fact, generation and diagnostic records, and the account-wide L inputs in the coverage table.

Credential-derived inputs include the current credential ID/fingerprint, status, verification and revocation timestamps, encryption version, the bound configuration revision and a digest computed from the ciphertext tuple. Raw ciphertext, fingerprint, credential component digest and L stay out of the response. The inspector emits state, reason, synthetic closure provenance and applicable hold evidence.

The migration owner owns the inspected relations and functions. Migration-time ACL revocations cover B2 tables and functions. The grants script re-revokes B2 privileges after blanket runtime grants. Runtime keeps its legacy and B1 privileges and currently receives no B2 inspector EXECUTE or B2 table read authority. The readiness checks compare function bodies, signatures, volatility, invoker status, function configuration, trigger definitions and enabled state, protect B2 ACLs and ownership, and reject runtime role memberships that can confer privileges through inheritance or SET ROLE. See the [grants script](../database/least-privilege-grants.sql) and [readiness implementation](../../src/services/database-security-readiness.service.ts).

Ordinary runtime inspection can remain deferred for the inert B2-B fixture scope. The accepted architecture conditions runtime reads on separate scoped approval. The smallest future interface would bind an authorized account and exact episode, evaluate the same live state in one statement, and return only the state, reason, approved provenance and hold fields. A plain invoker call under the existing runtime role cannot satisfy both that input isolation and the current SQL dependencies. Any privilege bridge requires focused Hermes review of its owner and effective ACLs, account authorization, search path and shadowing resistance, and privilege chains. The manifest can pin an approved function definition and detect drift. It cannot by itself prove that a role can read only the intended account or that its output leaks no credential-derived inputs. Those claims need explicit effective-role, hostile SQL and cross-account tests. No new inspector privilege or function ownership is proposed for this checkpoint.

## Investigation boundary

The previously reported PG17 Invalid B1 page lineage error and PG16 parallel-worker exit remain independent stability findings. The B1 source contains explicit negative tests expecting the lineage error. A repeat must distinguish that expected rejection from an unexpected lineage error in a successful acquisition. Historical reports identify PostgreSQL 17.11 and 16.13 and parallel execution for the worker exit. They do not supply a complete failing test trace, fixture identity, worker dump or resource measurements. A passing controlled rerun can narrow the finding but cannot establish its original cause.

## Independent qualification work

The PostgreSQL credential test runs the actual upsert and verification services against the disposable database. Only the normalized broker response and admin presentation dependency are stubbed. It checks same-millisecond reverification, T+1 ms, same-key changed and identical secrets, replacement A to B to A, verification-only restoration, B1 generation advance under a temporary identity, and concurrent verification/replacement. Earlier direct SQL restoration tests remain in the suite.

The cross-account graph probe refused L and the virgin-account predicate for both connected accounts. Existing unowned history, duplicate identity, hold and termination tests remain in the suite. Full relation-by-relation C6 lifecycle and the dedicated C-3 tuple/contention pass are open.

The seeded upgrade starts with the exact 116 migration files from the baseline commit. It seeds PAPER and LIVE accounts with open and closed positions, linked intents/orders/activities, outstanding claims, credentials and B1 evidence. The upgrade compares full seeded row snapshots, verifies no epoch, admissibility or closure history is invented, and checks legacy/B1 grants, B2 denials, the catalog manifest and Prisma drift.

Two controlled parallel reproduction runs per PostgreSQL version used three fork workers and the existing B1 fake-provider fixtures, with no retry or skipped cases. Each run passed 61 cases. None reproduced the historical PG17 page-lineage failure or PG16 worker exit. Both findings stay open because the original failing traces and host resource measurements are unavailable.

The final focused run used one Vitest fork worker per PostgreSQL version. Each run completed with 99 passing, three failing and zero skipped out of 102, exit 1. All three failed assertions reproduce the acceptance blockers above. The separate seeded migration-116 upgrade passed on each version, including row snapshots, the grants-script reapplication, unchanged production denial and zero schema drift. Clean fixture replay, typecheck, build, Prisma validation and whitespace checks also completed. Since the three defects and the C-3 evidence gaps remain open, these results do not qualify the five gates.

This pass changed only the assurance epoch integration test, the new seeded-upgrade integration test and this audit. No migration, production authorization function, legacy credential service, runtime grant or manifest was altered.

## Checkpoint 1-R2-B2-B focused qualification

The earlier three acceptance findings above are historical. The current chain passed the replacement-link controls (valid, multihop, cross-account in both directions, duplicate, missing, cycle and broker mismatch), the decision B insertion/expiry boundary regressions, and the decision C exact pinned-path readiness and ACL regressions. The post-deadline commit tests expressly expect a historically admissible insertion to persist while the live read refuses qualification after expiry. Tests also cover a proof expiring inside L and expiry behind a competing transaction. Synthetic closure remains fixture-only under decision A.

### C-3 writer evidence and gaps

The [fixture lock inventory](prospective-paper-assurance-fixture-lock-inventory.md) traces the SQL and FK/unique-index sites. The following is the observed coverage on PostgreSQL 16.13 and 17.11. The relation/index check uses `pg_locks` before DML and while the writer is parked after DML. Tuple modes below are inferred from compatible and conflicting independent sessions. `pg_stat_activity` and `pg_blocking_pids` showed an idle-in-transaction writer awaiting the client with no blockers at each new sampling point. These samples establish the parked lock set, while immediate NOWAIT refusals establish tested contention behavior. They cannot prove the absence of every transient acquisition or upgrade inside a trigger.

| Writer | Observed contention and rollback | Remaining qualification |
| --- | --- | --- |
| Assumption and policy definitions | The parked writers held exactly `(4212,1)`. A second assumption writer was refused before its callback. Policy's assumption tuple accepted NO KEY UPDATE and refused UPDATE, establishing KEY SHARE. Versions could be reused after rollback. Duplicate versions within a transaction were refused by the contiguous-version trigger before the unique index. | Independently contend the assumption tuple before the policy trigger reaches its locking SELECT and isolate committed and uncommitted version-key cases for both writers. |
| Fixture identity and first epoch / active slot | Parked identity and epoch held the exact number and UUID advisory keys plus `(4212,2)`. Epoch alone added the exact exposure key. The loser received 55P03. The first epoch rollback left zero epoch and slot rows. A committed winner let a later duplicate reach 23505. An open legacy broker-number update blocked epoch preflight, and its commit made the frozen binding fail. The restored number let the same insert create version 1. | Independently sample the account, credential, identity, assignment, subscription, Security and assumption tuple modes at `b2_guard_fixture_epoch`, including the subsequent identity/epoch reads by `b2_guard_epoch_slot`. Separate the UUID, number, account and slot unique targets and observe the guard acquisition order. |
| Epoch termination | Parked termination held just `(4212,2)`. A competing NO KEY UPDATE on the epoch succeeded while UPDATE failed. A KEY SHARE probe on the deleted-but-visible slot failed. Rollback preserved the original slot, and retry committed version 2. | A separate blocker on the slot before `b2_guard_epoch_event` reaches its UPDATE lock would distinguish the pre-delete locking statement from the later DELETE in live measurements. |
| Account, epoch and episode HOLD and INVALIDATED | All six paths passed. Compatible NO KEY UPDATE and conflicting UPDATE established account KEY SHARE, plus epoch/slot or Security KEY SHARE where applicable. Episode position accepted SHARE and rejected NO KEY UPDATE. A KEY SHARE probe against the existing head failed, establishing UPDATE. Advisory counts were one for account/epoch and two for episode. Rollback retained scope version 1 and, for episode scope, head versions 1 and 0. Retry committed version 2. | The absent-head path is covered by the committed first event and existing first-head races. Per-key acquisition order and a pre-existing FK blocker at every guard site are still unobserved. |
| FAILED and REJECTED attempts | Both parked outcomes held three advisory locks. Position, intent, claim and broker order accepted SHARE and refused NO KEY UPDATE. Rollback left the failed first attempt absent, and kept the earlier attempt and both head versions at 1 when the rejected second attempt rolled back. Both versions then committed on retry. | Independently isolate epoch/slot and policy FK tuple blockers in the shared attempt guard, and identify the exposure and B1 lock keys individually in the parked result. |
| QUALIFIED attempts | The existing parked test observed six advisory locks, including both fixed keys. Account, active slot and known head tuple conflicts were observed, as were a direct account contender, termination and invalidation in both orders, and real order/position writer DML versus the proof barrier. Aborted proof contentions left zero attempts, events and heads in the new cases. | A full tuple/FK and ordered advisory trace through `b2_guard_attempt_history` and `b2_advance_episode`, including exact hashed keys and every distinct FK, is still missing. |
| Synthetic evidence, terminal and shared head | Existing tests observe a raw INSERT wait before its trigger, 55P03 from approved preflight, FK tuple refusal, read-dependency index rebuild refusal and absent-key serialization. Shared initialization and advancement also occur in scope and attempt probes. C-1 and C-2 ran with both real B1 publication orders and no prohibited contention. | Complete independent tuple and FK sampling through the evidence and terminal branches of `b2_guard_fixture_closure` and the FK checks behind the shared head and event inserts. |

**C-3 remains BLOCKED.** The outstanding items above are gaps in the PostgreSQL evidence. No newly sampled approved writer produced an unexplained Lock wait. The complete branch-level no-wait and acquisition-order claim is still unverified.

### C6 relation coverage

The [C6 contract](prospective-paper-assurance-b2a.md#c6-virgin-account-fixture-epoch-creation) and [virgin predicate](../../prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql#L427) define the coverage. A relation read by the broader L digest is insufficient evidence that C6 traverses it. The tests below exercise committed rows through the actual epoch guard unless noted.

| Relation | Implemented association | PostgreSQL qualification |
| --- | --- | --- |
| `TrackedPosition` | Direct account, assignment, linked intents, orders, activities and claims. Closed is terminal only with closedAt. | Isolated open and closed rows refused an epoch for their owner and left an unrelated account eligible despite the matching symbol. |
| `OrderIntent` | Direct account, assignment, position and dependent evidence. Normalizes known terminal statuses. | Filled historical row refused its own account. A pending NULL-account row blocked the unrelated epoch, and exact reassignment to another account unblocked it. Terminal NULL-account intent is exercised under an exact broker-order or claim anchor. |
| `BrokerOrder` | Direct account, exact intent and position. Activity provider-key fallback also requires the same explicit account and broker. | A terminal order anchoring a NULL-account filled intent refused the owner and left the other account eligible. The digest replacement tests cover contradictory provider chains separately. |
| `BrokerActivity` | Direct account and explicit intent, order-record and position references. Provider key matches within the explicit account and broker only. | A direct isolated FILL refused its own account while the account named only by the symbol stayed eligible. Independent NULL/contradictory activity-link variants remain open. |
| `EntryExposureClaim` | Direct account and exact intent/position references. Terminal requires RELEASED and releasedAt. | Active and already-released historical claims were each seeded with a linked terminal legacy intent. The used account was refused and the unrelated account stayed eligible. The fixture seeds the historical row directly and performs no release transition. |
| `ExternalSignalBrokerSendPermission` | Direct account plus intent, paired TradingView and market-policy consumptions, and exact claim. | SQL traversal inspected. Independent historical and contradictory attribution probes remain open. |
| `ExternalSignalBrokerSendResolution` | Resolves through intent, optional permission and both consumptions. | SQL traversal inspected. Independent resolution and NULL/ambiguous-link probes remain open. |
| `ExternalSignalBrokerDispatchConsumption` | Resolves through intent, market-policy consumption and optional POST opportunity. | SQL traversal inspected. Independent provenance and contradictory-link probes remain open. |
| `MarketPolicyBrokerDispatchConsumption` and `MarketPolicyBrokerDispatchDecision` | Consumption joins its exact decision for the account anchor and links intent/opportunity. A standalone decision is not an independent C6 graph node. | Isolated consumption/decision precedence and contradictory account references remain unqualified. |
| `OrderIntentBrokerPostOpportunity` | Direct account with exact intent and assignment. | Real legacy guard refused a contradictory account/assignment pair and retained one committed exact opportunity. The linked-history fixture refused the owner and admitted the unrelated account. This fixture also has an attributed intent, so it does not isolate the opportunity as the sole owner anchor. |
| `EntryExposureClaimEvent`, `PositionExitState`, `OrderIntentBrokerOpportunityEvent` and associated recovery or dispatch rows | The C6 graph uses their parent claim, position, opportunity or intent evidence. The predicate does not walk these children independently. Some also supply separate L evidence. | A committed RECOVERY_INCONCLUSIVE event accompanies the opportunity case. Independent per-child coverage and confirmation of which records the accepted C6 contract requires as independent anchors remain open. |
| `TradingAccountSubscription` and fixture identity | Assignment anchors connected nodes without disqualifying a clean account on its own. Epoch guard compares frozen account number and UUID, verified credential, and exact assignment/Security. | Two first writers, rollback, committed duplicate slot, duplicate UUID, mismatched assignment and an open/committed broker-number rotation were exercised. A reachable graph with conflicting account anchors blocked both accounts. |

Publication versus termination and account invalidation passed in either order. OrderIntent and TrackedPosition update statements held off proof preflight, and the parked proof fenced their ordinary write relation mode. A successful retry used the same unused history version. Those cases touch update timestamps to isolate serialization. They leave status/quantity transition permutations open. Existing real credential service tests exercise concurrent credential replacement and verification. Existing epochs and attempts keep their historical authorization stamps. **C6 remains BLOCKED** on the independent dispatch, opportunity and recovery attribution cases and remaining lifecycle permutations.

### Worker and PG17 stability

Vitest 4.1.8 on Node 24.15.0 ran the full file collection with database integration disabled, fork isolation enabled, and the same 4,495 collected tests for each worker count. The test, hook and teardown defaults were 5,000, 10,000 and 10,000 ms. This comparison distinguished ordinary test failures from unhandled worker errors.

| Max workers | Files passed / failed / skipped | Tests passed / failed / skipped | Unhandled worker errors | Vitest exit |
| --- | --- | --- | --- | --- |
| 1 | 287 / 2 / 54 | 3,164 / 9 / 1,290 | 2 | 1 |
| 2 | 288 / 2 / 54 | 3,193 / 9 / 1,290 | 1 | 1 |

The unexpected workers were PID 44836 and 27456 with one worker and PID 52784 with two workers. Each exited with code 3221226505 (`0xC0000409`) and null signal. The remaining recorded exits were 343 SIGTERM with one worker and 344 SIGTERM with two, each with a null exit code. Vitest reported `[vitest-pool]: Worker forks emitted error` caused by `Worker exited unexpectedly`. Both runs separately reported the same nine Breadth test failures in two files when their lock path reached the deliberately unavailable database. The first pair of comparisons finished without unexpected exits but had different collected counts because an integration test file was edited between runs. The frozen-count comparison above establishes reproduction even with a single worker. It leaves test isolation and resource involvement undetermined. Host process sampling reported 32 available logical processors and about 5.26 GB free memory out of 34.19 GB at a point in time. Per-crash resource measurements and dumps were unavailable, and the targeted Windows Application event query found no matching recent crash events. Raw combined output, child exit records and the tracing script are in the workspace's ignored `.cache/b2b-focused-qualification/` directory.

The PG17 B1 evidence suite, including the successful acquisition paths and explicit lineage refusal cases, passed during the focused runs. The earlier unexpected page-lineage error remains open because its originating trace and inputs remain unavailable.

### Focused run results and readiness

Each PostgreSQL run used one Vitest fork worker and the default 5,000 ms test timeout, with existing overrides of 15,000 ms for the two B1 order tests and 120,000 ms for the epoch setup, clean drift, proof variants and other long cases. The fixture writer keeps its 2,000 ms local lock-timeout backstop. Explicit adversarial statement timeouts of 5,000 and 15,000 ms were preserved.

| Run on each engine | PG16.13 passed / failed / skipped | PG17.11 passed / failed / skipped | Vitest exits PG16 / PG17 |
| --- | --- | --- | --- |
| Initial focused regression | 122 / 0 / 0 | 122 / 0 / 0 | 0 / 0 |
| First expanded run | 128 / 2 / 0 | 128 / 2 / 0 | 1 / 1 |
| Expanded run with corrected claim setup | 138 / 0 / 0 | 138 / 0 / 0 | 0 / 0 |
| Additional parked identity, termination and failed/rejected attempt assertions | 3 / 0 / 68 | 3 / 0 / 68 | 0 / 0 |
| Both B1 orders with shared intent, claim and order row cap probes | 2 / 0 / 69 | 2 / 0 / 69 | 0 / 0 |
| Additional opportunity and recovery case | 1 / 0 / 71 | 1 / 0 / 71 | 0 / 0 |
| Latest combined run, interrupted | 106 / 0 / 0, 33 without recorded results | 91 / 0 / 0, 48 without recorded results | 1 / 1 |

The first expanded run's two failures were invalid claim fixture setup. The corrected records meet the existing ownership constraint. A shared-row closure fixture also initially failed Prisma input validation, then passed both publication orders after removing the unsupported field from the intent input. Focused filtered counters above overlap with the broader test runs and count exclusions as skipped. The latest combined run lost the assurance test worker on each version, producing one unhandled error per run. Those runs captured Vitest's diagnostic without child tracing. Their child exit codes and signals are unavailable. The other four files, including the 50-case B1 suite and seeded upgrade, finished green on each engine. Only the scratch databases from the two interrupted runs needed explicit test teardown.

C-1's parked probe confirmed account NO KEY UPDATE and position KEY SHARE. The linked B1 intent, claim and broker order all admitted a concurrent NO KEY UPDATE probe, establishing the at-most-KEY-SHARE cap. Neither prohibited advisory key was held. C-2 passed with B1 committing while closure stayed parked and closure committing while B1 stayed parked. The decision A synthetic closure, decision B expiry and decision C predicate readiness checks passed in the successful combined regression.

Both versions passed clean replay and zero Prisma drift, seeded upgrade from the committed 116-migration baseline, the B2 security catalog and restricted-role checks, and grants reapplication retaining legacy/B1 privileges and B2 denials. Backend check, build, Prisma schema validation and Git whitespace checks passed. All 14 B2 drafts are intact. Only the epoch integration test and this audit changed in this pass. No draft SQL correction or additional B2 architecture was identified by the executed cases. The canonical migration plan remains technically feasible. Consolidation readiness remains blocked by the C-3 and C6 evidence gaps and unresolved worker instability. The prior PG17 B1 page-lineage failure is a separate open reproducibility finding. B2-B and Checkpoint 1 remain unaccepted and unmerged.

## Targeted rerun on Node.js 24.16.0

The local runtime reported libuv 1.52.1. Two complete standard suites finished without
test failures or unexpected worker exits before this pass. The earlier Windows worker
crashes likely matched the upstream defect corrected in the updated runtime. The original
native failure was never independently matched to that defect.
[Node.js 24.16.0 release notes](https://nodejs.org/en/blog/release/v24.16.0)
[Upstream Windows TCP crash report](https://github.com/nodejs/node/issues/63620)

C-3 now has additional parked tuple probes for qualifying publication and synthetic
evidence, a retained-slot assertion after a blocked termination, and an exact event
ledger assertion after terminal rollback. The tuple probes distinguish account
NO KEY UPDATE from position, Security and epoch KEY SHARE at the relevant writers.
Relation and index snapshots cover the approved preflight and each successful fixture
statement. The parked probes and targeted blockers leave transient trigger-level order
and independent unique/FK contention at some sites unverified.

C6 now includes a committed intent status transition that blocks concurrent epoch
preflight while parked. The same-symbol activity fixture checks unknown direct account,
an exact direct/relational match, and contradictory direct and intent accounts.
The TradingView dispatch regression uses the real local fixture writers and checks
each of the permission, resolution, consumption and decision contradictions independently.
It runs before the shared suite's deliberately unattributed history so the unrelated
account provides a meaningful control. The remaining gaps include independent positive
attribution through dispatch and recovery provenance wherever another linked row
already supplies the same account, plus the remaining lifecycle permutations.

The initial reruns exposed fixture issues. The new lifecycle case exceeded the
5-second Vitest default and its still-running transaction caused subsequent
NOWAIT refusals on both engines. The case passed after giving it a 30-second
test budget and adding a 5-second SQL statement timeout to its own session.
One existing epoch case also hit the 5-second default during a concurrent PG16
run. The final unfiltered runs use a 15-second default and preserve the
fixture's two-second local lock timeout. The original dispatch case passed
alone on each engine, and its control failed in the original shared test order.
Moving it earlier required lifting the reused Transaction A test helper into
suite scope. The intermediate run detected that scoping error on both engines.
Raw logs and Vitest JSON reports for each attempt are retained under
`.cache/b2b-focused-qualification/`.

| Final unfiltered run | PG16.13 passed / failed / skipped | PG17.11 passed / failed / skipped | Vitest exits PG16 / PG17 |
| --- | --- | --- | --- |
| Assurance epoch, B1 observation, seeded upgrade and security manifest | 136 / 0 / 0 | 136 / 0 / 0 | 0 / 0 |
| TradingView dispatch and Market Intelligence | 179 / 0 / 0 | 179 / 0 / 0 | 0 / 0 |

Each engine recorded five expected fork teardowns with signal SIGTERM, null
exit code and zero unexpected worker exits in the final runs. The PG17 B1
page-lineage incident did not recur. The integration ledger records 305 passing
cases per engine and identifies the other 997 discovered cases as outside the
targeted execution. The 10 security readiness unit cases are counted separately.
The focused reruns' filtered cases contribute no passes to these totals.

C-1 caps and both real C-2 publication orders passed on both versions, as did
Hermes A/B/C, replacement-chain attribution, latest-attempt and R/L/E/T behavior,
clean migration replay, the seeded migration-116 upgrade, zero Prisma drift, and
the security manifest and restricted-role checks. Typecheck, build, Prisma
validation, and Git diff checks passed. The remaining evidence gaps keep C-3
and C6 open. The 14 draft migrations are not ready for consolidation, and B2-B
and Checkpoint 1 remain unaccepted and unmerged.

## Hermes final checklist

Hermes Sections 2.2, 2.3, 3.3 and 4 bound this pass. The lock inventory records
the static FK, unique-key and advisory-order reasoning. The integration tests
check the runtime refusal reason, the exact parked advisory sets for QUALIFIED
and FAILED, and independent tuple blockers with unchanged history after
refusal and successful fresh retries. FAILED and REJECTED share the relevant
tuple-lock branch. REJECTED retains independent parked and rollback coverage.
The existing two-second lock timeout remains in place.

Each C6 case starts with three bound, eligible accounts in a fresh disposable
database. The test checks U (owner), N (unrelated), and B (bystander) against
the committed fixture rows, then exercises N's real epoch guard.

| Case | Committed fixture and expected predicate results |
| --- | --- |
| C6-1 | NULL-account filled intent linked through consumption to a decision owned by U. U alone is refused. After N's epoch is created, changing only the decision account to N makes N alone fail. |
| C6-2 | NULL-account filled intent linked to an opportunity owned by U and U's assignment. U alone is refused. |
| C6-3 | NULL-account position with lowercase closed status, closedAt, and U's assignment as its sole anchor. U alone is refused. |
| C6-4 | NULL-account intent linked to a broker order owned by U. Pending refuses everyone, filled and padded uppercase FILLED refuse U alone, and failed refuses everyone. |
| C6-5 | NULL-account order linked to U's intent. New refuses everyone, filled refuses U alone, and partially_filled refuses everyone. |
| C6-6 | NULL-account position linked by U's intent. Open and closed without closedAt refuse everyone. Lowercase closed with closedAt refuses U alone. Uppercase CLOSED with closedAt refuses everyone. |
| C6-7 | U has filled intent history through an assignment to the same Security used by N. The two epochs record the same provider asset. U alone is refused. |

C6-1 and C6-2 use owner-only replica-mode fixture seeding to represent
legacy anchor-only rows. Those rows are committed for the PostgreSQL evidence.
All epoch writes go through the normal fixture guard. No migration SQL or
authority path is changed.

The final unfiltered runs used Node.js 24.16.0 and libuv 1.52.1.

| Suite | PG16.13 passed / failed / skipped / exit | PG17.11 passed / failed / skipped / exit |
| --- | --- | --- |
| Epoch qualification, including C-3, C6, both C-2 orders and Hermes regressions | 83 / 0 / 0 / 0 | 83 / 0 / 0 / 0 |
| B1 observation, TradingView dispatch, security readiness and seeded upgrade | 240 / 0 / 0 / 0 | 240 / 0 / 0 / 0 |

The final runs recorded five expected SIGTERM fork teardowns and zero
unexpected worker exits on each engine. The earlier PG17 page-lineage
failure did not recur. The retained JSON and logs distinguish initial
fixture assertion failures from worker errors. The case ledger accounts for
313 passing integration cases per engine and 997 discovered cases outside
this focused run. Ten security readiness unit cases also passed per engine.
Reports and the ledger are in `.cache/b2b-hermes-checklist/`.

C-3 and C6 passed the bounded checklist on both engines. C3-M1 is closed.
C-1 caps, both real B1 publication orders, the Hermes A/B/C regressions,
replacement-chain attribution, R/L/E/T and latest-attempt behavior passed.
Clean replay, seeded migration-116 upgrade, Prisma drift and validation,
catalog and privilege checks, backend typecheck and build, and Git diff
checks passed. No HIGH or MEDIUM finding remains in this focused checklist.
All 14 draft migrations match the reviewed archive byte-for-byte and are
ready for the separately approved consolidation task. B2-B and Checkpoint 1
remain unaccepted and unmerged.

## Canonical B2-B consolidation

The 14 reviewed drafts are preserved with their SHA-256 manifest under
`.cache/b2b-consolidation/draft-chain/`. The active chain now contains the 116
committed migrations and [one canonical B2-B migration](../../prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql).
The canonical transaction installs the final attempt and inspector bodies directly,
creates epoch history with the final active-slot constraints, and omits the draft-only
slot backfill. No assurance or fixture eligibility rows are seeded.

PostgreSQL 16.13 and 17.11 produced equivalent normalized schema dumps,
catalogs, effective runtime privileges and protected security identities.
Identical seeded migration-116 clones produced matching legacy and B1 rows,
sequence state and empty B2 history. Each engine passed all 323 focused
tests with zero failures, skips or unexpected worker exits. A clean replay
of the active 117-migration chain and the Prisma drift check passed on both
engines. B2-B and Checkpoint 1 remain unaccepted and unmerged.

## Exact function configuration review

The manifest generator read the full `pg_proc.proconfig` vector from a clean
PG16.13 replay of the canonical 117-migration chain. The inventory contains
203 routines and 228 triggers. The digest carries the approved two entries,
and the remaining 202 routines carry the singleton trusted path. Both engine
versions reproduced the inventory exactly in the restricted-role suite,
including after reapplication of the canonical global search-path block.

Savepoint probes exercised RESET jit, `jit=on`, `jit=false`, both additional
settings, reordered entries, replacement with only the path or with no
configuration, extra JIT settings on another function and each production
predicate, an overload, and a rename of a digest parameter. Configuration
drift produced the exact readiness finding and restricted catalog row.
Manifest comparison identified changed configuration values and unreviewed
identities. The renamed parameter changed the manifest identity while retaining
the approved type signature and vector. Rollbacks restored the entire reviewed
inventory. A nested call restored the caller JIT settings on success and on a
forced missing-relation error, and the application role could neither execute
nor alter the digest after grants reapplication.

The test runner used Node.js 24.16.0 with libuv 1.52.1. Clean replay applied
117 migrations on each fresh cluster. Seeded migration-116 upgrade, Prisma validation
and zero-drift comparison passed on each engine. The canonical SQL SHA-256
was `568B0CF6A8667DDAC2928AA450F6F82DDF4461B6D772E3EA0F56C795482549AB`
before and after the run.

| Focused suite | PG16.13 passed / failed / skipped / exit | PG17.11 passed / failed / skipped / exit |
| --- | --- | --- |
| Restricted role, including the matrix and global search-path restatement | 96 / 0 / 0 / 0 | 96 / 0 / 0 / 0 |
| C3A dispatch safety, including the original static regression | 163 / 0 / 0 / 0 | 163 / 0 / 0 / 0 |
| Readiness unit tests and seeded upgrade | 11 / 0 / 0 / 0 | 11 / 0 / 0 / 0 |
| Selected C-3 tuple, advisory and relation-lock regressions | 18 / 0 / 65 / 0 | 18 / 0 / 65 / 0 |
| Selected C-1, C-2, C6, digest equivalence and R/L/E/T regressions | 44 / 0 / 39 / 0 | 44 / 0 / 39 / 0 |

After deduplicating the restricted-role rerun and the overlapping filtered
inventories, each engine had 332 passes, zero failures, 21 cases outside the
selected filters and zero unexpected worker failures. The focused evidence
resolves the MEDIUM function-configuration enforcement finding. The LOW
projection cost finding remains recorded. This pass clears the contract for
a complete B2-B qualification rerun. B2-B and Checkpoint 1 remain unaccepted
and unmerged.

The initial typecheck caught an inferred test-table union that did not expose
optional mutation fields. An explicit case type corrected it. The first
backend test run passed 3,182 tests and skipped 1,343, with one suite-level
momentum scanner setup timeout and exit 1. The four-worker retry passed 3,205
tests, with 1,320 skipped and exit 0. The successful typecheck and build
both exited 0. Logs for both attempts are retained under `.cache/r2b2b-exact-*`.
