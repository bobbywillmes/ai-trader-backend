# Prospective PAPER assurance architecture errata

Phase 4A Checkpoint 1-R2-B2A-R2 · Accepted for inert B2-B with binding amendments A1 and A2

Hermes accepted the narrowed A1 clarification for inert B2-B with the corrections incorporated here. Checkpoint 1 remains unaccepted and unmerged. This checkpoint changes documentation only. B2 assurance grants no SELL, TradingView execution, claim release, or LIVE authority.

The previously accepted R2 architecture was committed at `eecb7bd9fe7192768e816e54845a5cf4ba4798ec` on `feat/tradingview-trade-signal-routing`, with 116 migrations. The subsequent A1 clarification was the sole uncommitted change when this correction began. Independent B1 acceptance and application of migration 116 to the development database are supplied baseline facts. No database was accessed. The committed C1?C8, D1?D6 and A2 contracts apply with the focused A1 clarification and binding conditions below.

## C1 — Composite assurance fence

A proof attempt freezes the exact episode and epoch, expected publication version, B1 observation identity and version, and `(g0, L0, E0, T)`. Define the following values.

| Value | Meaning |
| --- | --- |
| R | Current B1 raw account generation from `BrokerEvidenceGeneration`, using B1's missing-row semantics. |
| L | Versioned SHA-256 digest computed in PostgreSQL from the current local projection below. |
| E | Current active eligibility epoch ID and database-controlled epoch version, including exact binding checks. |
| T | Immutable expiration, assigned from post-lock database time and bounded by the approved policy and evidence validity. |
| P | B2-C1 reserved processed raw-generation watermark. |
| S | B2-C1 reserved semantic evidence version. |

B2-B requires **`R = g0 AND L = L0 AND E = E0 AND clock_timestamp() < T`**, current policy and assumption set, no applicable unresolved hold or invalidation, and the C3 prerequisite. Require the latest-attempt predicate in C4 and, as the final condition, `b2_publication_authorized()`. Its production body returns false. A newer raw generation invalidates a B2-B proof immediately without any worker. Publication also compares the caller's expected episode and epoch versions and exact B1 observation version to the locked current versions. PostgreSQL computes the digest and evidence predicates and stamps the result.

B2-C1 may replace raw equality with **`P = R AND S = s0`**, where `s0` is the proof's semantic version. The processor must advance P atomically with the committed semantic result for that exact raw generation. Unknown, missing, failed or lagging processing fails closed. Semantic compatibility may preserve S only under a separately approved classifier. The current B1 diagnostic must still satisfy C3 at R. Semantic reuse never waives the local digest, epoch, hold, policy, assumption, expiry or B1 validity checks.

### Local digest projection

Hermes approved one exact function-local JIT exception for
`public.b2_local_digest(integer,integer,integer,timestamp without time zone,uuid)`.
Its ordered `pg_proc.proconfig` is
`["search_path=pg_catalog, public, pg_temp","jit=off"]`. Disabling JIT for
this call keeps compilation overhead from consuming the short fixture proof
lifetime and preserves the caller's JIT setting. The digest remains a
migrator-owned, non-strict SQL STABLE SECURITY INVOKER function returning
`bytea` with its approved body. PUBLIC and runtime roles lack EXECUTE.

Every other applicable application routine outside extensions requires
`["search_path=pg_catalog, public, pg_temp"]`. Readiness retains the
trusted-path audit and checks each exact ordered vector, identifying the sole
exception by its schema-qualified PostgreSQL routine identity. The reviewed
manifest records the full vector alongside the routine signature and body hash.
Both production authorization predicates retain the singleton configuration
and constant-false bodies. The exception grants no runtime inspection or
production qualification or closure authority.

Digest scope is the full internal account and exact episode, including account-wide competing exposures across securities, directly linked legacy rows and the exact configuration dependencies. Resolve account association through direct account IDs and explicit intent, order, position and claim relationships. Contradictory linkage or an ambiguous row plausibly in scope fails closed. No symbol-only attribution. Use the following allowlisted fields and typed projections. Names for future epoch fields describe contracts.

