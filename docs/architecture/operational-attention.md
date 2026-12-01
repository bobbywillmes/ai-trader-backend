# Operational attention foundation

Historical filled-entry lifecycle inconsistencies use
`HISTORICAL_ENTRY_LIFECYCLE_INCOMPLETE`. One episode follows the account and
BrokerOrder across staged repair even when its unresolved components change.
Refusing an action is audit evidence, not resolution. Only authoritative
reconciliation absence resolves the episode.

`SystemEvent` and `OperationalAttention` answer different questions.
`SystemEvent` is append-only evidence of what happened at a particular time.
Its persisted `severity` is immutable and is never inferred from the event type.
The legacy `processed` column is deprecated and unused; it is retained only for
schema compatibility. A future event consumer must use per-consumer delivery
state instead of that shared Boolean.

`OperationalAttention` is mutable current state for a condition that still
requires awareness or action. Every episode belongs to one TradingAccount and
may reference one primary TrackedPosition, OrderIntent, and BrokerOrder. The
service validates that all linked records belong to the same account. Attention
details are sanitized snapshots; credentials, tokens, authorization values,
passwords, and API secrets are redacted.

## Episode lifecycle

Episodes move from `OPEN` to `ACKNOWLEDGED` or `RESOLVED`.
Acknowledgement records who saw the condition but keeps its active identity and
does not dismiss it. Resolution releases the nullable unique `activeKey`.
`AUTHORITATIVE_ONLY` episodes require authoritative evidence;
`MANUAL_ALLOWED` episodes may also be resolved by an operator with a nonblank
reason. Resolved episodes are terminal.

`fingerprint` permanently identifies the condition class and affected context.
While unresolved, `activeKey` equals the fingerprint. Repeated observation
refreshes the same row, increments its occurrence count, updates current
sanitized details, and may escalate severity. Severity never silently decreases.
After resolution, a recurrence creates a new episode with the same fingerprint
and a new ID.

Durable exit-reservation identity is account-, tracked-position-, source-, and
condition-code scoped. A newly created OrderIntent ID, correlation ID,
observation timestamp, evidence revision, or changing broker snapshot is current
observation context and does not create a second episode. The first linked intent
and immutable opening event remain reviewable while `detailsJson` advances to the
latest sanitized attempt evidence.

Opening, escalation, acknowledgement, and resolution create immutable
SystemEvents in the same transaction. `OperationalAttentionSystemEvent` links
those events to the episode. Identical repeated observations do not emit event
spam. Database constraints enforce active/resolved key consistency and manual
resolution evidence.

## Compatibility and access

The existing `PositionExitState.attention*` fields remain the position-exit
domain compatibility projection. Reconciliation continues to update qualifying
exit-state findings while current operator surfaces use `OperationalAttention`.

RBAC reserves four permissions. System Owners receive read, acknowledge,
resolve, and manual-resolve permissions. Operators receive read and acknowledge
permissions and must remain account-membership scoped when routes are added.
Account Users receive none. Membership-scoped routes and operator UI enforce
these permissions.

## Deferred operational work

The Dashboard shows unresolved attention and review links only. Corrective
broker actions such as **Close remaining broker position** remain deferred to a
separately authorized workflow with fresh broker verification.

No corrective action is persisted as a potentially stale database flag. Future
actions are derived from attention code, state, authority, role, and fresh
evidence. Broker-facing work remains System Owner only initially and retains all
production-executor, risk-reducing approval, locking, idempotency, recovery, and
evidence controls.

Automatic exit-quantity clamping remains deferred. Current trade-cycle and fill
attribution semantics can misstate quantity and realized P&L when a smaller
broker quantity is exited. This foundation changes no exit evaluation, order
submission, position close, reconciliation attention, or broker behavior.

## SystemEvent severity policy

Every production event producer assigns severity intentionally. Routine audit
helpers deliberately default to `INFO`; failure and safety-sensitive domains
derive severity from structured state rather than event-name text.

- `INFO` records expected success, normal lifecycle transitions, and successful
  deterministic recovery. Recovery payloads retain stable client-order and
  broker-order identity so they can later provide resolution evidence.
- `WARNING` records bounded degradation where a safety control worked, including
  policy blocks, lock contention, approval invalidation, and global Alpaca API
  volume or rate-limit thresholds.
- `ERROR` records known-contained failures such as definite rejection, Paper
  delivery uncertainty, failed credential verification, and close-fill
  attribution ambiguity after exposure is authoritatively zero.
