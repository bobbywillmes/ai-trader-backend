import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type EvidenceTerminalOutcome } from '@prisma/client';
import { z } from 'zod';

const namespace = 'ALPACA_TRADING';
const decimal = z.string().regex(/^-?\d{1,20}(\.\d{1,18})?$/);
const activitySchema = z.object({
  id: z.string().min(1),
  activity_type: z.string().min(1),
  activity_sub_type: z.string().optional(),
  order_id: z.string().optional(),
  side: z.enum(['buy', 'sell']).optional(),
  symbol: z.string().optional(),
  cusip: z.string().optional(),
  asset_id: z.string().optional(),
  execution_id: z.string().optional(),
  status: z.string().optional(),
  settle_date: z.string().optional(),
  qty: decimal.optional(),
  cum_qty: decimal.optional(),
  leaves_qty: decimal.optional(),
  transaction_time: z.string().optional(),
  created_at: z.string().optional(),
  date: z.string().optional(),
  type: z.string().optional(),
}).superRefine((row, ctx) => {
  if (row.activity_type === 'FILL' &&
      (!row.order_id || !row.side || !row.symbol || !row.qty || !row.transaction_time ||
       !Number.isFinite(Date.parse(row.transaction_time)) || !new Prisma.Decimal(row.qty).gt(0))) {
    ctx.addIssue({ code: 'custom', message: 'Incomplete fill evidence' });
  }
});

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

export interface BrokerEvidenceQuery {
  after: string;
  until: string;
  pageSize: number;
  activityTypes?: readonly string[];
  orderId?: string;
}

/** Read capability supplied explicitly. There is no default transport or runtime registration. */
export interface BrokerEvidenceReader {
  readPage(input: Readonly<BrokerEvidenceQuery & {
    accountId: number;
    brokerAccountId: string;
    environment: 'PAPER' | 'LIVE';
    direction: 'asc';
    pageToken?: string;
    signal?: AbortSignal;
  }>): Promise<unknown>;
}