| Source | Included fields |
| --- | --- |
| TradingAccount | `id`, `accountHolderUserId`, `broker`, `environment`, `status`, `brokerAccountId`, `brokerAccountStatus`, `tradingEnabled`, `killSwitchEnabled`, `tradingBlocked`, `maxDeployableNotional`, `baseCurrency`. |
| TradingAccountCredential | `id`, `tradingAccountId`, `authType`, `status`, `keyFingerprint`, `revokedAt`, `verifiedAt`, `encryptionVersion`, the bound configuration revision, and a PostgreSQL-computed SHA-256 of the canonical ordered `apiKeyCiphertext`, `apiSecretCiphertext`, `accessTokenCiphertext` and `refreshTokenCiphertext` tuple with explicit NULLs. |
| Assignment and instrument | `TradingAccountSubscription` ID, account, subscription, routing strategy/security, allocation, enablement switches, sizing type, fixed quantity, maximum position notional and reserved notional. Include referenced Subscription ID, strategy, security and enablement, and Security ID, symbol, asset type and enablement. Include frozen provider asset identity and configuration revision. |
| TrackedPosition | `id`, account, assignment, subscription, security, broker, symbol, side, `qty`, `status`, `openedAt`, `closedAt`, `lifecycleAuthorityAtCreation`, native trailing order/client IDs and status. Include exit-state identity, frozen exit management mode, lifecycle status, and trailing broker/order/client IDs and order status where present. |
| OrderIntent | `id`, account, assignment, subscription ID/key, tracked position, source, symbol, side, order type, time-in-force, `qty`, `notional`, `limitPrice`, `extendedHours`, `clientOrderId`, status, block reason, and frozen linked cycle/dispatch identities. Include immutable linked dispatch and settlement record identities/outcomes that classify possible delivery. |
| BrokerOrder | `id`, account, intent, position, security, broker, provider and client IDs, symbol, side and status, plus typed `qty`, `filled_qty`, provider asset ID and replacement links projected from `rawBrokerJson` where supplied. Missing fields remain explicit nulls and malformed or conflicting evidence fails closed when needed for a decision. These are local records. |
| BrokerActivity | `id`, provider `activityId`, `tradingAccountId`, broker/mode, `orderIntentId`, `orderId`, `brokerOrderRecordId`, `trackedPositionId`, `activityType`, `side`, exact persisted `qty`, `cumQty`, `leavesQty`, `symbol`, Security IDs from exact order/position links, and `transactionTime`. No Security ID is inferred from symbol alone. |
| EntryExposureClaim | `id`, account, security, intent, position, owner key, status, acquired/released times and release reason. Include exact dispatch, release and settlement event IDs and lifecycle outcomes used by the predicates. |
| Eligibility | Current epoch ID, version, lifecycle state and immutable binding from C5, including configuration revision. Include terminal epoch event identity where present. |

Use a version-tagged typed encoding with fixed field order and explicit nulls, separate empty collections from absent values, and sort row collections by stable primary keys and event version/ID. Normalize finite numbers without tolerance or lossy rounding. Encode existing binary64 fields exactly with a fixed byte order and canonical zero, provider decimals as exact normalized decimals, Prisma UTC timestamp-without-time-zone values as microseconds from the timestamp-without-time-zone UTC epoch using zone-free arithmetic, and timestamptz values as UTC epoch microseconds, and opaque IDs as exact bytes. Reject nonfinite or unencodable values. Use fixed encoding for booleans and UTF-8 strings with lengths, independent of collation, locale, timezone, JSON object order and session float settings. Domain-separate the digest by projection version and episode identity. A projection change requires a new proof. Exclude `lastSyncedAt`, generic refresh timestamps, price and P&L marks, display metadata, credential use counters/times, raw ciphertext outside its internal digest and raw payloads other than named typed projections. Excluding position sync time from L leaves C3's independent sample check intact.

The [credential service](../../src/services/trading-account-credential.service.ts) upserts the same row, fingerprints the API key ID, encrypts with fresh random IVs and clears verification on replacement. The [verification service](../../src/services/trading-account-credential-verification.service.ts) writes the application clock time to the persisted `verifiedAt` field. Its effect on L is governed by L5. Inspector output omits ciphertext, secrets, the key fingerprint and the component digest.

A direct SQL change followed by exact restoration of `TradingAccount.brokerAccountId` or projected `TradingAccountCredential` fields can return L to L0. R and E can remain unchanged. A current-value digest cannot detect a transition after every input returns to its previous value. B2-B accepts this limitation only because production qualification remains impossible. Exact restoration of an assignment's non-identity fields can also restore L.

BrokerActivity joins the account-wide insertion and attribution scope. A fill can change L before aggregate position sync. Encode persisted quantities at their stored precision and apply the same ordering and explicit NULLs as for other relations.

### Snapshot and serialization

The read-only inspector uses one SQL statement and one MVCC snapshot. Use inlined evidence SQL or STABLE helpers, with one materialized top-level `clock_timestamp()` cutoff passed to helpers. The helpers do not resample time or take a new snapshot.

In an isolated READ COMMITTED fixture transaction, acquire the legacy relation barrier in fixed order with `LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE NOWAIT` before taking account, broker identity and exposure locks. Cover the legacy projection and C6 source relations, including BrokerActivity and its attribution links, account/credential/assignment/Subscription/Security, positions, intents, orders, claims/events, permissions, resolutions, consumptions and opportunities. Exclude B1 evidence tables from the relation barrier.

