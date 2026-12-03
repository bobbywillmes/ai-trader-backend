# B1 broker evidence

This dormant subsystem records REST observations. Exhaustion means a valid cursor chain
ended in an empty response. It does not establish broker-final history, verified
ownership, or permission to trade.

Account scope binds the local account, configured broker account identity, product and
environment. Attempts freeze creation-time query bounds and filters. Pages retain opaque
cursor lineage and ordered exact fact versions. Facts retain normalized decimal strings
and a digest of the source observation. Conflicts retain both versions. Account generations
invalidate older diagnostics. Position episodes use the exact tracked-position ID, account,
security, broker and opening timestamp.

Diagnostic events are append-only. The latest version is the current local observation
only while its position sample and account generation agree. Historical episodes start
unverified. HELD records a discrepancy. CLOSED records local closure and is terminal.
No state grants ownership or execution permission.

The acquisition service takes an explicit read capability. It is not registered with
application startup, a worker, or a public route. Incomplete attempts preserve
previously committed pages. The terminal event records caps, cursor stalls,
interruption, provider errors, malformed responses, and observed inconsistency.
Exact retries reference an earlier terminal attempt with matching scope and query.
The caller can compare two exhausted attempts by supplying the predecessor; a
missing fact becomes discrepancy evidence, with no inferred reversal.

Account generation events are an append-only counter. A newly inserted fact version
and its generation event commit together. The service publishes missing-fact and
failed-acquisition invalidations in the same transaction as the terminal event.
The diagnostic event is itself the state/version publication. The episode identity
row never changes. Position publication takes catalog, exposure and position locks
before the account evidence generation lock. Inspection uses one read-only
repeatable-read snapshot and reports stale sample, version or generation. Callers
supply their diagnostic display freshness threshold. HELD remains diagnostic and
is retained until local closure. Later account evidence remains inspectable after
episode closure.

Future prospective PAPER assurance needs an independently accepted isolation and
freshness policy. M1 and any SELL boundary require separate review. No broker
history completeness, position ownership, claim release or order permission is
inferred from this subsystem.
