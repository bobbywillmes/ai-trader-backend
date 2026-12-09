# PAPER assurance episode closure fixture proposal

**FIXTURE CLOSURE APPROVED**, subject to C-1 through C-3. Option A uses an immutable synthetic assertion in disposable test databases to exercise the B2 terminal-state transition. Production closure authorization remains denied. B2-B and Checkpoint 1 remain incomplete and unaccepted. [Accepted B2A architecture](prospective-paper-assurance-b2a.md)

## Evidence gap

C4 requires independent, validated evidence for the exact episode. The repository supplies the observations below. Each can inform an investigation, but none independently verifies the complete settlement of that episode.

| Source | What it establishes and where attribution or coverage stops |
| --- | --- |
| Local `TrackedPosition.status = 'closed'` | A local lifecycle transition. It does not independently reconcile broker fills, residual exposure or open orders. |
| B1 CLOSED | A diagnostic classification of the exact local episode with acquisition limits. It does not certify provider-final history or ownership. |
| Eligibility epoch termination | The eligibility interval ended and its active slot was removed. It does not establish broker settlement, claim release or legacy position closure. |
| Accepted EXIT | An authenticated instruction. It does not establish delivery, execution or settlement. |
| Broker-reported SELL fill | One reported execution, potentially partial. It does not establish complete and exclusive episode attribution or the disposition of all residual orders and exposure. |
| Broker account flatness | An aggregate at one sample time. Shared instruments and offsetting activity can obscure episode-level attribution. |
| `EntryExposureClaim` release reasons | A recorded rationale under the claim's own lifecycle contract. Some releases concern no-send or recovery, and the reason does not independently settle a position episode. |
| `ExternalSignalTradeCycleAccount` `TERMINAL_CLOSED` | A terminal state for a signal-account cycle. It does not independently reconcile the exact broker position episode. |
| Remaining-exposure-close attention resolution | An operational attention workflow disposition. It does not certify provider-final fills, inventory or outstanding orders. |
| `PositionLifecycleProvenanceDecision` | A provenance or ownership decision. It does not establish settled closing execution or the absence of residual exposure. |
| Trade-cycle complete attributed close quantity | A quantity derived from attributed lifecycle evidence. Quantity equality alone cannot verify source completeness, exclusive episode ownership or outstanding-order disposition. |

[B1 evidence contract](broker-evidence-b1.md) · [Position, order, activity and claim schema](../../prisma/schema.prisma) · [External signal execution authority](tradingview-paper-execution-authority.md) · [Entry exposure exclusivity](entry-exposure-exclusivity.md)

## Option A evidence and terminal contracts

- **Episode identity.** Evidence has a UUID primary key and a mandatory, exact composite foreign key to the existing B1 episode key `(positionId, tradingAccountId, securityId, openedAt, broker)`. All identity components are non-null. Use `ON UPDATE RESTRICT ON DELETE RESTRICT` for the episode, epoch binding and evidence references.
- **Frozen epoch identity.** Use the existing immutable B2 epoch table. Add a unique FK target tuple `(epochId, tradingAccountId, securityId, brokerAccountNumber, brokerAccountUuid, brokerNamespace, environment)`. The epoch INSERT trigger freezes broker number and UUID from the exact fixture broker identity, overriding caller input, with a restrictive composite FK back to that identity. The epoch derives Security from its bound assignment and canonical Security. Evidence and terminal references bind the complete tuple, including Security. Store the tuple on the epoch itself. Preserve legacy credential verification by keeping the mutable TradingAccount broker-identity key outside restrictive FKs. At terminal insertion and on inspection, compare the current account number to the frozen number and resolve UUID and namespace through the immutable fixture identity and exact credential mapping, including after termination has released the active slot. Missing, ambiguous or rotated mappings fail the identity check.
- **Evidence stamps.** Require a globally unique, nonblank assertion ID, database-stamped `recordedAt`, and `evidenceKind = SYNTHETIC_FIXTURE_V1` under a fixed CHECK. The BEFORE INSERT trigger sets the kind, time and `authorizedAtRecording := public.b2_fixture_closure_authorized()`, overriding caller values. The fixture source simulates the output of an independent settlement verifier. All provenance is synthetic and caller-independent. It has no Alpaca source and establishes no real broker settlement.
- **Terminal identity and consumption.** The terminal row has its own database-stamped time and authorization stamp and the same fixed kind under a CHECK. Its restrictive composite FK matches evidence ID, kind, full episode key and frozen epoch tuple to an exact unique evidence key. A unique constraint on terminal evidence ID prevents reuse, and uniqueness on the full episode key permits one terminal event across epochs. The committed terminal row establishes consumption. Evidence remains immutable.
- **Immutability.** Both relations reject UPDATE and DELETE in BEFORE row triggers and TRUNCATE in BEFORE statement triggers. Internal head changes follow the guarded version contract below. All guards apply to direct writers with DML privileges, and the manifest verifies those privileges and trigger states.