Preserve required parent locks and the existing account/security, exposure, position, intent and claim, dependent evidence, then B1 generation order. Take subsequent fixture row locks with the appropriate NOWAIT mode, including account-row `FOR NO KEY UPDATE NOWAIT` or stronger where required before exposure locks. Use `pg_try_advisory_xact_lock` for every fixture advisory lock. Pre-lock required foreign-key target rows using `FOR KEY SHARE NOWAIT` before inserts or reuse a suitable lock already held. Cover locks taken implicitly by writes and triggers in the fixture lock plan so they cannot wait. Order peers and broker-identity locks deterministically and never enter holding a B1 generation lock. Serialize B2 writes by account/epoch and episode.

Never wait for another lock while holding the barrier. Any nonblocking acquisition failure rolls back the entire fixture transaction, with retry only from the beginning of a new transaction when appropriate. Keep bounded `SET LOCAL lock_timeout` as a backstop only. Leave `deadlock_timeout` and production-path lock ordering untouched. This tests fixture serialization only. Production account-wide serialization remains a separate dependency.

After successful locking, re-read all predicates in fresh queries and sample database time. Future final authorization transactions must independently rederive the predicates and resample time after any subsequent lock wait. A local digest cannot observe broker-side changes after evidence was read.

## C2. Database privilege separation

The [existing grants script](../database/least-privilege-grants.sql) broadly grants public-table DML and matching default privileges. Future B2-B migrations keep B2 tables in `public`. The creating migration enumerates actual ACL entries and self-revokes privileges on protected tables and relevant sequences from all non-owner grantees, including PUBLIC, removing delegated grant chains where applicable. Grant only approved reads. Do not hard-code the runtime role name in the migration. Add a catalog-driven trailing re-revoke block to the existing grants script after blanket grants. It must work when B2 tables do not yet exist and must not restore prohibited table or sequence access. Protected objects fail closed immediately after migration. Revoke PUBLIC EXECUTE per protected function and deny ordinary runtime publication EXECUTE. Leave global default function privileges unchanged.

| Identity | Privileges |
| --- | --- |
| Migrator | Owns objects and installs controls. Operations provisions dedicated roles and memberships because the migrator lacks CREATEROLE. |
| Acquisition | Later trusted ingestion and necessary reads only. No assurance publication or ownership. Inactive in B2-B. |
| Publisher | Later approved trusted input reads and validated publication operations only. No direct proof DML or acquisition writers. Inactive in B2-B. |
| Ordinary runtime | Existing unrelated access and approved scoped B2 inspector access. B1 tables remain writable by runtime and are not trusted assurance inputs. No B2 modifications, fixture authorization or publication EXECUTE. |
| Consumer | Approved scoped read access only. Execution requires separate authority. |
| Fixture roles | Isolated fake-input setup and testing only, with no production activation or membership. |

Prefer invoker functions. If a definer is necessary, require justified least-privilege non-login ownership, qualified references, fixed trusted `search_path` with `pg_temp` last, and no writable schema in resolution. Extend the [security manifest](../../src/services/database-security-manifest.ts) for table/function/default ACLs, effective membership and inheritance, ownership, search paths and the production denial function body hash. Test actual restricted connections, DML, EXECUTE, defaults, ownership, trigger bypass, replication-role changes and schema/temp-object shadowing on fresh, upgraded and re-granted databases. Production publication denial is the operative assurance boundary. No grants change belongs to this errata.

## C3 — Required B1 diagnostic

Use the latest `PositionQuantityObservation` by version for the exact `PositionQuantityDiagnostic` episode. Match position ID, internal account, Security, openedAt, broker, PAPER environment and broker namespace, plus the acquisition's broker account number against the epoch binding. Require contract version 4, state UNVERIFIED, generation R, and the immutable attempt, terminal, sample and corroborating predecessor/fact references. Require an unfiltered applicable exhausted traversal, no superseding observation or covering acquisition, and no outstanding contradiction in the bound account scope. At R, check all durable evidence visible in the same snapshot for the exact internal account and epoch namespace/environment. Do not apply a discretionary time cutoff. Refuse if any of these existence predicates is true.

- A generation row through R has reason `ACTIVITY_DISAPPEARED` or `INCONSISTENT`.
- Any page in the account's relevant evidence scope is rejected, regardless of whether its attempt is applicable to the candidate episode. A terminal `INCONSISTENT` outcome in scope also blocks.
- An activity ID in the bound broker scope has multiple distinct `b1_normalized_fact` versions. Unnormalizable applicable evidence fails closed.
- The latest observation by version for any scoped episode is HELD, including historical contract versions.
- An acquisition in the account and namespace/environment has a broker account identity inconsistent with the epoch. Search before filtering to the expected account number.