- `CRITICAL` is reserved for potentially unmanaged or unverifiable Live exposure,
  including Live delivery uncertainty, unattributed authoritative Live positions,
  and stale exposure-critical account workers in the production executor.

Context-derived decisions use persisted account environment, deployment role,
delivery classification, attribution provenance, worker responsibility, and
local exposure/order evidence already available at the producer. They do not add
broker calls. Global worker and Alpaca API events are never promoted to critical
without account and exposure scope; the account-scoped consequence carries that
severity instead.

A critical SystemEvent remains immutable evidence, not current attention.
High-severity events do not create attention generically. Only explicit domain
producers with authoritative current-state rules may open or resolve episodes.

## Current surfacing and producers

`OperationalAttention` is now the authoritative current-state store for the
Dashboard, dedicated page, and navigation badge. `SystemEvent` remains the
immutable evidence store. `PositionExitState.attention*` remains a compatibility
projection and reconciliation continues to update it for qualifying exit-state
findings; it can be derived or removed only after its remaining consumers have
migrated.

Reconciliation uses an explicit eligibility registry rather than severity
alone. Missing authoritative lifecycle attribution, unavailable or problematic
protective trailing exits, broker/local quantity or side disagreement, and a
tracked position missing at the broker are eligible. A complete authoritative
run opens or refreshes present fingerprints and resolves only absent
reconciliation-owned fingerprints. Failed, partial, dry, and observation-only
Live runs do not resolve or create action-required local episodes. Expected
observer limitations remain visible as findings and SystemEvent evidence.

The exit-verification producer also owns
`CONFLICTING_EXIT_RESERVATION`. A complete authoritative reconciliation snapshot
may resolve that episode only when current broker position and open-order evidence
proves the tracked long still exists with exact quantity, every active sell
reservation is absent, and no unresolved AI Trader close attempt remains. A
failed, stale, ambiguous, short, missing, or quantity-mismatched observation does
not resolve it. Historical `reconciliation.broker_order_untracked` evidence is
never deleted when the external order later becomes terminal or absent.

A pre-submit verification block is a definitely-not-delivered attempt. It is
terminalized and releases the local closing claim even if attention refresh
fails. Broker-delivery uncertainty remains reserved for a POST that was actually
attempted. Resolving attention or observing external cancellation never triggers
another sell; the operator must initiate a later explicit close.

Account worker attention is also consequence-aware. A failing or stale
exposure-critical worker creates attention only when persisted local open
positions, unresolved order delivery, or pending fill attribution makes the
failure operationally relevant. Stale authoritative Live evidence is critical;
Paper and pre-stale failures are errors. Lock contention remains historical
evidence. Healthy recovery resolves only the matching account/worker episode.

Operators may read and acknowledge member-account attention; System Owners have
global scope and may manually resolve only `MANUAL_ALLOWED` episodes. Account
Users have no attention API or UI. Acknowledgement means “seen” and stays in
unresolved counts. Dashboard scope follows the selected account but unions in
accessible critical Live episodes so Paper selection cannot hide them. Failed
queries render unknown/unavailable, never the healthy empty state.

The dedicated page defaults to unresolved (`OPEN` plus `ACKNOWLEDGED`). Its
canonical mixed-history filter is `status=all`, which includes `OPEN`,
`ACKNOWLEDGED`, and `RESOLVED` in one server query. Unresolved episodes sort
before resolved history; resolved episodes sort by most recent resolution.
The navigation badge is the membership-scoped unresolved episode count, not an
unread-notification count. Acknowledgement therefore remains counted. A later
material severity escalation returns an acknowledged episode to `OPEN` and
appends immutable escalation evidence without creating another episode.

## Safe local Paper demonstration

The demo command uses the real attention service and no broker adapter. It
refuses production, production-executor authority, Live accounts, and invalid
account IDs. Replace `2` with an explicit local Paper TradingAccount ID:

```powershell
npm.cmd run demo:operational-attention -- 2 WARNING
npm.cmd run demo:operational-attention -- 2 ERROR
npm.cmd run demo:operational-attention -- 2 CRITICAL
```

The first command opens a `MANUAL_ALLOWED` demo episode. Repeating a severity
refreshes the same episode and increments occurrence count; a higher severity
escalates it. Use the printed URL to acknowledge and manually resolve it with a
reason. Run the warning command after resolution to create a new recurrence,
then verify Dashboard, badge, list, detail, evidence, System Events, and resolved
history. Historical episodes are never deleted.