async function lockGeneration(tx: Prisma.TransactionClient, accountId: number) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'b1-evidence:' + accountId}, 0))::text`;
}

async function currentGeneration(tx: Prisma.TransactionClient, accountId: number) {
  const current = await tx.brokerEvidenceGeneration.findFirst({
    where: { accountId }, orderBy: { version: 'desc' }, select: { version: true },
  });
  return current?.version ?? 0n;
}

export async function acquireBrokerEvidence(db: PrismaClient, reader: BrokerEvidenceReader, input: {
  accountId: number; query: BrokerEvidenceQuery; maxPages: number; predecessorId?: string; signal?: AbortSignal;
}) {
  const account = await db.tradingAccount.findUniqueOrThrow({ where: { id: input.accountId } });
  if (account.broker !== 'ALPACA' || !account.brokerAccountId) throw new Error('Missing broker identity');
  if (!Number.isSafeInteger(input.maxPages) || input.maxPages < 1) throw new Error('Invalid page budget');
  for (const bound of [input.query.after, input.query.until]) {
    if (!/(Z|[+-]\d{2}:\d{2})$/.test(bound)) throw new Error('Acquisition bounds require explicit timezone offsets');
  }
  const query = Object.freeze({
    endpoint: '/v2/account/activities', contract: 1, direction: 'asc' as const,
    after: new Date(input.query.after).toISOString(), until: new Date(input.query.until).toISOString(),
    pageSize: input.query.pageSize,
    ...(input.query.activityTypes && { activityTypes: Object.freeze([...input.query.activityTypes]) }),
    ...(input.query.orderId && { orderId: input.query.orderId }),
  });
  const identity = { accountId: account.id, namespace, environment: account.environment, brokerAccountId: account.brokerAccountId };
  const attemptId = randomUUID();
  await db.brokerEvidenceAttempt.create({
    data: { id: attemptId, ...identity, query: JSON.parse(JSON.stringify(query)), predecessorId: input.predecessorId ?? null },
  });
  const tokens = new Set<string>();
  const seen = new Map<string, string>();
  let token: string | undefined;
  let outcome: EvidenceTerminalOutcome = 'PAGE_CAP';
  for (let sequence = 1; sequence <= input.maxPages; sequence++) {
    if (input.signal?.aborted) {
      outcome = 'INTERRUPTED';
      break;
    }
    const requestedAt = new Date();
    let raw: unknown;
    try {
      raw = await reader.readPage(Object.freeze({ ...query, ...identity, ...(token !== undefined && { pageToken: token }), ...(input.signal && { signal: input.signal }) }));
    } catch {
      outcome = input.signal?.aborted ? 'INTERRUPTED' : 'PROVIDER_ERROR';
      break;
    }
    const receivedAt = new Date();
    const parsed = z.array(activitySchema).safeParse(raw);
    if (!parsed.success || parsed.data.length > query.pageSize) {
      outcome = 'MALFORMED';
      break;
    }
    const next = parsed.data.at(-1)?.id;
    const hashes = (raw as unknown[]).map(digest);
    const priorOnPage = new Map<string, string>();
    let inconsistent = false;
    for (const [index, fact] of parsed.data.entries()) {
      const hash = hashes[index]!;
      const prior = seen.get(fact.id) ?? priorOnPage.get(fact.id);
      if ((prior !== undefined && prior !== hash) ||
          (query.orderId !== undefined && fact.order_id !== query.orderId) ||
          (query.activityTypes !== undefined && !query.activityTypes.includes(fact.activity_type))) inconsistent = true;
      priorOnPage.set(fact.id, hash);
    }
    const stalled = next !== undefined && tokens.has(next);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "BrokerEvidenceAttempt" WHERE id = ${attemptId}::uuid FOR UPDATE`;
      await lockGeneration(tx, account.id);
      const factIds: bigint[] = [];
      for (const [index, fact] of parsed.data.entries()) {
        const key = { ...identity, activityId: fact.id, digest: hashes[index]! };
        const existing = await tx.brokerEvidenceFact.findUnique({ where: { accountId_brokerAccountId_namespace_environment_activityId_digest: key } });
        const persisted = existing ?? await tx.brokerEvidenceFact.create({ data: { ...key, facts: fact } });
        factIds.push(persisted.id);
      }
      await tx.brokerEvidencePage.create({
        data: { attemptId, sequence, requested: token ?? null, next: next ?? null, responseHash: digest(raw),
          rejected: stalled || inconsistent, factIds, requestedAt, receivedAt },
      });
    });
    if (stalled || inconsistent) {
      outcome = stalled ? 'CURSOR_STALLED' : 'INCONSISTENT';
      break;
    }
    if (next === undefined) {
      outcome = 'TRAVERSAL_EXHAUSTED';
      break;
    }
    for (const [id, hash] of priorOnPage) seen.set(id, hash);
    tokens.add(next);
    token = next;
  }

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BrokerEvidenceAttempt" WHERE id = ${attemptId}::uuid FOR UPDATE`;
    await lockGeneration(tx, account.id);
    const prior = input.predecessorId && await tx.brokerEvidenceTerminal.findUnique({ where: { attemptId: input.predecessorId } });
    const disappeared: string[] = [];
    if (outcome === 'TRAVERSAL_EXHAUSTED' && prior && prior.outcome === 'TRAVERSAL_EXHAUSTED') {
      const oldPages = await tx.brokerEvidencePage.findMany({ where: { attemptId: prior.attemptId } });
      const oldFacts = await tx.brokerEvidenceFact.findMany({ where: { id: { in: oldPages.flatMap(page => page.factIds) } } });
      for (const fact of oldFacts) if (!seen.has(fact.activityId)) disappeared.push(fact.activityId);
    }
    if (disappeared.length || outcome !== 'TRAVERSAL_EXHAUSTED') {
      await tx.brokerEvidenceGeneration.create({
        data: { accountId: account.id, version: 1n + await currentGeneration(tx, account.id),
          attemptId, reason: disappeared.length ? 'ACTIVITY_DISAPPEARED' : outcome, evidence: { disappeared: [...new Set(disappeared)] } },
      });
    }
    return tx.brokerEvidenceTerminal.create({ data: { attemptId, outcome } });
  });
}