Ambiguous attribution fails closed. These checks establish exclusions only and perform no semantic reconciliation or clearance.

Require non-null corroborated attributable and aggregate quantities equal by exact numeric comparison. The diagnostic must retain its current attribution and exact B1 sample match and satisfy an approved positive max age using its observedAt and database time. An observation in the future, missing scope, missing coverage, stale sample, prior contract, HELD or CLOSED blocks qualification. UNVERIFIED remains diagnostic and establishes no broker-complete ownership. Sticky historical version-3 HELDs remain blockers pending a separately approved append-only correction procedure. Future raw generation, independently changed local digest fields or stale B1 sample evidence disable the proof at read time. A fresh same-episode observation cannot substitute for the proof's exact observation in B2-B, even if the generation remains equal.

See the [B1 design](broker-evidence-b1.md), [inspector and publication](../../src/services/broker-evidence-observation.service.ts), and [v4 diagnostic trigger](../../prisma/migrations/20261204150000_broker_evidence_opening_fill_coverage/migration.sql).

## C4. Latest-attempt state and database enforcement

Keep immutable attempts and append-only hold, invalidation and terminal events. Attempts bind the immutable policy version/digest, assumption set, exact epoch/version, C1 fence and B1 contract/evidence references. Historical admissibility means the attempt passed the database's publication checks and authorization when recorded. An inert candidate does not count. Track whether an admissible qualifying proof ever existed separately from selecting exactly the latest committed attempt by highest episode version, regardless of its outcome. Evaluate current usability only for that attempt.

| Priority | Effective state | Predicate |
| --- | --- | --- |
| 1 | CLOSED | Validated exact B2 terminal closure event. |
| 2 | HELD | Applicable unresolved account, epoch or episode hold, including known sticky B1 holds. |
| 3 | UNQUALIFIED | No admissible qualifying proof has ever existed. |
| 4 | STALE | A historically admissible proof exists and the latest attempt is unusable. A newer failed, rejected or otherwise inadmissible attempt returns `SUPERSEDED_BY_LATER_ATTEMPT`. Otherwise report the current fence, expiration, B1, identity, policy, assumption, invalidation or authorization failure. |
| 5 | POLICY_QUALIFIED | Latest attempt is admissible and passes all current predicates, including the final authorization function. |

A committed failed or rejected attempt advances the version and supersedes every earlier proof. An insertion rejected for violating a database invariant commits no attempt and advances no version. No fallback. Never persist STALE. Expiration is `db_now >= T`. Use post-lock `clock_timestamp()` in locked flows.

Hermes confirmed the insertion-time boundary. The final database-clock check follows required locking, local digest computation and evidence validation. An INSERT that passes before T can commit after T with its immutable historical stamp and both contiguous versions intact. An otherwise valid latest attempt inspected at or after T is immediately `STALE / EXPIRED`. The owner-only inspector uses one READ COMMITTED statement snapshot and one materialized database-clock cutoff evaluated within that statement.

Future consumers must use the effective state at a fresh database cutoff. Historical admissibility records that insertion passed the publication checks. Current qualification requires the latest committed attempt, current R/L/E/T and evidence validity, current database authorization, and absence of applicable blocking holds, invalidations or disqualifying terminal state.

The fixture holds the account, canonical broker identity, exposure, epoch, active slot and episode-head locks through transaction end. The attempt uses `FOR KEY SHARE` on the active slot because termination takes `FOR UPDATE` on that exact tuple before deleting it. The episode head is protected by `FOR UPDATE`. Termination and scope invalidation also share the fixture identity transaction lock. These dependencies preserve the existing acquisition order and B1 lock caps.

Future migrations install BEFORE triggers on B2 tables. Under the prescribed locks, the triggers enforce expected-version compare-and-set, contiguous versions beginning at 1, raw-generation equality, PostgreSQL-computed digest, B1 and current epoch binding checks for qualifying candidates, validated terminal closure, append-only history and database stamps for evidence times and expiry. Unique episode/version and terminal event keys backstop triggers. Reject forbidden updates/deletes, reopening and further publication or holds after closure. All writers face the same rules. Fixture entrypoints only supply inputs and transaction setup.

Install the STABLE, always schema-qualified `b2_publication_authorized()` with a constant false production body, pinned by body hash in the security manifest. Require it as the final authorization decision at publication and in the effective-state read. Triggers overwrite caller-supplied admissibility. An otherwise valid owner-inserted inert candidate on a production-shaped database is stamped inadmissible and yields UNQUALIFIED in the absence of a higher-precedence state. It does not create historical proof existence and cannot yield STALE on its own. Only a disposable fixture harness may replace the function for positive tests. No runtime input or production configuration flag enables it. Unrestricted DDL owners are outside the runtime trust boundary. The manifest must detect replacement of the function.