## Closure authorization and effective CLOSED

Install a distinct zero-argument `public.b2_fixture_closure_authorized()` in the proposed implementation. It is migrator-owned, SQL-language, STABLE and SECURITY INVOKER, with a constant-false body. Hermes approved the same exact function configuration for both B2 authorization predicates: `SET search_path = pg_catalog, public, pg_temp` as the sole setting. Readiness checks the entire catalog configuration array and retains the general pinned-path rule. The closure predicate has no runtime activation mechanism or dependency on `public.b2_publication_authorized()`. Revoke EXECUTE from PUBLIC and ordinary runtime, including access via inherited roles. Use no SECURITY DEFINER closure writer. Production app and operator roles receive no synthetic evidence or terminal writer privileges. Only trusted fixture setup may replace the function body in an identity-guarded disposable database, retaining the pinned path. Preserve these denials when grants are reapplied. Add no runtime inspector grants in this checkpoint.

The production security manifest verifies the exact function body, SQL language, volatility, invoker status, ownership, configuration, ACL and effective role privileges, and schema-qualified name, zero-argument signature and overload integrity. Verify the associated guard triggers and their required enablement, including the insert stamps, terminal checks, episode-head controls and mutation/TRUNCATE rejection. Qualify the production denial before any disposable replacement.

At insertion, the terminal guard requires current fixture authorization, a true evidence `authorizedAtRecording` stamp and the complete evidence identity and provenance chain. It sets its own authorization stamp from the predicate. Evidence recorded under false stays permanently ineligible even after fixture activation. Rejected terminal inserts persist no event, evidence consumption or version advance.

The effective CLOSED branch uses one database statement and a single evidence snapshot. Evaluate the closure predicate in the same snapshot as both rows and their references. CLOSED requires all of the following.

- Current `public.b2_fixture_closure_authorized()` is true.
- The evidence and terminal authorization stamps are both true.
- The evidence and terminal kinds are both `SYNTHETIC_FIXTURE_V1`.
- The terminal/evidence composite match, exact B1 episode, frozen epoch binding and current account identity checks all succeed. The matching event is the committed terminal event for that shared episode head.

Check these predicates explicitly in the read. Propagate errors evaluating an inspector predicate as inspector errors. A successfully evaluated false check suppresses CLOSED. An active epoch is required at insertion only.

A committed terminal event on the authoritative head permanently excludes POLICY_QUALIFIED, even when CLOSED is suppressed. If the CLOSED gate fails, evaluate applicable HELD conditions next. Without an applicable hold, return STALE with reason `EPISODE_TERMINAL_UNVERIFIED` if an admissible qualifying proof historically existed, and UNQUALIFIED otherwise. Suppression preserves immutable terminal history and the episode stays terminal. With production authorization false, owner-forged evidence and terminal rows with true stamps cannot yield effective CLOSED or conceal sticky B1 HELD.

