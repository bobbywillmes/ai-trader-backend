# B1 broker evidence

B1 records broker REST acquisition observations through an explicitly supplied reader.
The service is dormant. There is no startup, worker, API, or broker-write integration.
Cursor exhaustion means a persisted cursor chain ended in an empty response.
Provider-final history, verified ownership, and trading authority are always unproven.

Migration 114 adds restrictive references for the account, security, tracked-position
episode, and intra-B1 history. It materializes each ordered page-to-fact reference and
preserves historical payloads, hashes, versions, and event reasons. Existing orphans
fail the upgrade. An account can rotate its configured broker identity, which makes
diagnostics for the old identity stale and prevents new publication against that scope.
The database indexes the configured identity so a key-share lock pins it during evidence
publication. Positions and accounts without B1 references retain existing cleanup behavior.

The normalized economic identity is the account, broker account, namespace, environment,
activity ID, and SHA-256 of the validated canonical fact. Decimal quantities are exact
strings with redundant zeros removed. Incremental, cumulative, and remaining quantities
are separate fields. Timezone-aware instants normalize to UTC and retain up to nine
fractional digits. Side and activity codes and stock symbols use canonical case.
Opaque activity, order, execution, and asset identifiers retain their exact values.
Unsupported payload fields are excluded. Each page separately retains the SHA-256 of
the original JSON representation, making raw formatting changes independently visible.
Malformed responses retain only a digest and the terminal failure reason. New scans
reuse economically identical pre-114 facts without rewriting their historical hashes.

Terminal and fact inserts produce their authoritative account generation events in the
same transaction. A rejected page also advances the generation immediately. Exhausted
scans automatically compare earlier exhausted windows with matching filters where the
observed activity falls within the shared interval. Outstanding contradiction,
disappearance and rejected-page evidence remains visible across attempts. An ambiguous
security attribution is treated conservatively at account scope. An older scan finishing
later cannot erase a newer discrepancy. Failure after an attempt starts tries to seal it
as INTERRUPTED in a fresh transaction. The account-scoped interrupt operation is idempotent
and remains available if the database is unavailable during automatic recovery.

PostgreSQL derives the diagnostic from the exact episode, terminal result, applicable
bounds, account history, local attribution, and expected generation and version.
An attributable quantity requires an unfiltered, non-superseded exhausted traversal
covering the episode and an exhausted exact predecessor. Incomplete terminal evidence
can publish UNVERIFIED with an explicit limitation and no attributable net.
Known discrepancies yield HELD, which remains sticky until local closure. CLOSED is
terminal. Pre-114 diagnostics remain inspectable and are stale under the revised contract.
The read-only inspector checks current broker identity, attribution, position sample,
supersession, account generation, and freshness against the database clock.

Publication takes account and security identity, exposure, position, intent and claim,
dependent evidence, and then generation locks. Acquisition follows the compatible
account, attempt, and generation order. Publication refuses entry from a transaction
already holding a B1 generation lock. Terminal and diagnostic publication require
READ COMMITTED so their post-lock checks can see concurrent commits. Display freshness
remains caller-supplied and defaults to zero.

The database establishes relationships and permitted classifications for persisted data.
Ordinary constraints cannot cryptographically distinguish a fabricated provider response
from an authentic one. The observed ledger grants no order permission, position ownership,
claim release, or TradingView execution authority.