Closure requires validated exact episode-bound B2 closure evidence. Fixtures may exercise this with test evidence. B1 CLOSED and local position status cannot close B2. Closure grants no claim release and cannot reopen. A distinct episode requires distinct identity and evidence.

## C5 — Broker and credential identity

An immutable eligibility epoch binds provider account number and provider account UUID, internal TradingAccount ID, broker namespace, PAPER environment and normalized approved PAPER endpoint, credential row ID and fingerprint, configuration revision, approved assignment ID and exact strategy/subscription, canonical Security ID and provider asset ID. Reference the exact independently attested mapping. Both identifiers must be non-empty and independently corroborated as a pair for the exact credential and broker environment. A UUID must parse and be non-nil. Reject whitespace-only identifiers, ambiguous values and mismatched pairs. Preserve the provider's documented account-number semantics. The verification service stores **the account number** in `TradingAccount.brokerAccountId`. A masked number or the internal ID cannot substitute for either identifier. See [credential verification](../../src/services/trading-account-credential-verification.service.ts) and [endpoint resolution](../../src/services/alpaca-config-resolver.service.ts).

Enforce a one-to-one mapping between number and UUID within the canonical provider/environment/namespace. Detect duplicates by either identifier across internal account records, including inactive aliases or different credentials. Lock canonical number and UUID keys in deterministic order, and use active uniqueness for each of those keys and for internal account ID. Where history is append-only, enforce uniqueness on a guarded active projection changed atomically with the epoch event. Endpoint aliases, credential replacement and a separate internal account do not partition broker identity. If equivalence or duplicate status cannot be established, deny eligibility. Service-managed replacement changes the ciphertext digest under L5. Verification without replacement can restore L when all projected values return to their originals. Direct SQL changes to projected broker account or credential fields invalidate L while their values differ. Exact restoration may restore L. Assignment, Subscription, Security and provider-asset identity changes invalidate L while the values differ. Exact restoration can restore the prior L, so the transient difference alone does not permanently invalidate the earlier proof. Current usability still requires every other fence predicate. Ordinary non-identity restoration has the same D1 limitation. Monotonic transition tracking remains deferred. B2-B authorizes no new triggers, columns, foreign keys or write restrictions on TradingAccount or TradingAccountCredential. The PAPER endpoint comes from environment-specific configuration, not a mutable database field. Bind its expected identity as a fixture value. L hashes that bound value and cannot observe endpoint changes outside PostgreSQL. Later production consumers must check the actual resolved endpoint and configuration revision.

Existing configuration is insufficient to establish trusted dual identity, configuration continuity and provider asset mapping. B2-B supports those fields as immutable fixture bindings only. Production needs the independently approved evidence contract before epoch creation or qualification.

### A1. Accepted identity-fencing clarification for inert B2-B

Hermes accepted this clarification for inert B2-B only. It is a binding prerequisite for implementation.

Preserve service-managed credential replacement and apply the persisted-value verification rule in L5 under C1 and C5. Direct SQL restoration of the account number or projected credential fields can restore L, including when change and restoration occur within one transaction.

Preserve existing TradingAccount and credential write behavior. Add no foreign keys, triggers, columns, or write restrictions to those tables. The B2-B migration must install the schema-qualified STABLE `public.b2_publication_authorized()` with a constant-false body and require it when stamping publication admissibility and as the final qualification condition. In a production-shaped database, `POLICY_QUALIFIED` remains impossible regardless of the current L, B1 generation, or forged evidence. Independently reviewed monotonic broker-identity transition tracking or write isolation is required before production assurance can be enabled.

## C6. Virgin-account fixture epoch creation

Under the C1 fixture barrier and account/identity/exposure lock order, the BEFORE epoch trigger requires an exact PAPER binding and rejects the epoch if any row in the following relations links to the account, regardless of terminality, age or release.

- `OrderIntent`, `BrokerOrder`, `TrackedPosition`, `BrokerActivity`, `EntryExposureClaim`.
- `ExternalSignalBrokerSendPermission`, `ExternalSignalBrokerSendResolution`, `ExternalSignalBrokerDispatchConsumption`, `MarketPolicyBrokerDispatchConsumption`.
- `OrderIntentBrokerPostOpportunity`.

Use direct account association and exact relationship traversal through intents, orders, positions and claims, including frozen dispatch and opportunity references. Conflicting associations fail closed. Never infer ownership from symbol. Any nonterminal row with a NULL trading-account association blocks every fixture epoch. Apply the NULL check to direct account columns where present and to the resolved relational account for dependent rows without a direct account column. An unproved or ambiguous association also blocks. Treat unknown terminality as nonterminal. For rows without intrinsic lifecycle status, require affirmative linked evidence of terminality before allowing an unscoped row.