/** Seal an abandoned attempt before a retry. A concurrent page cannot append after this commits. */
export async function interruptBrokerEvidenceAttempt(db: PrismaClient, input: {
  accountId: number; attemptId: string;
}) {
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "BrokerEvidenceAttempt"
      WHERE id = ${input.attemptId}::uuid AND "accountId" = ${input.accountId} FOR UPDATE`;
    if (!rows.length) throw new Error('Acquisition is outside the account');
    const terminal = await tx.brokerEvidenceTerminal.findUnique({ where: { attemptId: input.attemptId } });
    if (terminal) return terminal;
    await lockGeneration(tx, input.accountId);
    await tx.brokerEvidenceGeneration.create({ data: {
      accountId: input.accountId, version: 1n + await currentGeneration(tx, input.accountId),
      attemptId: input.attemptId, reason: 'INTERRUPTED', evidence: { abandonedAttempt: true },
    } });
    return tx.brokerEvidenceTerminal.create({ data: { attemptId: input.attemptId, outcome: 'INTERRUPTED' } });
  });
}

interface PositionSampleRow {
  id: number;
  securityId: number;
  symbol: string;
  broker: string;
  openedAt: Date;
  status: string;
  sample: Prisma.JsonObject;
}

function positionSample(tx: Prisma.TransactionClient, accountId: number, positionId: number) {
  return tx.$queryRaw<PositionSampleRow[]>`
    SELECT id, "securityId", symbol, broker, "openedAt", status,
      jsonb_build_object('status', status, 'qty', qty, 'lastSyncedAt', "lastSyncedAt",
        'closedAt', "closedAt", 'rawPositionJson', "rawPositionJson") AS sample
    FROM "TrackedPosition" WHERE id = ${positionId} AND "tradingAccountId" = ${accountId}`;
}

const limitations = Object.freeze({
  brokerHistoryComplete: false,
  verifiedOwnership: false,
  executionAuthority: false,
});

async function readAttempt(tx: Prisma.TransactionClient, accountId: number, attemptId: string) {
  const attempt = await tx.brokerEvidenceAttempt.findFirstOrThrow({ where: { id: attemptId, accountId } });
  const terminal = await tx.brokerEvidenceTerminal.findUnique({ where: { attemptId } });
  const pages = await tx.brokerEvidencePage.findMany({ where: { attemptId }, orderBy: { sequence: 'asc' } });
  const facts = await tx.brokerEvidenceFact.findMany({
    where: { accountId, id: { in: pages.flatMap(page => page.factIds) } }, orderBy: { id: 'asc' },
  });
  return { attempt, terminal, pages, facts };
}

export async function inspectQuantityEvidence(db: PrismaClient, input: {
  accountId: number; positionId: number; attemptId?: string; expectedVersion?: bigint; maxObservationAgeMs?: number;
}) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [position] = await positionSample(tx, input.accountId, input.positionId);
    if (!position) return null;
    const generation = await currentGeneration(tx, input.accountId);
    const identity = await tx.positionQuantityDiagnostic.findUnique({ where: { positionId: input.positionId } });
    const diagnostic = await tx.positionQuantityObservation.findFirst({
      where: { positionId: input.positionId }, orderBy: { version: 'desc' },
    });
    const attemptId = input.attemptId ?? diagnostic?.attemptId;
    const acquisition = attemptId ? await readAttempt(tx, input.accountId, attemptId) : null;
    const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: input.accountId },
      select: { broker: true, brokerAccountId: true, environment: true } });
    const diagnosticAttempt = diagnostic ? await tx.brokerEvidenceAttempt.findUnique({ where: { id: diagnostic.attemptId } }) : null;
    const ageLimit = input.maxObservationAgeMs ?? 0;
    return {
      accountId: input.accountId, position, generation, diagnostic, acquisition, limitations,
      verifiedNet: null,
      stale: !diagnostic || !identity || identity.accountId !== input.accountId ||
        identity.securityId !== position.securityId || identity.openedAt.getTime() !== position.openedAt.getTime() ||
        position.broker !== 'alpaca' || account.broker !== 'ALPACA' ||
        diagnosticAttempt?.brokerAccountId !== account.brokerAccountId || diagnosticAttempt?.environment !== account.environment ||
        diagnostic.generation !== generation ||
        canonical(diagnostic.sample) !== canonical(position.sample) ||
        (input.expectedVersion !== undefined && diagnostic.version !== input.expectedVersion) ||
        Date.now() - diagnostic.observedAt.getTime() >= ageLimit,
    };
  }, { isolationLevel: 'RepeatableRead' });
}

// The integer representation is fixed at 18 decimal places. No binary float
// arithmetic or Decimal significant-digit rounding is used to total fills.
function units(quantity: string) {
  const negative = quantity.startsWith('-');
  const [whole, fraction = ''] = (negative ? quantity.slice(1) : quantity).split('.');
  const value = BigInt(whole! + fraction.padEnd(18, '0'));
  return negative ? -value : value;
}

function decimalUnits(quantity: bigint) {
  const digits = (quantity < 0n ? -quantity : quantity).toString().padStart(19, '0');
  return (quantity < 0n ? '-' : '') + digits.slice(0, -18) + '.' + digits.slice(-18);
}

export async function publishQuantityDiagnostic(db: PrismaClient, input: {
  accountId: number; positionId: number; attemptId: string;
  expectedGeneration: bigint; expectedVersion: bigint; expectedSample: Prisma.JsonObject;
}) {
  return db.$transaction(async tx => {
    const [sample] = await positionSample(tx, input.accountId, input.positionId);
    if (!sample) throw new Error('Position is outside the account');
    const [account] = await tx.$queryRaw<Array<{ environment: 'PAPER' | 'LIVE'; brokerAccountId: string | null }>>`
      SELECT environment, "brokerAccountId" FROM "TradingAccount" WHERE id = ${input.accountId} FOR KEY SHARE`;
    if (!account) throw new Error('Account is unavailable');
    await tx.$queryRaw`SELECT id FROM "Security" WHERE id = ${sample.securityId} FOR KEY SHARE`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'entry-exposure:' + input.accountId + ':' + sample.securityId}, 0))::text`;
    await tx.$queryRaw`SELECT id FROM "TrackedPosition" WHERE id = ${input.positionId} FOR NO KEY UPDATE`;
    const [position] = await positionSample(tx, input.accountId, input.positionId);
    if (!position || position.securityId !== sample.securityId || position.symbol !== sample.symbol ||
        position.openedAt.getTime() !== sample.openedAt.getTime() ||
        canonical(position.sample) !== canonical(input.expectedSample)) throw new Error('Stale position observation');

    const { attempt, terminal, facts } = await readAttempt(tx, input.accountId, input.attemptId);
    if (attempt.brokerAccountId !== account.brokerAccountId || attempt.environment !== account.environment) {
      throw new Error('Broker evidence scope changed');
    }
    const claim = await tx.entryExposureClaim.findFirst({
      where: { trackedPositionId: input.positionId, tradingAccountId: input.accountId, securityId: position.securityId },
    });
    const orders = await tx.brokerOrder.findMany({
      where: { tradingAccountId: input.accountId, securityId: position.securityId, broker: 'alpaca', trackedPositionId: input.positionId,
        orderIntent: { tradingAccountId: input.accountId, trackedPositionId: input.positionId, externalSignalAccountCycleId: null } },
      include: { orderIntent: true },
    });
    const exactOrders = new Map(orders.filter(order =>
      order.symbol === position.symbol && order.orderIntent.symbol === position.symbol &&
      order.side === order.orderIntent.side && order.clientOrderId === order.orderIntent.clientOrderId &&
      order.clientOrderId !== null && (order.side === 'sell' || order.orderIntentId === claim?.orderIntentId),
    ).map(order => [order.brokerOrderId, order]));

    const evidenceVersions = await tx.brokerEvidenceFact.groupBy({
      by: ['activityId'], where: { accountId: input.accountId, brokerAccountId: attempt.brokerAccountId,
        environment: attempt.environment, namespace, activityId: { in: facts.map(fact => fact.activityId) } },
      _count: { _all: true },
    });
    const factContradiction = evidenceVersions.some(group => group._count._all > 1);
    const disappearance = await tx.brokerEvidenceGeneration.findFirst({
      where: { accountId: input.accountId, attemptId: attempt.id, reason: 'ACTIVITY_DISAPPEARED' },
    });
    let net = 0n;
    let hasBuy = false;
    let conflict = factContradiction || disappearance !== null;
    const executionVersions = new Set<string>();
    const orderTotals = new Map<string, { executions: bigint; maxCumulative: bigint | null }>();
    for (const fact of facts) {
      const row = activitySchema.parse(fact.facts);
      if (row.activity_type !== 'FILL') {
        if (!row.symbol || row.symbol === position.symbol) conflict = true;
        continue;
      }
      if (row.symbol !== position.symbol) continue;
      if (executionVersions.has(row.id)) conflict = true;
      executionVersions.add(row.id);
      const order = exactOrders.get(row.order_id!);
      if (!order || order.side !== row.side) {
        conflict = true;
        continue;
      }
      const quantity = units(row.qty!);
      const total = orderTotals.get(row.order_id!) ?? { executions: 0n, maxCumulative: null };
      total.executions += quantity;
      if (row.cum_qty !== undefined) {
        const cumulative = units(row.cum_qty);
        if (cumulative < quantity) conflict = true;
        if (total.maxCumulative === null || cumulative > total.maxCumulative) total.maxCumulative = cumulative;
      }
      orderTotals.set(row.order_id!, total);
      hasBuy ||= row.side === 'buy';
      net += row.side === 'buy' ? quantity : -quantity;
    }

    for (const total of orderTotals.values()) {
      if (total.maxCumulative !== null && total.maxCumulative !== total.executions) conflict = true;
    }
    await lockGeneration(tx, input.accountId);
    const generation = await currentGeneration(tx, input.accountId);
    const latest = await tx.positionQuantityObservation.findFirst({
      where: { positionId: position.id }, orderBy: { version: 'desc' },
    });
    if (generation !== input.expectedGeneration || (latest?.version ?? 0n) !== input.expectedVersion) {
      throw new Error('Stale quantity diagnostic version');
    }
    const rawPosition = position.sample.rawPositionJson as Prisma.JsonObject | undefined;
    const rawQty = decimal.safeParse(rawPosition?.qty);
    const aggregate = rawQty.success ? rawQty.data : null;
    const mismatch = hasBuy && aggregate !== null && net !== units(aggregate);
    const incomplete = terminal?.outcome !== 'TRAVERSAL_EXHAUSTED';
    const state = position.status === 'closed' ? 'CLOSED' : conflict || mismatch || incomplete || latest?.state === 'HELD' ? 'HELD' : 'UNVERIFIED';
    const reason = conflict ? 'MIXED_OR_UNSUPPORTED_ACTIVITY' : mismatch ? 'OBSERVED_QUANTITY_MISMATCH'
      : incomplete ? 'INCOMPLETE_ACQUISITION' : 'PROVIDER_COMPLETENESS_AND_PREDECESSOR_UNPROVEN';
    const evidence = { attemptId: attempt.id, claimId: claim?.id ?? null, conflict, mismatch, incomplete,
      factContradiction, disappearance: disappearance !== null };
    const attributable = hasBuy && !conflict ? decimalUnits(net) : null;
    if (latest && latest.state === state && latest.reason === reason && latest.generation === generation &&
        canonical(latest.sample) === canonical(position.sample) && canonical(latest.evidence) === canonical(evidence)) return latest;
    if (!latest) await tx.positionQuantityDiagnostic.create({
      data: { positionId: position.id, accountId: input.accountId, securityId: position.securityId,
        namespace, environment: account.environment, openedAt: position.openedAt },
    });
    return tx.positionQuantityObservation.create({
      data: { positionId: position.id, attemptId: attempt.id, version: 1n + (latest?.version ?? 0n), generation, state, reason,
        sample: position.sample as Prisma.InputJsonObject, evidence, aggregate, attributable },
    });
  }, { isolationLevel: 'ReadCommitted' });
}