This branch contains no broker corrective action or trading control. Closing
remaining broker exposure and broker quantity verification remain deferred.

## Corrective actions

Exit-verification quantity episodes may expose a read-only remaining-exposure preview. Only a System Owner may confirm it, and authoritative resolution still requires zero broker exposure plus complete attributed lifecycle closure. See [Remaining Broker Exposure Close](remaining-broker-exposure-close.md).

## Related TradingView PAPER entry episodes

`GET /api/operational-attention/trading-accounts/:tradingAccountId/order-intents/:orderIntentId/related`
uses the existing admin key or bearer-session credentials. It requires both
`tradingAccount.read` and `operationalAttention.read`, plus membership in
the path account for non-owners. Bearer validation skips the session activity
update. Responses carry `Cache-Control: no-store`. Missing or invalid credentials
return 401, denied permissions or membership return 403, invalid parameters return
400, and a missing, out-of-scope or inconsistent entry graph returns 404.
Authentication, membership and database faults return a sanitized 500.

The entry must be an account-owned TradingView PAPER BUY with reciprocal
account-cycle linkage. The read checks the frozen assignment, subscription and
source-cycle security, plus the account and security of any linked exposure claim
and the identity of any related worker claim. One PostgreSQL SELECT in a read-only
transaction observes the entry graph and OA page together. The page uses the database
statement timestamp, a 500 ms lock timeout and a 2.5 second statement timeout.

The episode source, code and exact producer fingerprint must agree with the producer's
scope. Foreign or contradictory links are excluded.

| Match basis | Required producer evidence |
| --- | --- |
| `TRADINGVIEW_DELIVERY_INTENT` | WORKER TradingView delivery episode with the selected intent FK and the exact persisted exposure claim corroborating the producer's claim and intent fields. |
| `RECONCILIATION_INTENT` | RECONCILIATION missing-exposure finding explicitly scoped to the selected OrderIntent. |
| `RECONCILIATION_BROKER_ORDER` | RECONCILIATION historical entry lifecycle or missing-exposure finding scoped to a BUY BrokerOrder whose account, intent, security and client order identity agree. |
| `RECONCILIATION_EXPOSURE_CLAIM` | RECONCILIATION unresolved-exposure finding scoped to the selected intent's exact persisted claim, with its contextual intent identity corroborated. |

The response includes `tradingAccountId`, `orderIntentId`, `observedAt`,
`authority: OBSERVATION_ONLY`, `associationScope: VERIFIED_PRODUCERS_ONLY`,
and `episodes`. Each episode supplies `id`, `code`, `source`, `severity`,
`status`, `revision`, `lastObservedAt` and `matchBasis`. The existing
`GET /api/operational-attention/:id` serves details under its own authorization.
Episodes include active and resolved states, ordered by descending immutable ID.
Active episodes use current producer details. Resolved episodes use the latest linked
OA opening, material-change, or escalation event carrying producer details. The event
must identify the same episode, account, producer and entity references. The same fingerprint
and relational checks apply in both states. Legacy episodes without sufficient surviving
producer evidence remain unverified and are omitted. Resolution evidence stays available
through the OA details endpoint.

An exact historical missing-exposure finding can remain correlated after a claim appears.
Its episode status describes the recorded lifecycle. Claim presence alone does not determine
whether the historical finding was resolved, so this endpoint does not compute a stale label.

For larger accounts, existing intent and broker-order indexes are candidates for a future
split candidate query. Any such change needs to preserve broker-order-only candidates and
apply the cursor and page limit to the combined, verified results.

`pageSize` defaults to 25 and accepts 1�100. Pass
`pagination.nextBeforeId` as `beforeId` to continue, or stop when it is null.
Each page has its own snapshot. Resolution does not reorder episodes, and a refresh
from the first page picks up newly observed episodes above the current cursor.

An empty page means this read found no verified episodes in its requested ID range.
Unsupported and conflicting associations are omitted without counts. Position-scoped
findings, account worker health, shared symbols and shared source cycles provide no
entry identity. The recovery API owns the missing-local-order diagnostic, its
cross-claim attribution and its independent observation time. The OA query reads
neither diagnostic events nor recovery decisions. Future UI integration must display
the two observation times independently and use OA status and last-observed time
directly. Recovery terminality conveys no OA resolution and revision is an OA
lifecycle token. This route provides no lifecycle action.
