import { createHash, randomUUID } from 'node:crypto';
import { type Prisma, type PrismaClient, type EvidenceTerminalOutcome } from '@prisma/client';
import { z } from 'zod';

const namespace = 'ALPACA_TRADING';
const decimal = z.string().regex(/^-?\d{1,20}(\.\d{1,18})?$/);
const activitySchema = z.object({
  id: z.string().min(1),
  activity_type: z.string().min(1),
  activity_sub_type: z.string().optional(),
  order_id: z.string().optional(),
  side: z.string().optional(),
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
});

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

const querySchema = z.object({
  after: z.string().datetime({ offset: true }),
  until: z.string().datetime({ offset: true }),
  pageSize: z.number().int().min(1).max(100),
  activityTypes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/)).min(1).max(100).optional(),
  orderId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
}).strict();

function rawDigest(value: unknown) {
  let payload: string;
  try {
    payload = JSON.stringify(value) ?? 'undefined';
  } catch {
    payload = '[unserializable response]';
  }
  return createHash('sha256').update(payload).digest('hex');
}

async function databaseTime(db: Pick<Prisma.TransactionClient, '$queryRaw'>) {
  const [row] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return row!.now;
}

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
  const validated = querySchema.safeParse(input.query);
  if (!validated.success) throw new Error('Invalid B1 acquisition query');
  const { after, until, pageSize, activityTypes, orderId } = validated.data;
  const query = Object.freeze({
    endpoint: '/v2/account/activities', contract: 1, direction: 'asc' as const,
    after, until, pageSize,
    ...(activityTypes && { activityTypes: Object.freeze(activityTypes) }),
    ...(orderId && { orderId }),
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
  let responseHash: string | undefined;
  try {
    for (let sequence = 1; sequence <= input.maxPages; sequence++) {
      if (input.signal?.aborted) {
        outcome = 'INTERRUPTED';
        break;
      }
      const requestedAt = await databaseTime(db);
      let raw: unknown;
      try {
        raw = await reader.readPage(Object.freeze({ ...query, ...identity, ...(token !== undefined && { pageToken: token }), ...(input.signal && { signal: input.signal }) }));
      } catch {
        outcome = input.signal?.aborted ? 'INTERRUPTED' : 'PROVIDER_ERROR';
        break;
      }
      const receivedAt = await databaseTime(db);
      const parsed = Array.isArray(raw) && raw.length <= query.pageSize ? z.array(activitySchema).safeParse(raw) : null;
      const rawHash = rawDigest(raw);
      const rows = parsed?.success ? await db.$queryRaw<Array<{ fact: Prisma.JsonObject | null }>>`
        SELECT b1_normalized_fact(item) AS fact
        FROM jsonb_array_elements(${JSON.stringify(parsed.data)}::jsonb) WITH ORDINALITY AS rows(item, ordinal)
        ORDER BY ordinal` : null;
      if (!rows || rows.some(row => !row.fact)) {
        outcome = 'MALFORMED';
        responseHash = rawHash;
        break;
      }
      const facts = rows.map(row => row.fact as Prisma.JsonObject & { id: string });
      const next = facts.at(-1)?.id;
      const priorOnPage = new Map<string, string>();
      let inconsistent = false;
      for (const fact of facts) {
        const hash = canonical(fact);
        const prior = seen.get(fact.id) ?? priorOnPage.get(fact.id);
        if ((prior !== undefined && prior !== hash) ||
            (query.orderId !== undefined && fact.order_id !== query.orderId) ||
            (query.activityTypes !== undefined && !query.activityTypes.some(type => type === fact.activity_type))) inconsistent = true;
        priorOnPage.set(fact.id, hash);
      }
      const stalled = next !== undefined && tokens.has(next);
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "TradingAccount" WHERE id = ${account.id} FOR KEY SHARE`;
        await tx.$queryRaw`SELECT id FROM "BrokerEvidenceAttempt" WHERE id = ${attemptId}::uuid FOR UPDATE`;
        await lockGeneration(tx, account.id);
        const factIds: bigint[] = [];
        for (const fact of facts) {
          const existing = await tx.$queryRaw<Array<{ id: bigint }>>`
            SELECT id FROM "BrokerEvidenceFact" WHERE "accountId" = ${account.id}
              AND "brokerAccountId" = ${account.brokerAccountId} AND environment = ${account.environment}::"TradingAccountEnvironment"
              AND namespace = ${namespace} AND "activityId" = ${fact.id}
              AND b1_normalized_fact(facts) = ${JSON.stringify(fact)}::jsonb
            ORDER BY id LIMIT 1`;
          const persisted = existing[0] ?? await tx.brokerEvidenceFact.create({
            data: { ...identity, activityId: fact.id, digest: '', facts: fact },
          });
          factIds.push(persisted.id);
        }
        await tx.brokerEvidencePage.create({
          data: { attemptId, sequence, requested: token ?? null, next: next ?? null,
            responseHash: rawHash, rejected: stalled || inconsistent, factIds, requestedAt, receivedAt },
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
    return await db.brokerEvidenceTerminal.create({ data: { attemptId, outcome, responseHash: responseHash ?? null } });
  } catch (error) {
    try {
      await interruptBrokerEvidenceAttempt(db, { accountId: account.id, attemptId });
    } catch {
      throw new Error('B1 acquisition requires interruption: ' + attemptId, { cause: error });
    }
    throw error;
  }
}

/** Seal an abandoned attempt before a retry. A concurrent page cannot append after this commits. */
export async function interruptBrokerEvidenceAttempt(db: PrismaClient, input: {
  accountId: number; attemptId: string;
}) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "TradingAccount" WHERE id = ${input.accountId} FOR KEY SHARE`;
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "BrokerEvidenceAttempt"
      WHERE id = ${input.attemptId}::uuid AND "accountId" = ${input.accountId} FOR UPDATE`;
    if (!rows.length) throw new Error('Acquisition is outside the account');
    const terminal = await tx.brokerEvidenceTerminal.findUnique({ where: { attemptId: input.attemptId } });
    return terminal ?? await tx.brokerEvidenceTerminal.create({ data: { attemptId: input.attemptId, outcome: 'INTERRUPTED' } });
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
    const [current] = await tx.$queryRaw<Array<{ attribution: Prisma.JsonObject; superseded: boolean }>>`
      SELECT b1_attribution(${input.accountId}, p.id, p."securityId", p.symbol) AS attribution,
        b1_newer_covering_attempt(${diagnostic?.attemptId ?? null}::uuid, p."openedAt",
          greatest(p."openedAt", coalesce(p."closedAt", p."lastSyncedAt"))) AS superseded
      FROM "TrackedPosition" p WHERE p.id = ${input.positionId}`;
    const published = diagnostic?.evidence as Prisma.JsonObject | null | undefined;
    const ageLimit = input.maxObservationAgeMs ?? 0;
    const now = await databaseTime(tx);
    return {
      accountId: input.accountId, position, generation, diagnostic, acquisition, limitations,
      verifiedNet: null,
      outstandingConflict: published?.conflict === true,
      stale: !diagnostic || !identity || identity.accountId !== input.accountId ||
        identity.securityId !== position.securityId || identity.openedAt.getTime() !== position.openedAt.getTime() ||
        position.broker !== 'alpaca' || account.broker !== 'ALPACA' ||
        diagnosticAttempt?.brokerAccountId !== account.brokerAccountId || diagnosticAttempt?.environment !== account.environment ||
        diagnostic.contractVersion !== 2 || diagnostic.generation !== generation ||
        canonical(published?.attribution) !== canonical(current?.attribution) ||
        published?.superseded !== current?.superseded ||
        canonical(diagnostic.sample) !== canonical(position.sample) ||
        (input.expectedVersion !== undefined && diagnostic.version !== input.expectedVersion) ||
        ageLimit <= 0 || diagnostic.observedAt > now || now.getTime() - diagnostic.observedAt.getTime() >= ageLimit,
    };
  }, { isolationLevel: 'RepeatableRead' });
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

    const attempt = await tx.brokerEvidenceAttempt.findFirstOrThrow({ where: { id: input.attemptId, accountId: input.accountId } });
    if (attempt.brokerAccountId !== account.brokerAccountId || attempt.environment !== account.environment) {
      throw new Error('Broker evidence scope changed');
    }
    const generation = await currentGeneration(tx, input.accountId);
    const latest = await tx.positionQuantityObservation.findFirst({
      where: { positionId: position.id }, orderBy: { version: 'desc' },
    });
    if (generation !== input.expectedGeneration || (latest?.version ?? 0n) !== input.expectedVersion) {
      throw new Error('Stale quantity diagnostic version');
    }
    if (!latest && !await tx.positionQuantityDiagnostic.findUnique({ where: { positionId: position.id } })) await tx.positionQuantityDiagnostic.create({
      data: { positionId: position.id, accountId: input.accountId, securityId: position.securityId,
        namespace, environment: account.environment, openedAt: position.openedAt },
    });
    return tx.positionQuantityObservation.create({
      data: { positionId: position.id, attemptId: attempt.id, version: 1n + (latest?.version ?? 0n), generation,
        state: 'UNVERIFIED', reason: 'DERIVE', sample: position.sample as Prisma.InputJsonObject, evidence: {} },
    });
  }, { isolationLevel: 'ReadCommitted' });
}