Reject duplicate broker mappings and existing active epochs for the internal account or either canonical broker identifier under the canonical locks and enforce active uniqueness. This deliberately excludes previously used local accounts, including those with only terminal history. No historical settlement, re-attribution or claim recovery. An empty local result does not prove broker emptiness. No production epoch can qualify before later approved broker identity and inventory contracts.

See the [schema](../../prisma/schema.prisma), [entry lifecycle statuses](../../src/services/entry-lifecycle-status.service.ts), [broker order statuses](../../src/services/broker-order-lifecycle-status.service.ts) and [TradingView dispatch design](tradingview-paper-execution-authority.md).

## C7 — Operator intent

SYSTEM_OWNER approval is audited requested intent. Runtime-written approval is not independent evidence authentication. It cannot clear HELD, publish POLICY_QUALIFIED, rewrite broker evidence, override identity or quantity mismatch or authorize a SELL. A future independently permissioned publisher must bind approval to the exact scope and versions and validate evidence and provenance, policy, assumptions, identity, quantities and expiry. B2-B adds no clearance path, including fixture clearance or stub tables. Holds and invalidations remain inspectable.

## C8 — Coverage and freshness decision deferred

B1 v4 requires acquisition `until >= greatest(openedAt, coalesce(closedAt, lastSyncedAt))` and terminal `endedAt` at or after that same sample instant. Quantity corroboration requires an exhausted predecessor with the same normalized filters, after/until and exact account, broker account, namespace and environment, with the accepted empty-terminal-page evidence. Opening BUY and fills must satisfy the v4 corroboration and exact bounds checks. The inspector also checks the exact published sample, including `lastSyncedAt`.

[Routine position sync](../../src/services/position-tracking.service.ts) advances `lastSyncedAt` even when economic exposure is unchanged. A refresh can move the sample beyond either acquisition bound, or make a published sample stale. Sliding the window to catch up can prevent an older scan from satisfying the identical-bounds predecessor rule. Repeating full-history traversals consumes page requests, storage and processing time, including during backlog. A distinct exhausted scan may record an already seen absence again and advance R. This can invalidate an otherwise unchanged candidate proof while leaving the contradiction unresolved.

B2-C1 must independently qualify a coverage strategy, including whether provider-supported future-bounded acquisition windows are valid or a separately designed prospective coverage rule is required. Neither direction is selected here. No arbitrary margin or bypass of B1 comparisons. Product-owner approval is required for acquisition cadence, maximum age, scan duration/page budget, clock skew, overlap, deep-rescan horizon and coverage, outage handling, backlog limits and recovery, attestation lifetime, and the eventual final read-to-send budget. Production qualification also needs approved closure, identity and provenance contracts and a concurrency design for all production writers.

## B2-B implementation boundary

| Allowed | Excluded |
| --- | --- |
| B2-only additive enums and persistence, immutable policies, epoch and proof attempts, append-only hold/invalidation/terminal history, composite identities and episode references. | Semantic classifier, reuse or processing, production acquisition or scheduling, provenance ingestion writers, broker order and aggregate-position observation tables. |
| Expected-version and raw-generation fences, database-computed L, derived SQL effective state, terminal controls. | Effective HELD clearance, real PAPER qualification, legacy M1 claim recovery, SELL authorization, executable TradingView sender, any LIVE behavior change. |
| Privilege revocations and grant-script compatibility, security manifest updates, isolated test-only publication and scoped read-only inspector. | Production acquisition/publisher activation, authority inferred from approvals, changes to B1 coverage semantics. |

Production POLICY_QUALIFIED must remain impossible. The inspector carries no authority. No B2-B code, schema, grants or tests are introduced by this errata.

## Binding B2-B implementation conditions