When the gate passes, CLOSED retains precedence over HELD. In the same snapshot, report synthetic provenance and every unresolved applicable hold, including sticky B1 HELD observations published before or after closure. Closure never resolves, clears, rewrites or releases a hold. This proposal grants no HELD clearance mechanism. Exercise the authorization-aware read in the trusted fixture context without extending runtime privileges.

### Epoch eligibility and termination

An epoch may predate closure authorization. Require an active, exactly bound epoch at terminal insertion and retain the existing virgin-account setup order of creating the epoch before seeding the episode. Omit an epoch-level `closureAuthorizedAtCreation` column. Epoch `publicationEligible` neither authorizes nor prohibits fixture closure. Closure authorization and assurance publication authorization are independent. Both production authorization predicates remain constant false. Previously inert epochs and attempts never become publication-eligible retroactively. A fixture terminal event grants no trading, settlement or claim-release authority.

Pre-lock the immutable epoch as an FK target and lock the matching active slot with `FOR SHARE NOWAIT` from the outset. The slot lock conflicts with the termination writer's `FOR UPDATE`. Verify the exact active binding under that lock and retain the lock through commit. [Epoch termination writer](../../prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql#L854)

| Commit order | Required behavior |
| --- | --- |
| Epoch termination first | A later closure insert fails because the active slot is gone. If the termination is still in flight at the contested lock, the fixture closure transaction fails NOWAIT and rolls back. The episode may become permanently unclosable through the B2 fixture contract. This is an accepted fail-closed limitation. |
| Closure first | Epoch termination can subsequently commit. The committed terminal event remains effective CLOSED while read-time authorization and identity checks remain valid. A competing termination encountering the held slot lock follows its existing NOWAIT behavior. |

## Shared episode versioning

Use a B2-only head keyed by the full B1 episode identity. It starts at revision zero with no terminal event. Proof attempts of every outcome, episode-scoped holds and closure serialize on this head. Any other episode-scoped event that changes the episode history, such as invalidation or hold resolution, also coordinates through the head under the applicable B2A lifecycle rules. Account- and epoch-scoped holds keep their existing scope and version contracts.

At step 5 of the fixture lock plan, after account and parent locks and before any DML referencing the head, take `FOR UPDATE NOWAIT` on the head, including a newly initialized head. Hold both `episodeEventVersion` and `attemptVersion` on the same head. Check the expected prior shared revision and commit its next contiguous value with the immutable event. A common immutable event-identity row keyed by exact episode and shared revision provides cross-table uniqueness. Use a fixed event-type discriminator and restrictive subtype references that bind the exact episode, revision and type. Commit the event identity, matching subtype and head advance atomically. Allocate both counters transactionally without PostgreSQL sequences.

Head updates are trigger-controlled. Validate on UPDATE that the shared revision advances by exactly one and that the attempt version advances by exactly one for an attempt and stays fixed for other events. Bind the advance to the exact matching event and permit terminal identity assignment only once, from null to the matching closure event. Reject arbitrary field changes, terminal reset or replacement, and head DELETE and TRUNCATE. Event identities and subtype history reject UPDATE, DELETE and TRUNCATE. The security manifest verifies definitions and enablement of the required head and event triggers.

Introduce the head and event identities in the earliest appropriate uncommitted B2 migration, before scope and attempt history depend on them. The B2 migrations are uncommitted and absent from the development database. If a later migration introduces these structures, it must first assert that no B2 history exists, aborting on populated history, including ambiguous histories. Never reconstruct ordering from potentially tied timestamps.

`attemptVersion` is distinct from `episodeEventVersion`. Keep the attempt history's independent expected-prior comparison and contiguous attempt-only versions, using its current version contract. An attempt advances both counters in the same transaction, including FAILED and REJECTED attempts. Holds and closure advance only the shared revision. C4 selects the latest committed attempt by attempt history version, which retains the relative order of attempts in the shared history. For example, attempt 1, a hold and attempt 2 can occupy shared revisions 1, 2 and 3, respectively. [Current attempt history](../../prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql#L1314) · [Current scope history](../../prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql#L1152)

