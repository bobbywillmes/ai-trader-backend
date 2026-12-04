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

Migration 115 compares every exhausted account-wide scan with applicable durable
facts at the serialized comparison point. Earlier acquisition status, order filters,
start order, and predecessor selection do not limit that history. Explicit provider
creation time must fall strictly inside the comparison bounds. When a fact lacks
creation time, a non-rejected source page in a wholly contained query window supplies
coverage evidence. Execution time is separate and only informs episode attribution.
Activity-type filters remain exact, and account, broker account, namespace, and
environment must match. Opaque activity IDs are compared for equality.

A disappearance is an immutable account generation event for the exhausted attempt,
with one entry per missing fact version. Its identity is comparison attempt and fact
ID. The event records the fact digest, database observation time, known source attempts,
query and coverage basis. The event version and database timestamp order the comparison.
A retry of the same terminal insert cannot duplicate it. A distinct exhausted scan may
independently observe the same absence. The record attests to absence in the scan and
makes no finding of a broker reversal. Contradictions remain visible across attempts.
An older scan finishing later cannot erase them.

Fact versions advance generation atomically. A newly useful source window for an
existing fact without creation time can independently advance it. If an empty traversal
wins the generation lock before a fact becomes durable, the later evidence invalidates
diagnostics for the account without assigning a retrospective omission to that traversal.
Failure after an attempt starts tries to seal it as INTERRUPTED in a fresh transaction.
The account-scoped interrupt operation is idempotent.

PostgreSQL derives the diagnostic from the exact episode, terminal result, applicable
bounds, account history, local attribution, and expected generation and version.
An attributable quantity requires an unfiltered, non-superseded exhausted traversal
covering the episode and an exhausted exact predecessor. Predecessor comparison
normalizes temporal bounds and activity type sets. A positive aggregate and an exact
opening order relationship with no matching BUY in a complete covering scan produces
HELD with OBSERVED_QUANTITY_MISMATCH. A complete comparison with no provable opening
relationship can report OPENING_ENTRY_EVIDENCE_UNESTABLISHED. An incomplete traversal
can publish UNVERIFIED with INCOMPLETE_ACQUISITION and no attributable net.
Known discrepancies yield HELD, which remains sticky until local closure. CLOSED is
terminal. Earlier diagnostic versions remain inspectable and are stale under version 3.
The read-only inspector checks current broker identity, attribution, position sample,
supersession, account generation, and freshness against the database clock.

Publication takes account and security identity, exposure, position, intent and claim,
dependent evidence, and then generation locks. Acquisition follows the compatible
account, attempt, and generation order. Publication refuses entry from a transaction
already holding a B1 generation lock. Page, terminal, and diagnostic publication require
READ COMMITTED so their post-lock checks can see concurrent commits. Display freshness
remains caller-supplied and defaults to zero.

The database establishes relationships and permitted classifications for persisted data.
Ordinary constraints cannot cryptographically distinguish a fabricated provider response
from an authentic one. The observed ledger grants no order permission, position ownership,
claim release, or TradingView execution authority.
