# TradingView M2.1A.1 durable pending ownership foundation

Review candidate against branch `feat/tradingview-trade-signal-routing`, baseline
`d6c65e81273326cae55ffb467497950b5b062ac9`, migration 117.
The [M1-R1 B1 contract](tradingview-executable-entry-exit-m1-r1.md#b1--pending-ownership-before-marked-position-observation)
defines the ownership lifecycle. Migration 118 is an additive, inert checkpoint.
Hermes ACCEPTED M2.1A.1 with three nonblocking findings. R1 addresses F1
(candidate uniqueness and historical episode admissibility), F2 (blank broker
identity references), and F3 (canonical migration bytes) before commit.

## Database contract

`TrackedPositionOwnership` has one row per local position ID. Its composite
episode reference preserves the original position ID, account, Security,
openedAt and broker. The account/environment reference requires PAPER; the broker
check requires Alpaca. The existing account broker enum has only ALPACA.
The candidate claim reference includes the same account, Security and exact
OrderIntent. The obligation reference requires that exact marked order. An insert
guard checks the immutable marked cycle identity, BUY intent, and held claim.
An incompatible position attachment is admissible only as conflict. An existing
exit snapshot requires conflict and is preserved. No fallback attribution is made.

R1 adopts the Product Owner's single-current-PENDING-per-candidate design.
The partial unique index on `candidateOrderIntentId` applies only to
`PENDING_MARKED_ORIGIN`. Initial pending evidence requires an exact episode
currently `open` or `closing`, no `closedAt`, and finite persisted `openedAt`
and opening OrderIntent `createdAt` timestamps with `openedAt >= createdAt`.
An unattached held claim cannot make a closed or earlier episode admissible.
A claim attached to a different position can support conflict evidence only.
The database does not infer an opening time from observation timestamps.

A competing PENDING insert fails atomically with unique violation, including
under concurrent transactions. The permitted PENDING-to-conflict transition
releases the partial-index reservation while retaining the immutable original
episode and history. Multiple conflict overlays for one candidate are allowed.
Closing a position alone does not release its pending reservation. A future
coordinator must re-read existing candidate evidence under the reviewed graph
locks and record competing episodes as conflict, including advancing any
contradicted pending head. A uniqueness refusal must be handled after rolling
back the failed statement or transaction. It is not proof of verified origin.
No first-writer-wins verification is introduced.

The first observation has a unique local UUID, original observation time and an
immutable evidence object. The optional quantity observation version references
the exact position's immutable existing B1 observation. Local observation time
can precede creation of the local episode. Account number, account UUID and
provider asset UUID are individually nullable. A supplied identity requires a
nonblank evidence reference in the frozen identity evidence object. The writer
must supply independently verified provenance. The schema never fills missing
values from local IDs, symbol, masked account number or another identity.
All four nonblank checks use the explicitly enumerated Unicode White_Space
characters (ASCII space, tab, LF, VT, FF, CR and Unicode whitespace through
U+3000). Only whitespace-only strings are rejected; supplied opaque text is
stored verbatim. SQL NULL retains its optional-identity semantics.
These fields retain the observation's claims and references; independent identity
and fill proof will be adjudicated in a later checkpoint. A candidate is a hold
reason even when every identifier matches.

| Starting state | Requested state | Migration 118 |
| --- | --- | --- |
| No record | PENDING_MARKED_ORIGIN | Owner fixture insert, exact held marked candidate, admissible episode, no other pending candidate, no exit snapshot |
| No record | OWNERSHIP_CONFLICT | Owner fixture insert, exact held marked candidate, conflicting observation |
| PENDING_MARKED_ORIGIN | OWNERSHIP_CONFLICT | Owner fixture update, new transition evidence, unchanged original fields |
| Any | VERIFIED_MARKED_ORIGIN | Denied |
| Any | TERMINAL_WITH_EVIDENCE | Denied |
| OWNERSHIP_CONFLICT, VERIFIED_MARKED_ORIGIN or TERMINAL_WITH_EVIDENCE | Any update | Denied |
| Any | DELETE, TRUNCATE or identity rewrite | Denied |

The head starts at version 1. A BEFORE trigger stamps the database clock and
increments the version on the permitted edge; callers submit the current
version and should predicate updates on it. The AFTER trigger writes the exact
prior state, next state, version, candidate, evidence and clock to
`TrackedPositionOwnershipTransition`. Its BEFORE guard requires the current
head and the preceding history row. Its primary key prevents duplicate
versions; UPDATE, DELETE and TRUNCATE are denied. An error inserting history
rolls back the head statement and any surrounding transaction that is rolled back.
The verified-opening partial unique index on history reserves a candidate
OrderIntent for its lifetime even after a future terminal transition.
The production guards admit neither resolution state. Resolved order/fill
links, evidence ranges and independent disposition proof require the later
accepted evidence schema and atomic linker. Existing observations are never
backfilled by this migration.

## Lock ordering and writer integration

Review used the direct writer inventory
[`position-lifecycle-mutation-inventory.ts`](../../src/architecture/position-lifecycle-mutation-inventory.ts),
the accepted C1.1–C1.7 findings in M1-R1, and the
[canonical marked graph order, section 6.5](tradingview-c3b2-final-dispatch-transaction.md#65-the-order-with-modes-r4)
and its corrected sequence in section 12.2.
The repository contains these underlying inventories and lock-order contracts.
A separate M2.1A Task 1 report was unavailable in the checked-in tree.
No new function locks an exposure key, takes a marked-graph row lock, advances a
fence, updates a claim or mutates a position/exit snapshot. The insert guard
reads candidate and exit-state evidence using ordinary SELECTs. The new tables
are owner-write-only during this checkpoint.

PostgreSQL foreign-key checks do take key-share locks on referenced rows. They
are a transaction dependency even though the new application triggers take no
explicit earlier locks. Parent key changes/deletion are restricted after an
ownership row exists. The two additional unique indexes are on existing account
and claim identities. There are no new triggers on legacy parent tables other
than PostgreSQL's referential integrity triggers. History only references the
ownership head, already held by the advancing statement. Updates that preserve
all foreign-key fields do not introduce a new graph lookup. The history write is
last in the ownership transaction.

M2.1A.2 must enter through one coordinator before any position or exit-state
row mutation. The polling coordinator must discover a candidate read-only,
acquire the appropriate earlier catalog and exposure locks, and re-read the
active position, held claim, and origin. For the marked branch, it must acquire
all required marked graph locks in canonical order. Take rollout serialization
and state, the source/binding/revision and source/account cycle, catalog and
authorization identity, exposure, intent, claim and dependent graph evidence
in their established relative order. Pre-lock every FK target in the strongest required mode
before inserting ownership. If the initial poll has already entered the legacy
position-before-intent path, end that transaction and retry via the marked
coordinator before committing an observation that could confer fallback
authority. Do not acquire an earlier graph lock from an exit-state or position
trigger. For a new marked observation the observation and pending head commit
together with no final exit snapshot. For an existing incompatible episode
the conflict overlay and observation commit together, preserving its snapshot.
An optional immutable quantity observation reference must be acquired in a
compatible evidence transaction; absent evidence remains absent.
Under those same locks, recheck episode status, closing evidence, persisted
opening-intent time, attachment and all candidate ownership heads. A competing
episode requires durable conflict evidence within the coordinator transaction;
the partial unique index is a final backstop. Do not use the newly available
pending slot after a conflict transition to silently transfer attribution.

A later exact linker must use the canonical marked graph transaction with
its own READ COMMITTED re-read, then dependent position/ownership/exit-state
locks, incorporating exact evidence generation and quantity ledger checks.
It must jointly attach the claim, intent, order and fills and create the first
frozen exit snapshot with the prospective authorized exit mode. If these
orders cannot coexist with legacy position-first attachment, use separate
transactions with a durable handoff and fresh validation. No ordinary writer
may read a stale gate and then mutate position, snapshot or exit authority.

Task 1's affected writer inventory includes position tracking and exit-state
hydration, close and trailing-stop paths, lifecycle repair, attribution and
Subscription resolution, config snapshots, stale close recovery, order worker,
bootstrap and acceptance fixtures. The next checkpoint must revisit every
writer, including raw SQL, and all readers that currently default missing
snapshots to BACKEND_MANAGED. The eventual position/exit-state guards must be
introduced together with the reviewed coordinator and race qualification.
An ownership read is an observation during this checkpoint. Absence or state
of a record is never a trading authorization.

## Database security and migration compatibility

The migration is transactional and introduces two tables, an enum, structural
indexes and restrictive FKs, three invoker routines and five application
triggers. The functions pin the trusted search path, and the existing global
audit is restated. The manifest is regenerated from migrated disposable
PostgreSQL and records 206 application routines and 233 triggers. B2-B routines,
constant-false predicates and the migration 117 file retain their accepted
definitions. Migration 118 revokes nonowner DML (including default grants);
the least-privilege provisioning script reapplies read-only ownership grants.
A nonowner cannot disable the guards. The migrator remains a privileged
administrative identity. No runtime grants or transition functions enable
verification or closure.

The two ownership tables are empty after clean replay and seeded upgrade.
Legacy positions without ownership, including PAPER and LIVE exit snapshots,
are compatible. No legacy row is rewritten. No broker, sender, trading
authorization, SELL interlock, polling or exit runtime code is changed.

## Qualification and review

The opt-in ownership integration suite replays the 117 baseline in its own
randomly named disposable DB, seeds real marked graphs and legacy positions,
deploys 118, and runs Prisma drift comparison. Explicit barriers use
`pg_blocking_pids` for the duplicate insert and version race; expected
contention is distinguished from deadlocks. The verified-uniqueness and
terminal-reopen control simulates the reserved states with only the head guard
disabled inside a rolled-back disposable transaction. The existing restricted
role suite provides clean nonsuperuser replay, catalog manifest, drift,
B2-B denial and role coverage, with additional ownership read-only negatives.

### December 18, 2026 qualification

| Check | PostgreSQL 16.13 | PostgreSQL 17.11 |
| --- | --- | --- |
| Clean replay, migration 118, nonsuperuser migrator | Passed | Passed |
| Seeded 117 → 118 upgrade and Prisma drift comparison | Passed, no drift | Passed, no drift |
| Ownership schema and concurrency suite, final rerun | 7/7 | 7/7 |
| Restricted-role and manifest suite | 97/97 | 97/97 |
| Accepted C1 lifecycle/consumption/fence-order regression suites | 258/258 | 258/258 |
| Ownership database deadlock counter | 0 → 0 | 0 → 0 |

The final ownership run includes a parent-lock control during a head-only
advance, first observation preceding the local openedAt, a rolled-back
verified/terminal simulation, and explicit PUBLIC default-DML revocation
on the upgrade. Duplicate insert contention ends in 23505 and the stale
version update affects zero rows. The prior-state edge persists exactly once.
The C1 suites passed their deliberate deadlock negative controls; their
per-database statistics were not separately remeasured during this run.
Prisma generation/validation, TypeScript check, build, git diff --check
and the default test run (3,205 passed, 1,330 opt-in skipped at that run)
passed. The final additional ownership-only control was qualified on both
engines.

Migration 117 SHA-256 remains
`568B0CF6A8667DDAC2928AA450F6F82DDF4461B6D772E3EA0F56C795482549AB`.
All previously tracked migration files are unchanged.
R1 supersedes the original migration 118 checksum. The canonical LF migration
118 SHA-256 is
`2DFE4CC5852F168017E000AF1AE959F3E126419C4D9E8FE05CE13DFDC888C30D`.
The path-specific `.gitattributes` rule pins `text eol=lf` for migration 118
across Windows and Linux without changing older migration checkout policy.
Migration 118 was applied only to disposable
loopback clusters. The persistent development database was never targeted.

### R1 regression evidence

The before probes restored the prior SQL guard and whitespace check and removed
the new candidate index inside rolled-back transactions on disposable PG16.13
and PG17.11 databases. Both reproduced the original acceptance gaps. The
permanent R1 tests exercise the final migration itself.

| Scenario | Before (both engines) | After (both engines) |
| --- | --- | --- |
| S29: second episode after original pending episode closes | Two pending rows accepted | Candidate uniqueness rejects the second with `23505` |
| S28: historical closed episode with unattached claim | Pending insert accepted | `23514`; incompatible attachment, earlier opening, contradictory closure and nonfinite opening also rejected |
| F2: whitespace-only supplied account number and three evidence references | Tab and CRLF values accepted | `23514` for empty, spaces, tab, LF, CRLF, mixed ASCII and Unicode whitespace; opaque values retained verbatim |
| S29: competing writer after rollback | No candidate reservation | Waiting writer succeeds, no rolled-back head or history |
| S29: pending-to-conflict rollback | No candidate reservation | Original pending reservation restored; committed conflict overlays retain both episodes |

Both final seeded-upgrade ownership suites passed 11/11 with zero drift and
database deadlock counters 0 → 0. The original state/identity/version/history
and lifetime verified-opening controls remain in the suite. The active position
uniqueness constraint remains enabled during the distinct-episode races; the
first episode is closed after its initial pending insert, while the competing
insert is observed waiting on the pending candidate reservation.

DBML generation was repeated twice with identical starting and ending SHA-256
`3BBA245080A1C8737527EF2F94AFB17871ACBB4807F41BB9382D8422054BC4F1`.
The index and check are SQL-only. The catalog manifest was regenerated because
the guard routine changed; grants and Prisma schema require no R1 changes.
Git index and checkout behavior was verified in a disposable Git repository
with the same attributes under `core.autocrlf=true` and `false`. Both checkout
hashes match the canonical SHA-256; the index and worktree report LF, and the
SQL contains zero CR bytes. The main repository index was left untouched.

| R1 qualification | PostgreSQL 16.13 | PostgreSQL 17.11 |
| --- | --- | --- |
| Seeded 117 → 118 ownership, final rerun | 11/11, zero drift | 11/11, zero drift |
| Clean replay, nonsuperuser migrator, zero drift, restricted role, exact manifest and B2-B denials (serial rerun) | 97/97 | 97/97 |
| Ownership deadlocks | 0 → 0 | 0 → 0 |
| Checkpoint 1, exact three-suite run | 258/258 | 258/258 |
| Entry lifecycle deadlocks | 0 → 0 | 0 → 0 |
| Consumption guard deadlocks | 0 → 1 (deliberate negative control) | 0 → 1 (deliberate negative control) |
| Fence/claim lock-order deadlocks | 0 → 7 (deliberate negative controls) | 0 → 7 (deliberate negative controls) |
| Combined ownership, restricted-role, consumption, fence/claim, foundation, lock order and lifecycle projection | 410/410 | 410/410 |

The Checkpoint 1 counter deltas match the accepted deliberate 40P01 controls.
Prisma validation, TypeScript check, build, default tests (3,205 passed,
1,335 opt-in skipped) and whitespace checks including untracked files passed.
Both broad qualification runs passed. Additional overlapping restricted-role
runs initially collided on cluster-wide fixture roles, and a subsequent
parallel repeat produced intermittent CLI probe failures. The final standalone
serial reruns passed 97/97 each without code changes.

### Changed files

| File | Change |
| --- | --- |
| `prisma/schema.prisma` | Ownership models, enum and composite references |
| `prisma/migrations/20261218120000_durable_pending_position_ownership/migration.sql` | Transactional schema, guards, history and ACLs |
| `docs/database/ai-trader.dbml` | Regenerated schema |
| `docs/database/least-privilege-grants.sql` | Read-only ownership relations |
| `src/services/database-security-manifest.ts` | Regenerated catalog manifest |
| `src/db/__tests__/tradingview-pending-ownership.integration.test.ts` | Seeded upgrade and deterministic qualification |
| `src/db/__tests__/external-signal-restricted-role.integration.test.ts` | Runtime-role ownership negatives |
| `AGENTS.md` | Safety and integration constraints |
| `.gitattributes` | Canonical LF for migration 118 |
| This document | Design, qualification and review scope |

Hermes accepted the original schema foundation. A focused R1 re-review is
warranted for the changed candidate index, admissibility guard, blank checks,
concurrent conflict handling and canonical migration identity. The working tree is
uncommitted on the specified branch at the specified baseline HEAD.

Reproduce only against a newly created disposable server:

```powershell
$env:DATABASE_URL = '<disposable maintenance connection>'
$env:RUN_OWNERSHIP_SCHEMA_TESTS = '1'
$env:RUN_RESTRICTED_ROLE_TESTS = '1'
npx.cmd vitest run --maxWorkers=1 src/db/__tests__/tradingview-pending-ownership.integration.test.ts src/db/__tests__/external-signal-restricted-role.integration.test.ts
```

Hermes should review composite identity and held candidate checks, nullable
identity provenance, the atomic version/history contract, lifetime unique
opening reservation, restricted-role and owner SQL denial, the seeded upgrade
and unchanged B2-B definitions. Review implicit FK locking as well as explicit
trigger code. Require a separate review of complete coordinator/exit-state
writer integration, proof schema, runtime ACL changes, and protective coverage
before any marked authority can advance. M2.1B and executable dispatch are
outside this schema checkpoint.