A terminal head rejects every later attempt, including FAILED and REJECTED, and every later episode-scoped hold insertion. Terminal state is append-only and cannot be reopened or superseded, even if the current read gate denies CLOSED. A stale compare-and-set, rejected insert or rollback leaves both counters and terminal state unchanged. A transaction that fails contention must start over with fresh expected versions.

## Fixture lock and privilege boundaries

Run the fixture transaction at READ COMMITTED. Preserve C1's fixed order and acquire the final required lock mode at each step.

1. Acquire the existing legacy relation barrier with `SHARE ROW EXCLUSIVE NOWAIT`. Keep B1 evidence relations outside the barrier.
2. Take the existing fixture identity advisory lock where applicable, then the account row lock with exactly `FOR NO KEY UPDATE NOWAIT` before later parent locks. Take canonical broker identity advisory locks in deterministic number/UUID key order. Synthetic closure requires neither local digest L, broker-exposure ownership nor a B1 observation. It takes no `entry-exposure` advisory lock.
3. Lock the referenced TrackedPosition with `FOR KEY SHARE NOWAIT` and lock required legacy parent or dependent FK targets in their existing order. Pre-lock remaining FK targets at their corresponding epoch, evidence or head stage with `FOR KEY SHARE NOWAIT` or the stronger mode required by that stage. Referencing the immutable B1 episode may require a target row lock and never takes the B1 generation lock.
4. Lock the exact epoch and active slot as specified above.
5. Lock the evidence target where applicable, then take `FOR UPDATE NOWAIT` on the episode head before any DML referencing it. All episode writers use compatible ordering and the same transaction advisory serialization for head initialization and events.