- **L1**. Declare `b2_publication_authorized()` STABLE and always schema-qualify references. Keep it out of CHECK constraints, indexes, generated columns and materialized views.
- **L2**. Stamp admissibility in BEFORE triggers and overwrite caller values. An owner-inserted inert candidate on a production-shaped database yields UNQUALIFIED when no higher-precedence state applies.
- **L3**. Revoke migration-time privileges from all non-owner grantees on protected tables and relevant sequences. Protection applies immediately after migration. The catalog-driven trailing grants-script block must also work before any B2 tables exist.
- **L4**. Any rejected B1 page in the account's relevant evidence scope blocks qualification, independent of the candidate episode's traversal.
- **L5**. L hashes the exact persisted credential projection, including status, `verifiedAt` (`TIMESTAMP(3)`), encryption version and the PostgreSQL-computed ciphertext digest. Verification invalidates L only when a persisted projected value changes. After replacement, verification moves the credential from NEEDS_VERIFICATION with a NULL `verifiedAt` to ACTIVE with a non-NULL `verifiedAt`. Fresh random-IV encryption changes the ciphertext digest on replacement even with the same key ID and secret. Re-verifying an unchanged ACTIVE credential can preserve L when the projected values are identical. Same-millisecond verification and verification-only identity restoration are accepted inert B2-B limitations. B2-B preserves the existing credential replacement and verification services. Before production assurance activation, every successful committed verification event must be observable through separately approved identity and verification revisions.
- **L6**. Stamp historical admissibility once at insertion and keep it immutable. A future change to `public.b2_publication_authorized()` may affect current authorization only. It cannot make a persisted inert attempt admissible or turn a pre-activation epoch into qualified evidence. Future activation requires new epochs and proofs.
- **L7**. Document and test exact restoration of the account number and projected credential fields, including same-transaction restoration. B2-B adds no monotonic legacy identity tracking, new legacy-table triggers or identity-related privilege changes. Production authorization remains constant false.

## Future deterministic acceptance matrix

Run each case on PG16 and PG17 using isolated fixtures. Concurrency cases use independent sessions with explicit lock barriers and verify persisted outcomes after commit. For time tests use database-relative deadlines and observe the database clock crossing the boundary instead of relying on application sleeps or clocks. All broker evidence is fake-provider evidence unless covered by a separately approved integration test.

| Correction | Test and expected result |
| --- | --- |
| C5 | Reject blank or malformed IDs, duplicate numbers, duplicate UUIDs, mismatched pairs and concurrent alias epoch creation. Different credentials or internal IDs do not permit a second epoch. |
| A1, C1, C5 | Characterize the accepted direct-SQL restoration limitation. Test the account number and projected credential fields independently, with change and exact restoration across separate transactions and within one transaction. Confirm L differs while values differ and may equal L0 after restoration. In a disposable positive-authorization fixture, demonstrate that restoration can make the historical proof usable again when every other prerequisite still holds. In a production-shaped database, verify that `POLICY_QUALIFIED` remains impossible before the change, during the change and after restoration. |
| A1, C1, C3 | As a B1 generation positive control, run a legitimate B1 fixture acquisition while the broker identity differs. Confirm that R advances and the old proof remains STALE after identity restoration. |
| C1, C5 | Change assignment, Subscription, Security and provider-asset identity values and verify L differs while changed. Restore the exact original values and verify the prior L can return. Retain the separate D1 service-managed credential and non-identity restoration tests. |
| C6 | Seed each C6 relation independently, including terminal and released history, consumed send evidence and unattributed nonterminal NULL-account legacy rows. Each denies creation. Include exact indirect associations, conflicting links and a symbol-only negative control. Race insertion with the epoch guard and verify serialization. Empty local data permits only a fixture epoch. |
| C1 | Advance B1 generation directly through legitimate fixture evidence without running a worker. Proof is STALE immediately. Race B1 publication with fixture proof publication and check expected versions. |
| C1, C8 | Change quantity, order state/quantity, reservation/claim state or account state with R fixed. L changes and proof is STALE. Equivalent encodings and row order yield the same L. An isolated lastSyncedAt update leaves L equal but may independently fail C3. |
| C1, C4 | Verify expiry at and after T without a writer. Start a writer before T, hold it behind a lock past T, then confirm post-lock refusal. |
| C4 | Race epoch closure, proof publication and hold insertion in separate sessions. Check ordered versions, expected-version rejection and CLOSED/HELD precedence. Reject terminal reopen and late proof. B1/local closure alone produces no B2 closure or claim release. |
| C3, C8 | Reject missing, stale, superseded, old-contract, HELD, CLOSED, mismatched, uncorroborated or unequal B1 evidence. Preserve sticky v3 HELD. Exercise same-bounds predecessor, advanced sample and repeated disappearance generation. Independently test each account-wide contradiction predicate, including a rejected page on another episode's acquisition and a mismatching broker account number. |
| C2, C7 | Attempt forged proofs, runtime-written owner approval, direct DML, EXECUTE, assumed/inherited role escalation, owner/trigger bypass and definer shadowing. None enables assurance. Verify acquisition/publisher separation and compare fixture roles against production ACLs. |
| C2 | Fresh and upgraded provisioning, creation of new objects under actual default privileges, and re-running the grants script preserve protected ACLs. Verify manifest detects effective privilege and unsafe search-path drift. |
| Boundary | Run existing B1, legacy PAPER/LIVE and TradingView regression cases. No production qualification or fixture entrypoint and no claims release, order send or authority change. |
| D1, A1 | Use the real replacement and verification services with a fake broker provider and pin the application clock to the same millisecond. Start with a usable fixture proof for identity A. Replace the secret under the same API key ID and credential row, then repeat with the identical secret. Require each replacement to change the ciphertext digest and L. After the replacement-and-verification A → B → A round trip, require final ciphertext digest and L to differ from their original values and the original proof to remain STALE. Independently verify an unchanged ACTIVE credential twice at the same millisecond and characterize verification-only A → B → A restoration. Identical persisted projections can restore or preserve L and proof usability when every other predicate holds. Verify at T and reverify at T+1 ms to confirm that the persisted change invalidates the proof. Verify that the inspector omits secrets, ciphertext and the component digest. Separately disable and restore identical assignment values and verify that L can return to its former value. |
| D2 | Publish usable v1, then commit failed v2. Repeat with a rejected v2. Both return STALE / SUPERSEDED_BY_LATER_ATTEMPT. Test fence-stale v1 without v2 and UNQUALIFIED without any admissible proof. Reject duplicate and skipped versions. Race publication with epoch invalidation in both commit orders and verify no improper qualification. |
| D3 | Direct runtime SQL publication fails. With triggers enabled in a migration-only production-shaped database, an otherwise valid owner-inserted inert candidate with no higher-precedence state yields UNQUALIFIED. Verify equivalent trigger enforcement across writers. Replace the denial function in a disposable negative fixture and require manifest failure. Positive authorization exists exclusively in disposable fixtures. |
| D4 | For every C6 relation, test a linked terminal and nonterminal row where applicable, and test terminal linked history even when all exposure is released. Test unattributed nonterminal NULL-account rows against multiple fixture accounts, duplicate account identities and concurrent fixture epoch creation. Create the epoch before seeding any episode used for later proof tests. |
| D5 | Insert a relevant fill, change its quantity, and add or change exact links independently while keeping R and the position unchanged. Each changes L. Reverse input row order and change TimeZone, extra_float_digits and available locale/session settings with equivalent data, and verify identical L. |
| D6 | Pause a real production-path writer after its normal lock acquisition and exercise fixture conflicts at both the relation barrier and a subsequent lock. Keep the writer paused until the fixture reports a nonblocking failure and rolls back. Then let the writer complete and commit in its normal lock order. Verify no partial epoch or proof persists. Use explicit synchronization instead of timeout or deadlock-victim assumptions. |
| Snapshot | Commit a concurrent change between the inspector's statement start and completion using explicit barriers. The response uses only one evidence snapshot and cutoff. The next statement observes the committed change. |

