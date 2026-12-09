# B2 fixture writer lock inventory

This inventory covers the disposable fixture protocol and the SQL it invokes. Database triggers and constraints continue to enforce record integrity for direct SQL callers.

## Common lock sites

- An INSERT takes RowExclusiveLock on its target before any row trigger runs. INSERT SELECT also takes AccessShareLock on its source relations. The entry statement can therefore wait before reaching a trigger's NOWAIT checks unless the fixture transaction acquires the necessary modes first.
- A locking SELECT takes RowShareLock on the locked relation and the specified tuple lock. Joins take AccessShareLock on read-only inputs. NOWAIT on a SELECT limits tuple waits. It does not make its implicit relation lock nonblocking.
- A restrictive FK checks its target with RowShareLock and FOR KEY SHARE. Updates to a referenced key also check referencing tables. Inserting a unique key opens the relevant indexes and can wait on another transaction inserting the same key. Relation and index lock objects are distinct in pg_locks.
- All B2 history creation paths take the nonblocking transaction advisory key (4212, 2). It serializes fixture writers, including creation of previously absent keys. Owner DDL and replication-mode bypass lie outside that serialization. B1 uses its own account generation and account/Security exposure keys.
- The legacy barrier is SHARE ROW EXCLUSIVE NOWAIT on BrokerActivity, BrokerOrder, EntryExposureClaim, EntryExposureClaimEvent, ExternalSignalBrokerDispatchConsumption, ExternalSignalBrokerSendPermission, ExternalSignalBrokerSendResolution, MarketPolicyBrokerDispatchConsumption, MarketPolicyBrokerDispatchDecision, OrderIntent, OrderIntentBrokerPostOpportunity, PositionExitState, Security, Subscription, TrackedPosition, TradingAccount, TradingAccountCredential and TradingAccountSubscription. The order shown is the SQL acquisition order. B1 evidence relations are outside the barrier.

## By writer and statement

| Writer and SQL site | Explicit locks and advisory order | Implicit targets and wait or upgrade sites |
| --- | --- | --- |
| Fixture identity INSERT / epoch INSERT, BEFORE guard | Legacy barrier, (4212, 2), existing fixture identity KEY SHARE for epoch, sorted number/UUID advisory keys, account NO KEY UPDATE, credential KEY SHARE. Epoch also locks assignment, subscription and Security KEY SHARE, takes account/Security exposure key, locks assumption KEY SHARE. | Identity INSERT checks account, broker number and UUID unique indexes. Epoch INSERT checks ID and frozen tuple indexes and repeats identity and assumption FK target locks. Virgin-account and duplicate-account reads acquire AccessShareLock on their inputs. |
| Epoch INSERT, AFTER slot projection | Slot INSERT trigger takes (4212, 2) again and locks epoch and identity KEY SHARE. | Slot epoch FK repeats the epoch lock. Unique indexes cover epoch, account, broker number and UUID. Fixture serialization protects previously absent slots. |
| Epoch termination INSERT, BEFORE event guard | (4212, 2), slot relation ROW EXCLUSIVE NOWAIT, epoch KEY SHARE, active slot UPDATE, both NOWAIT. | Termination primary key checks epoch uniqueness. FK repeats epoch target lock. |
| Epoch termination AFTER guard, DELETE active slot | DELETE repeats the slot tuple lock. Slot BEFORE guard takes (4212, 2) again and checks the matching epoch event. | The BEFORE guard has already taken the slot relation write mode. |
| FAILED or REJECTED attempt INSERT, BEFORE guard | (4212, 2), account and Security KEY SHARE, exposure key, position, intent, claim and order SHARE, epoch, slot and policy KEY SHARE, B1 generation key, then shared head. | B1 binding/generation reads take AccessShareLock on B1 inputs and fixture identity. Epoch, policy and the shared typed event are FK targets. The episode tuple and attempt version form the unique attempt key. |
| QUALIFIED attempt INSERT, BEFORE guard | Legacy barrier and the additional delivery relations, policy key (4212, 1), fixture key (4212, 2), account NO KEY UPDATE, sorted frozen broker number/UUID keys, Security KEY SHARE, exposure key, position, intent, claim and order SHARE, epoch, slot and policy KEY SHARE, B1 generation key, then shared head. | After head advancement, the guard samples the database cutoff and reads the account-wide graph, B1 v4 evidence and current scope/policy/epoch. Both the digest and the proof failure check use read-only queries. The policy key prevents concurrent policy or assumption definition changes during publication. Epoch, policy and typed event FK checks reuse the prelocked targets or the newly inserted event. A failed fence rolls back the head and typed event with the attempt. |
| Account, epoch or episode HOLD or INVALIDATED INSERT | (4212, 2), account KEY SHARE. Epoch scope adds epoch and slot KEY SHARE. Episode scope adds Security KEY SHARE, exposure key, position SHARE and shared head. | The scope-key/version lookup takes AccessShareLock on the scope relation already being written. Unique check uses scope key/version. Epoch scope has epoch FK. Episode scope uses the typed shared-event FK. |
| Synthetic evidence INSERT | Legacy barrier, (4212, 2), account NO KEY UPDATE, sorted broker number/UUID advisory keys, position KEY SHARE, epoch relation ROW SHARE NOWAIT, epoch KEY SHARE. | Epoch and position FKs repeat their target locks. Unique checks cover ID, assertion ID and composite evidence identity. The global fixture advisory key protects absent evidence keys. |
| Synthetic terminal INSERT | Legacy barrier, (4212, 2), account NO KEY UPDATE, sorted broker number/UUID advisory keys, position KEY SHARE, epoch relation ROW SHARE NOWAIT and tuple KEY SHARE, active slot and evidence ROW SHARE NOWAIT, fixture identity ACCESS SHARE NOWAIT, active slot SHARE, evidence KEY SHARE, then shared head. | Identity helper reads current account and credentials without writing. INSERT checks unique episode and evidence consumption keys and FKs to exact evidence and typed event. The source of INSERT SELECT may read the evidence relation before these explicit modes. No exposure key or B1 generation key is taken. No B1-linked order, intent or claim tuples are locked. |
| Shared head initialization and advancement inside subtype BEFORE guard | Rechecks (4212, 2), takes head and event ROW EXCLUSIVE NOWAIT, selects head UPDATE NOWAIT, initializes missing head then locks it UPDATE NOWAIT. Inserts event, updates head and validates the exact next event in the head UPDATE trigger. | Head PK serializes episode identity and an FK checks the prelocked position. Event PK and typed unique key serialize shared revision. Event-to-head FK repeats a weaker tuple mode against the held UPDATE lock. Typed subtype FK checks the event written by the same transaction. All writes roll back together. |