Use `pg_try_advisory_xact_lock` for every fixture advisory lock. Account for implicit relation, row, FK, uniqueness/index and trigger locks, including races on absent heads, assertion IDs and evidence consumption. Pre-acquire required relation modes nonblockingly and serialize competing key creators before DML. Avoid lock upgrades and implicit waits while the barrier is held. Any contention aborts the whole transaction. A bounded local lock timeout is only a backstop. Preserve existing production-writer lock order and leave B1 publication independent. [C1 fixture locking](prospective-paper-assurance-b2a.md#snapshot-and-serialization)

## Binding PostgreSQL acceptance conditions

- **C-1** Use the closure lock plan above. Cap locks on B1-linked intents, claims and orders at `FOR KEY SHARE NOWAIT`. Keep the legacy relation barrier and exclude B1 evidence relations. Preserve B1 and production writer ordering.
- **C-2** On PG16 and PG17, use real B1 publication in both orders. Park B1 with its exposure and position locks and commit closure before resuming B1. Then park closure with all its locks and commit B1 before resuming closure. Synchronize explicitly, inspect `pg_stat_activity` for Lock waits and verify both completions.
- **C-3** Inventory every SQL statement in epoch creation and termination, attempts, holds at all scopes, invalidations, closure evidence and terminal insertion, and head initialization and mutation. Record explicit relation and row modes, advisory key order, implicit FK and unique-index locks, absent-key serialization, trigger locks and potential upgrades. Compare actual `pg_locks` at each parked point on PG16 and PG17. Unaccounted locks, upgrades, fixture Lock waits, partial rollback or changed production ordering block acceptance.

## PG16 and PG17 acceptance matrix

Run every case on both versions in disposable databases. Use independent sessions and explicit synchronization at lock acquisition, statement snapshot and commit boundaries. Keep a competing transaction parked until the expected NOWAIT outcome is observed. Check committed rows and versions after each case.

| Case | Required result |
| --- | --- |
| H1 · Owner forgery | In a production-shaped database with the actual false predicate, bypass insert guards as owner and forge structurally matching evidence and terminal rows with true stamps. Retain a sticky B1 HELD. Effective state is HELD. |
| H2 · Retroactive authorization | Record evidence with authorization disabled and try supplying a true stamp. Verify the stored stamp is false. Attempt terminal insertion while disabled and again after enabling fixture authorization. Both fail without an event, consumption or version advance. Fresh authorized evidence may close an active exact epoch that predates activation, including a publication-ineligible epoch. Verify publication eligibility and historical attempt admissibility remain unchanged. |
| H3 · Negative evidence sources | Seed every non-authoritative source in the evidence gap table independently and in combinations, including local CLOSED, B1 CLOSED, EXIT, SELL fill, flatness and terminated epoch. Without authorized synthetic evidence there is no terminal event or effective CLOSED. |
| Authorization withdrawn before insertion | Record evidence with a true database stamp, disable closure authorization, then attempt terminal insertion. It raises and commits no terminal event, consumption or version advance. |
| M1 ? Suppressed terminal | Independently enable assurance publication and synthetic closure, commit an admissible proof, then commit valid closure. Disable closure authorization and verify STALE with `EPISODE_TERMINAL_UNVERIFIED` in the absence of applicable holds. Verify the corresponding no-proof case yields UNQUALIFIED and neither yields POLICY_QUALIFIED. |
| M2 ? Holds beneath CLOSED | Publish an applicable HELD before closure and a new sticky B1 HELD after closure. Verify CLOSED reports synthetic provenance and both unresolved holds. Disable closure authorization and verify effective HELD. Confirm all hold records are unchanged. |
| Authorized path and read checks | Commit one exact authorized synthetic closure. Verify both database stamps and kinds, CLOSED precedence, and singleton terminal identity. Disable authorization and verify CLOSED disappears under the remaining precedence, with history still terminal. Independently falsify each stamp, kind and reference in privileged disposable corruption cases and verify the read fails closed. Induce predicate evaluation errors and verify the inspector surfaces errors. |
| Identity and rotation | Reject wrong position, account, Security, original openedAt, broker, epoch, number, UUID, namespace and environment, including valid references borrowed from another binding. Rotate current identity before insertion and verify rejection. Rotate it after closure and verify the read fails closed while mismatched. |
| Duplication and mutation | Reject blank and duplicate assertion IDs, reused evidence and a second closure with fresh evidence. Reject direct UPDATE, DELETE and TRUNCATE on both relations and assert restrictive FK actions. |
| Head and event integrity | Attempt to skip a shared revision, reset terminal identity, update protected head fields, and delete or truncate protected head and event history. Verify rejection with no committed changes. Independently disable or modify required head/event triggers as privileged fixture setup and verify manifest rejection. |
| Unique-key serialization | Race first-head creation, duplicate assertion keys and concurrent consumption of the same evidence. Park the winning transaction and verify the competing writer fails nonblockingly at serialization, with no partial writes or version advances. |
| Shared compare-and-set | Race attempt, episode hold and closure pairwise with the same expected revision. Include simultaneous closure attempts and first-head creation. Verify only a valid winner advances, the loser requires fresh versions, explicit rollback leaves no gap, attempt-only versions stay contiguous across intervening holds and failures, and terminal state rejects FAILED/REJECTED attempts, episode holds and reopening. Verify account/epoch scope version contracts independently. |
| E1 · Epoch termination | Test both commit orders with the active slot lock, including contention while each winner is parked. Termination first denies closure. Closure first preserves effective CLOSED after later termination with valid read checks. |
| NOWAIT | Force contention at the legacy barrier, account row, broker identity locks, position and FK targets, epoch and active slot, evidence and shared head. Cover advisory and implicit write/key lock sites. Verify full rollback and normal progress of the competing writer. |
| Roles and manifest | Reapply the least-privilege grants script before and after migration. Verify PUBLIC, ordinary runtime and inherited privilege denials for EXECUTE and writes and absence of new inspector grants. Independently alter function body, language or volatility, invoker status, ownership, configuration, ACL, name/signature or overloads, and modify or disable protected guards. Verify manifest rejection. |
| Concurrent B1 publication | Park B1 publication holding its own exposure advisory lock and TrackedPosition `FOR NO KEY UPDATE` lock while closure acquires `FOR KEY SHARE NOWAIT` on that same position and advances. Verify the actual modes and compatible progress, the absence of fixture exposure and B1 generation advisory locks, and no closure-induced modification of B1 records. Preserve B1 and production writer lock behavior. |
| Snapshot and side effects | Synchronize a commit after the inspector statement takes its snapshot and before it finishes. The response derives CLOSED entirely from one snapshot, and a later statement observes the change. Across positive, negative and race cases verify no fixture closure writes to legacy positions, intents, orders, exposure claims or ExternalSignal lifecycle, and no broker transport or SELL authorization. |

[Least-privilege grants](../database/least-privilege-grants.sql) · [Security manifest](../../src/services/database-security-manifest.ts)

## Hermes findings and corrections

| Finding | Proposed correction |
| --- | --- |
| F1 | Restrictive exact B1 episode composite reference. |
| F2 | Frozen epoch/account/Security/number/UUID/namespace/environment reference and current identity validation. |
| F3 | Fixed kind in both rows, unique nonblank assertion and database-owned provenance and time. |
| F4 | Exact terminal-to-evidence composite reference and unique evidence consumption by terminal existence. |
| F5 | Single terminal event per episode, shared compare-and-set and permanent rejection of late episode attempts and holds. |
| F6 | Immutable evidence and terminal rows with BEFORE UPDATE, DELETE and TRUNCATE rejection. |
| A1 | Independent, zero-argument, migrator-owned constant-false SQL predicate with STABLE and SECURITY INVOKER semantics and exactly the approved pinned search path. |
| A2 | Immutable creation-time evidence stamp and freshly gated terminal insert with atomic rejection. |
| A3 | Mandatory snapshot-consistent read-time gate defeats owner trigger-bypass forgery under the production predicate. |
| A4 | Owner-only fixture writes, denied PUBLIC/runtime execution and no SECURITY DEFINER closure writer or new runtime inspector grants. |
| A5 | Manifest checks predicate, effective ACL, name/signature and overload integrity, and trigger definitions and enablement. |
| V1 | Transactional episode head and distinct contiguous attempt history, without sequence gaps on rollback. |
| E1 | Active-slot lock conflicts with termination at insertion. Effective CLOSED survives subsequent epoch termination while the read checks pass. |
| M1 | A suppressed terminal event precludes qualification, with HELD taking precedence over STALE or UNQUALIFIED. |
| M2 | Effective CLOSED reports unresolved applicable holds alongside synthetic provenance. |
| M3 | Closure and B1 publication use compatible position locks and independent advisory lock scopes. |
| M4 | PG16 and PG17 exercise protected head/event integrity, manifest integrity, withdrawn authorization and contention. |

## Deferred production closure

Any future real settlement model requires a separate evidence kind, an independently approved evidence relation, a separate terminal relation and a separate authorization predicate. Keep both synthetic CHECK constraints fixed permanently and preserve the historical fixture interpretation. Real settlement review must establish independently corroborated broker/account and episode identity, exact opening and closing ledgers, closing order and fill identities, deduplication and attribution, exact remaining decimal quantity, disposition of outstanding orders and residual exposure, and evidence freshness and completeness under an approved acquisition contract. Future authorization, HELD clearance, claim release, SELL authorization and TradingView execution each require their own approved authority.

## Remaining architecture questions

- Confirm the exact relation/key lock inventory and acquisition modes for the combined attempt, hold and closure writers, including uniqueness checks and FK trigger paths. Validate them against the two supported PostgreSQL versions without altering production writer ordering.

The lock inventory and its PG16 and PG17 verification are binding implementation acceptance requirements.