## Deferred dependencies and Hermes review

B2-B excludes production account-wide serialization, semantic P/S classification, trusted provider identity and inventory acquisition, HELD clearance, the B1 trusted-writer cutover, and production acquisition and publisher roles. B2-C1 owns freshness, cadence, overlap, coverage and monotonic tracking of restored assignment and instrument identities and non-identity values. Post-send settlement and production closure provenance, M1 recovery, SELL and protective-exit authority, and TradingView dispatch require separate approval.

The fixture relation barrier can conflict with existing writer lock sequences. A2 resolves fixture contention through nonblocking acquisition and full rollback while leaving production serialization open. Trusted evidence remains unavailable for production assurance and the migration-installed denial is mandatory. Hermes accepted the focused A1 clarification for inert B2-B with the corrections recorded here. B2-B implementation may resume from the corrected documentation commit. Checkpoint 1 remains unaccepted and unmerged. TradingView execution remains prohibited.

### Future production broker-identity prerequisite

Before production assurance activation, both `TradingAccount` and `TradingAccountCredential` require independently reviewed, database-maintained monotonic identity revisions or equivalent reviewed write isolation. One candidate is a bigint revision per row maintained by a BEFORE UPDATE trigger. The trigger would increment the revision for identity-bearing changes detected with `IS DISTINCT FROM` and prevent caller-controlled revision changes. Bind the revisions into the eligibility epoch and L. Preserve legitimate Prisma upserts and PAPER and LIVE verification workflows. This design is deferred beyond B2-B.

Independently qualify same-value and changed-value verification, credential replacement and upserts, PAPER and LIVE compatibility, rejection of direct revision writes, resistance to trigger bypass, and lock ordering. Verify that production eligibility epochs can be created only after the revision contract is active. Pre-activation epochs and proofs are ineligible as qualified evidence.

Before production activation, a database-maintained verification-event revision must record every successful committed verification event, including when all projected values are unchanged. The future assurance fence must incorporate that revision. Replace or strengthen the verification service's `updatedAt` concurrency check with a reliable database-maintained revision. Independently qualify PAPER and LIVE verification, credential replacement, concurrent requests and lock ordering. This mechanism is deferred beyond B2-B.