## Pre-DML protocol

The [fixture harness](../../src/db/__tests__/paper-assurance-fixture-locks.ts) starts a READ COMMITTED transaction and sets a two-second local lock timeout as a backstop. It acquires the existing legacy barrier where applicable, then takes the nonblocking transaction advisory key before opening any DML statement. Policy and assumption definitions use (4212, 1). Other fixture writers use (4212, 2). A combined transaction takes both keys in numeric order when needed and declares the union of its writer plans before its first write.

The harness takes the remaining explicit relation locks in lexicographic relation-name order. Each relation uses the strongest logical mode required by its plan. Logical modes are ACCESS SHARE for ordinary reads, ROW SHARE for locking reads and FK targets, and ROW EXCLUSIVE for writes. The barrier covers its listed legacy relations. On the remaining relations, take SHARE UPDATE EXCLUSIVE NOWAIT before the logical mode to fence both plain and concurrent index maintenance. A plain REINDEX can hold ACCESS EXCLUSIVE on an index while holding SHARE on the heap, which is compatible with a plain read or locking read of the heap. SHARE UPDATE EXCLUSIVE conflicts with both maintenance modes and is compatible with ordinary ROW SHARE and ROW EXCLUSIVE activity. See [PostgreSQL REINDEX](https://www.postgresql.org/docs/17/sql-reindex.html) and [table lock modes](https://www.postgresql.org/docs/17/explicit-locking.html).

All explicit relation locks use NOWAIT. Once they are held, the DML executes and the unchanged database triggers acquire their canonical advisory and row locks. The preflight transaction advisory key serializes protected unique entries before any INSERT can reach the indexes. The database reacquires that same key in its guards, so invariant checks and serialization also apply to direct SQL. A failure in preflight or DML rolls the whole harness transaction back. No expected version is reused by the harness after failure.

| Fixture plan | Additional logical ROW EXCLUSIVE | Additional logical ROW SHARE | Additional logical ACCESS SHARE |
| --- | --- | --- | --- |
| Assumption definition | Assumption set | | |
| Policy definition | Policy version | Assumption set | |
| Fixture identity, with legacy barrier | Fixture identity | | |
| Epoch creation, with legacy barrier | Eligibility epoch, active slot | Fixture identity, assumption set | Epoch event, consulted by the slot trigger |
| Epoch termination | Epoch event, active slot | Eligibility epoch | |
| Account hold or invalidation | Scope event | TradingAccount | |
| Epoch hold or invalidation | Scope event | TradingAccount, eligibility epoch, active slot | |
| Episode hold or invalidation | Scope event, episode head and event | TradingAccount, Security, TrackedPosition | |
| FAILED or REJECTED attempt | Attempt, episode head and event | TradingAccount, Security, TrackedPosition, OrderIntent, EntryExposureClaim, BrokerOrder, eligibility epoch, active slot, policy version | Fixture identity, BrokerEvidenceAttempt, BrokerEvidenceGeneration, PositionQuantityDiagnostic, PositionQuantityObservation |
| QUALIFIED attempt, with legacy and delivery barriers | Attempt, episode head and event | Eligibility epoch, active slot, policy version | Fixture identity, assumption set, scope event, epoch event, BrokerEvidenceAttempt, BrokerEvidenceGeneration, BrokerEvidencePage, BrokerEvidenceTerminal, BrokerEvidenceFact, PositionQuantityDiagnostic, PositionQuantityObservation |
| Synthetic evidence, with legacy barrier | Closure evidence | Eligibility epoch | |
| Synthetic terminal, with legacy barrier | Closure terminal, episode head and event | Eligibility epoch, active slot, closure evidence | Fixture identity |

The qualifying-attempt delivery barrier extends the common barrier in the following order. ExternalSignalBrokerWorkerClaim, ExternalSignalDispatchFence, ExternalSignalEntryExecutionObligation, ExternalSignalTradeCycleAccount, MarketPolicyBrokerUnenforcedDispatch, OrderIntentBrokerOpportunityEvent, OrderIntentMarketPolicyEnforcementObligation. The graph follows explicit account, assignment, intent, position and dependent references. No symbol supplies an account. A provider order key must resolve in an already established account scope.

The shared head and event have no independent fixture entry point. Their writes are preflighted by the attempt, episode-scope or terminal plan. A compound fixture that calls the inspector inside the writer transaction also declares its read dependencies up front. The qualifying-attempt plan explicitly extends the failure-attempt plan. The fixture helper compares public heap and index locks before and after each successful statement. Selecting the failure-only plan for a qualifying statement cannot pass the post-DML lock comparison because the guard adds the barrier and extra digest dependencies. Fixture authorization-function replacement is setup DDL on a separate session, outside ordinary writer-lock evidence. Its catalog-lock behavior has no writer qualification claim.

## Verification and boundary

The harness compares public heap and index relation locks via pg_locks before and after successful writes. It checks the exact explicit modes are present, that implicit relation modes fit their preflighted logical modes, and that an index belongs to a planned parent. This describes heavyweight relation and index locks. PostgreSQL does not expose every uncontended tuple lock as a pg_locks tuple row. C-1 checks instead use compatibility probes plus the unchanged SQL and C-2 uses the real B1 publisher.

On PG16.13 and PG17.11, the adversarial tests reproduce the original owner-issued INSERT wait behind ACCESS EXCLUSIVE on the evidence table, observe its ungranted RowExclusiveLock and cancel it. The approved fixture path rejects the same blocker before entering the write callback. Further tests park locks on trigger-written or FK relations, hold an FK target tuple FOR UPDATE, run a plain index rebuild on a read dependency, and park a competing fixture after writing evidence or terminal state. The real B1 publisher completed in both parked orders on each version. In the closure-first order, compatible tuple probes and pg_locks checks confirm the account and position caps and the absence of the two forbidden fixture advisory keys. The fixture loser rolls back and leaves the active slot and prior history intact. Arbitrary owner SQL that bypasses the harness can still take an implicit relation wait before a trigger runs. This does not give that SQL authority to violate trigger or constraint checks. Owner DDL and replication-mode bypass are outside the approved fixture protocol.

## Foreign-key lock coverage

The following static ledger uses the final migration bodies. FK checks run
after the BEFORE ROW guards. Each parent is already locked KEY SHARE or
stronger on the exact referenced tuple, or was inserted by the same
transaction. The table cites migration prefixes and SQL line numbers.

| FK (child → parent) | Inserting site | Dominating lock |
| --- | --- | --- |
| PolicyVersion → AssumptionSet | policy INSERT | `20261204170000:52-54` KEY SHARE NOWAIT |
| Epoch → FixtureIdentity (acct,num,uuid) | epoch INSERT | `20261204210000:91-92` KEY SHARE NOWAIT by PK. NEW num/uuid are overwritten from that row at `:153-154`, so it is the same tuple. |
| Epoch → AssumptionSet | epoch INSERT | `20261204210000:159-161` |
| ActiveEpoch → Epoch | AFTER INSERT `20261204220000:100` | Parent is its own uncommitted tuple |
| EpochEvent → Epoch | termination INSERT | `20261204220000:47-51` KEY SHARE OF e NOWAIT |
| ScopeEvent → Epoch (epoch scope) | scope INSERT | `20261204230000:204-207` |
| ScopeEvent / Attempt / ClosureTerminal → EpisodeEvent (typed) | subtype INSERT | Own tuple from `20261204230000:119` |
| EpisodeHead → TrackedPosition (composite incl. broker) | head init `20261204230000:106` | Caller's lock: scope `:194-197` SHARE, attempt `20261205050000:167-171` SHARE, terminal `20261205030000:139-142` KEY SHARE |
| EpisodeEvent → EpisodeHead | `20261204230000:119` | `:101-104` FOR UPDATE NOWAIT, or own insert + `:109-112` |
| Attempt → Epoch | attempt INSERT | `20261205050000:198-204` |
| Attempt → PolicyVersion | attempt INSERT | `20261205050000:208-213` |
| ClosureEvidence → TrackedPosition | evidence INSERT | `20261205030000:139-142` |
| ClosureEvidence → Epoch (composite) | evidence INSERT | `20261205030000:147-152` |
| ClosureTerminal → ClosureEvidence (composite) | terminal INSERT | `20261205030000:167-173` |

No foreign key references the active slot. Termination deletes a tuple
already held FOR UPDATE. Shared-head initialization serializes absence
under the fixture advisory key. An existing head is locked FOR UPDATE
NOWAIT, and a newly inserted head is subsequently locked in the same mode.
The head update repeats that lock and changes no referenced key columns.
The event references its already locked head, and each typed subtype
references the event inserted in the same transaction. The composite
TrackedPosition FKs reuse the B1 key, so they introduce no new lock order
for legacy key changes and deletes.

## Unique keys and lock upgrades

The fixture advisory key serializes index insertion before any B2 writer
reaches its unique checks. Assumption and policy writes use the policy key
instead. This covers absent keys, committed duplicates, concurrent slot
deletion and shared-head initialization. With the same fixture key held
through transaction end, another approved writer cannot queue on any of
those unique entries. The exact constraints and their write sites are
listed in the writer table above.

The approved relation preflight takes the strongest required mode before
DML. FK checks need no stronger tuple lock than their prelocked targets.
An account KEY SHARE to NO KEY UPDATE change in a compound plan is an
explicit NOWAIT statement. Position SHARE covers the closure KEY SHARE
requirement. The two-second lock timeout remains a backstop, and runtime
refusal tests require a NOWAIT or advisory-unavailable message in addition
to SQLSTATE 55P03.

## Advisory lock order and parked evidence

The writer table records SQL acquisition order. The identity and epoch
guards take the sorted number and UUID keys before locking the account.
QUALIFIED and closure take those keys after the account lock. The shared
fixture key serializes those branches. All tested acquisitions use NOWAIT
or a transaction try-lock, so order can affect which refusal is reported
without introducing a wait-for cycle.

For two-integer advisory keys, pg_locks reports classid and objid as the
two components and objsubid = 2. For bigint keys, classid and objid are
the unsigned high and low 32-bit halves and objsubid = 1. H denotes
hashtextextended with seed 0.

| Writer | Exact set |
| --- | --- |
| Assumption / policy definition | {(4212,1)} |
| Fixture identity | {(4212,2), H(`b2:alpaca:paper:number:<n>`), H(`b2:alpaca:paper:uuid:<u>`)} |
| Epoch creation | identity set ∪ {H(`entry-exposure:<acct>:<sec>`)} |
| Termination; account / epoch scope | {(4212,2)} |
| Episode scope | {(4212,2), H(exposure)} |
| FAILED / REJECTED | {(4212,2), H(exposure), H(`b1-evidence:<acct>`)} |
| QUALIFIED | {(4212,1), (4212,2), H(number), H(uuid), H(exposure), H(b1)} (6) |
| Closure evidence / terminal | {(4212,2), H(number), H(uuid)}. Exposure and b1 must be **absent** (C-1). |

The parked snapshots cover public heap and index locks and transaction
advisory locks held through transaction end. They do not capture
uncontended tuple-lock acquisition. Tuple compatibility probes and
reason-specific refusals supply runtime evidence at the sampled sites.
The foreign-key and unique-key arguments above supply the static evidence
for internal tuple and transaction-ID waits. PostgreSQL catalog, page,
extension and buffer locks are outside this claim. The public schema
filter also excludes TOAST relations, whose maintenance conflicts are
covered by the parent relation maintenance fence.

The claim applies to the approved fixture helper and its preflight.
Arbitrary owner SQL can wait on implicit relation or index locks before a
guard runs. Owner DDL and replication-mode writes remain outside the
fixture trust boundary.
