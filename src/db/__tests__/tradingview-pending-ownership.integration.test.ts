import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDisposablePostgresDatabase } from './disposable-postgres.js';
import { createTradingViewGraphFixture } from './tradingview-graph.fixture.js';

const migration = '20261218120000_durable_pending_position_ownership';
const sourceUrl = process.env.DATABASE_URL;
const enabled = process.env.RUN_OWNERSHIP_SCHEMA_TESTS === '1' && sourceUrl;

(enabled ? describe : describe.skip)('M2.1A.1 ownership schema on a seeded migration 117 upgrade', () => {
  let database: Awaited<ReturnType<typeof createDisposablePostgresDatabase>>;
  let db: Client;
  let fixture: Awaited<ReturnType<typeof createTradingViewGraphFixture>>;
  let graph: Awaited<ReturnType<typeof fixture.admit>>;
  let conflictGraph: Awaited<ReturnType<typeof fixture.admit>>;
  let position: { id: number; openedAt: Date };
  let legacy: { id: number; openedAt: Date };
  let live: { id: number; openedAt: Date };
  let deadlocksBefore: number;

  const deploy = (args: string[]) => {
    const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', ...args], {
      env: { ...process.env, DATABASE_URL: database.url }, encoding: 'utf8', timeout: 180_000,
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
  };

  async function createPosition(accountId: number, securityId: number, symbol: string, status = 'open') {
    return (await db.query<{ id: number; openedAt: Date }>(`
      INSERT INTO "TrackedPosition" (broker,symbol,side,qty,"avgEntryPrice","currentPrice","marketValue",
        "costBasis","unrealizedPnL","unrealizedPnLPct",status,"rawPositionJson","securityId","tradingAccountId","updatedAt")
      VALUES ('alpaca',$1,'long',1,100,100,100,100,0,0,$2,'{}',$3,$4,now())
      RETURNING id,"openedAt"`, [symbol, status, securityId, accountId])).rows[0]!;
  }

  beforeAll(async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Ownership schema fixtures forbid broker network access'); }));
    database = await createDisposablePostgresDatabase(sourceUrl!, 'm211');
    await database.verify();
    mkdirSync(resolve('node_modules/.cache'), { recursive: true });
    const temp = mkdtempSync(resolve('node_modules/.cache/m211-'));
    try {
      const migrations = resolve(temp, 'migrations');
      for (const entry of readdirSync('prisma/migrations')) {
        if (entry !== migration) cpSync(resolve('prisma/migrations', entry), resolve(migrations, entry), { recursive: true });
      }
      const config = resolve(temp, 'prisma.config.ts');
      writeFileSync(config, `export default { schema: ${JSON.stringify(resolve('prisma/schema.prisma'))}, migrations: { path: ${JSON.stringify(migrations)} }, datasource: { url: process.env.DATABASE_URL } };`);
      deploy(['migrate', 'deploy', '--config', config]);
    } finally { rmSync(temp, { recursive: true, force: true }); }
    process.env.DATABASE_URL = database.url;
    db = new Client({ connectionString: database.url }); await db.connect();
    expect((await db.query('SELECT count(*)::int AS n FROM _prisma_migrations')).rows[0].n).toBe(117);
    fixture = await createTradingViewGraphFixture(db);
    graph = await fixture.admit('ownership-upgrade');
    position = await createPosition(fixture.paperId, graph.target.securityId, graph.target.symbol);
    conflictGraph = await fixture.admit('ownership-conflict-upgrade');
    legacy = await createPosition(fixture.paperId, conflictGraph.target.securityId, conflictGraph.target.symbol);
    const liveAccount = (await db.query(`INSERT INTO "TradingAccount" ("accountHolderUserId","displayName",environment,"updatedAt")
      VALUES ($1,'Legacy LIVE','LIVE',now()) RETURNING id`, [fixture.ownerId])).rows[0].id;
    const liveTarget = await fixture.createTarget({ grant: false });
    live = await createPosition(liveAccount, liveTarget.securityId, liveTarget.symbol);
    for (const id of [legacy.id, live.id]) await db.query(`INSERT INTO "PositionExitState" ("trackedPositionId","updatedAt") VALUES ($1,now())`, [id]);
    await db.query('ALTER DEFAULT PRIVILEGES GRANT INSERT, UPDATE, DELETE ON TABLES TO PUBLIC');
    deploy(['migrate', 'deploy']);
    deploy(['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code']);
    deadlocksBefore = await database.deadlockCount();
    expect(deadlocksBefore).toBe(0);
  }, 240_000);

  afterAll(async () => {
    await (await import('../../services/trading-account-workflow-lock.service.js')).closeTradingAccountWorkflowLockPool().catch(() => undefined);
    const { prisma } = await import('../prisma.js'); await prisma.$disconnect();
    await db?.end();
    try {
      if (database) {
        if (deadlocksBefore !== undefined) expect(await database.deadlockCount()).toBe(deadlocksBefore);
      }
    } finally {
      await database?.drop();
      process.env.DATABASE_URL = sourceUrl;
      vi.unstubAllGlobals();
    }
  });

  const insert = () => `INSERT INTO "TrackedPositionOwnership"
    ("trackedPositionId","tradingAccountId","securityId","episodeOpenedAt","firstObservationId","firstObservedAt",
     "firstObservationEvidence","identityEvidence","candidateClaimId","candidateOrderIntentId","transitionEvidence",state)
    VALUES ($1,$2,$3,$4,$5,now(),'{"quantity":"1"}','{}',$6,$7,'{"reason":"observed"}',$8) RETURNING *`;
  const params = (p = position, state = 'PENDING_MARKED_ORIGIN', candidate = graph) => [
    p.id, fixture.paperId, candidate.target.securityId, p.openedAt, randomUUID(), candidate.claimId, candidate.intentId, state,
  ];
  const transition = `UPDATE "TrackedPositionOwnership" SET state='OWNERSHIP_CONFLICT',
    "transitionEvidence"='{"reason":"contradictory observation"}' WHERE "trackedPositionId"=$1 AND version=1 RETURNING version`;

  async function blocked(waiter: Client, blocker: Client) {
    const waiterPid = (await waiter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    return { waiterPid, blockerPid };
  }
  async function waitForLock(waiterPid: number, blockerPid: number) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const row = (await db.query('SELECT $2::int = ANY(pg_blocking_pids($1)) AS waiting', [waiterPid, blockerPid])).rows[0];
      if (row.waiting) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Expected PostgreSQL lock wait did not occur');
  }

  it('preserves legacy PAPER/LIVE snapshots and leaves ownership empty after upgrade', async () => {
    expect((await db.query('SELECT count(*)::int AS n FROM _prisma_migrations')).rows[0].n).toBe(118);
    expect((await db.query('SELECT * FROM "TrackedPositionOwnership"')).rows).toEqual([]);
    const grants = await db.query(`SELECT acl.privilege_type FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relname IN ('TrackedPositionOwnership','TrackedPositionOwnershipTransition')
        AND acl.grantee=0 AND acl.privilege_type IN ('INSERT','UPDATE','DELETE')`);
    expect(grants.rows).toEqual([]);
    expect((await db.query('SELECT * FROM "PositionExitState" WHERE "trackedPositionId"=ANY($1)', [[legacy.id, live.id]])).rows).toHaveLength(2);
    expect((await db.query('SELECT public.b2_publication_authorized() AS publication, public.b2_fixture_closure_authorized() AS closure')).rows[0]).toEqual({ publication: false, closure: false });
  });

  it('rejects wrong episode, account, candidate, missing evidence and initial authority', async () => {
    for (const [index, value] of [[3, new Date(0)], [2, -1], [1, -1], [5, -1], [6, -1], [7, 'VERIFIED_MARKED_ORIGIN'], [7, 'TERMINAL_WITH_EVIDENCE']] as const) {
      const values = params(); values[index] = value;
      await expect(db.query(insert(), values)).rejects.toMatchObject({ code: expect.stringMatching(/^235(03|14)$/) });
    }
    const missingIdentityReference = insert()
      .replace('"transitionEvidence",state)', '"transitionEvidence","brokerAccountUuid",state)')
      .replace(',$8) RETURNING', ',gen_random_uuid(),$8) RETURNING');
    await expect(db.query(missingIdentityReference, params())).rejects.toMatchObject({ code: '23514' });
    await expect(db.query(insert(), params(legacy, 'PENDING_MARKED_ORIGIN', conflictGraph))).rejects.toMatchObject({ code: '23514' });
    const result = await db.query(insert(), params(legacy, 'OWNERSHIP_CONFLICT', conflictGraph));
    expect(result.rows[0].state).toBe('OWNERSHIP_CONFLICT');
    expect((await db.query('SELECT * FROM "PositionExitState" WHERE "trackedPositionId"=$1', [legacy.id])).rowCount).toBe(1);
  });

  it('rolls back head and history and retries with explicit unknown identities', async () => {
    await db.query('BEGIN');
    await db.query(insert(), params());
    expect((await db.query('SELECT version FROM "TrackedPositionOwnershipTransition" WHERE "trackedPositionId"=$1', [position.id])).rows).toEqual([{ version: 1 }]);
    await db.query('ROLLBACK');
    expect((await db.query('SELECT * FROM "TrackedPositionOwnership" WHERE "trackedPositionId"=$1', [position.id])).rowCount).toBe(0);
    const a = new Client({ connectionString: database.url }), b = new Client({ connectionString: database.url });
    await a.connect(); await b.connect();
    try {
      const pids = await blocked(b, a);
      await a.query('BEGIN');
      const result = await a.query(insert().replace('$5,now()', "$5,now()-interval '1 minute'"), params());
      expect(result.rows[0]).toMatchObject({ brokerAccountNumber: null, brokerAccountUuid: null, providerAssetId: null, version: 1 });
      const loser = b.query(insert(), params()).then(() => null, error => error);
      await waitForLock(pids.waiterPid, pids.blockerPid);
      await a.query('COMMIT');
      expect(await loser).toMatchObject({ code: '23505' });
    } finally { await a.query('ROLLBACK'); await a.end(); await b.end(); }
  });

  it('S29 rejects historical and contradictory episodes while preserving conflict evidence', async () => {
    const candidate = await fixture.admit('ownership-episode-admissibility');
    const historical = await createPosition(fixture.paperId, candidate.target.securityId, candidate.target.symbol, 'closed');
    const active = await createPosition(fixture.paperId, candidate.target.securityId, candidate.target.symbol, 'closing');
    const original = await db.query(`SELECT "createdAt" FROM "OrderIntent" WHERE id=$1`, [candidate.intentId]);
    await expect(db.query(insert(), params(historical, 'PENDING_MARKED_ORIGIN', candidate))).rejects.toMatchObject({ code: '23514' });
    await db.query(`UPDATE "TrackedPosition" SET "openedAt"=$2::timestamp-interval '1 millisecond' WHERE id=$1`, [active.id, original.rows[0].createdAt]);
    const older = { id: active.id, openedAt: new Date(original.rows[0].createdAt.getTime() - 1) };
    await expect(db.query(insert(), params(older, 'PENDING_MARKED_ORIGIN', candidate))).rejects.toMatchObject({ code: '23514' });
    await db.query(`UPDATE "TrackedPosition" SET "openedAt"=$2,"closedAt"=now() WHERE id=$1`, [active.id, active.openedAt]);
    await expect(db.query(insert(), params(active, 'PENDING_MARKED_ORIGIN', candidate))).rejects.toMatchObject({ code: '23514' });
    await db.query(`UPDATE "TrackedPosition" SET "closedAt"=NULL WHERE id=$1`, [active.id]);
    await db.query(`UPDATE "TrackedPosition" SET "openedAt"='infinity' WHERE id=$1`, [active.id]);
    const infinite = params(active, 'PENDING_MARKED_ORIGIN', candidate);
    infinite[3] = 'infinity';
    await expect(db.query(insert(), infinite)).rejects.toMatchObject({ code: '23514' });
    await db.query(`UPDATE "TrackedPosition" SET "openedAt"=$2 WHERE id=$1`, [active.id, active.openedAt]);
    await db.query('BEGIN');
    try {
      expect((await db.query(insert(), params(active, 'PENDING_MARKED_ORIGIN', candidate))).rowCount).toBe(1);
    } finally { await db.query('ROLLBACK'); }
    // Seed an incompatible attachment only inside this disposable rollback.
    await db.query('BEGIN');
    try {
      await db.query(`UPDATE "EntryExposureClaim" SET "trackedPositionId"=$2 WHERE id=$1`, [candidate.claimId, historical.id]);
      await db.query('SAVEPOINT incompatible_attachment');
      await expect(db.query(insert(), params(active, 'PENDING_MARKED_ORIGIN', candidate))).rejects.toMatchObject({ code: '23514' });
      await db.query('ROLLBACK TO SAVEPOINT incompatible_attachment');
      expect((await db.query(insert(), params(active, 'OWNERSHIP_CONFLICT', candidate))).rows[0].state).toBe('OWNERSHIP_CONFLICT');
      expect((await db.query(`SELECT "trackedPositionId" FROM "EntryExposureClaim" WHERE id=$1`, [candidate.claimId])).rows).toEqual([{ trackedPositionId: historical.id }]);
    } finally { await db.query('ROLLBACK'); }
    expect((await db.query(insert(), params(historical, 'OWNERSHIP_CONFLICT', candidate))).rows[0].state).toBe('OWNERSHIP_CONFLICT');
  });

  it.each(['COMMIT', 'ROLLBACK'] as const)('S28 serializes distinct episodes for the same candidate on %s', async outcome => {
    const candidate = await fixture.admit(`ownership-competing-${outcome}`);
    const first = await createPosition(fixture.paperId, candidate.target.securityId, candidate.target.symbol);
    const a = new Client({ connectionString: database.url }), b = new Client({ connectionString: database.url });
    await a.connect(); await b.connect();
    try {
      const pids = await blocked(b, a);
      await a.query('BEGIN');
      await a.query(insert(), params(first, 'PENDING_MARKED_ORIGIN', candidate));
      // Closing a local episode does not erase the pending candidate reservation.
      await db.query('BEGIN');
      await db.query("SET LOCAL lock_timeout='2s'");
      await db.query(`UPDATE "TrackedPosition" SET status='closed',"closedAt"=now() WHERE id=$1`, [first.id]);
      const second = await createPosition(fixture.paperId, candidate.target.securityId, candidate.target.symbol);
      await db.query('COMMIT');
      const contender = b.query(insert(), params(second, 'PENDING_MARKED_ORIGIN', candidate)).then(result => result, error => error);
      await waitForLock(pids.waiterPid, pids.blockerPid);
      await a.query(outcome);
      if (outcome === 'COMMIT') {
        expect(await contender).toMatchObject({ code: '23505', constraint: 'TrackedPositionOwnership_pending_candidate_key' });
        await db.query('BEGIN');
        await db.query(transition, [first.id]);
        await db.query(insert(), params(second, 'PENDING_MARKED_ORIGIN', candidate));
        await db.query('ROLLBACK');
        // The rolled-back transition must restore the original reservation.
        await expect(db.query(insert(), params(second, 'PENDING_MARKED_ORIGIN', candidate))).rejects.toMatchObject({ code: '23505' });
        await db.query('BEGIN');
        await db.query(transition, [first.id]);
        await db.query(insert(), params(second, 'OWNERSHIP_CONFLICT', candidate));
        await db.query('COMMIT');
        expect((await db.query(`SELECT state,version FROM "TrackedPositionOwnership" WHERE "candidateOrderIntentId"=$1 ORDER BY "trackedPositionId"`, [candidate.intentId])).rows).toEqual([
          { state: 'OWNERSHIP_CONFLICT', version: 2 }, { state: 'OWNERSHIP_CONFLICT', version: 1 },
        ]);
      } else {
        expect(await contender).toMatchObject({ rowCount: 1 });
        expect((await db.query(`SELECT "trackedPositionId" FROM "TrackedPositionOwnershipTransition" WHERE "candidateOrderIntentId"=$1`, [candidate.intentId])).rows).toEqual([{ trackedPositionId: second.id }]);
      }
    } finally { await db.query('ROLLBACK'); await a.query('ROLLBACK'); await a.end(); await b.end(); }
  });

  it('rejects whitespace-only supplied broker identities and references, preserving opaque values', async () => {
    const candidate = await fixture.admit('ownership-whitespace');
    const episode = await createPosition(fixture.paperId, candidate.target.securityId, candidate.target.symbol);
    const sql = insert().replace('"transitionEvidence",state)', '"transitionEvidence","brokerAccountNumber","brokerAccountUuid","providerAssetId",state)')
      .replace("'{}',$6", '$9::jsonb,$6').replace(',$8) RETURNING', ',$10,gen_random_uuid(),gen_random_uuid(),$8) RETURNING');
    const evidence = { accountNumberReference: 'number/evidence', accountUuidReference: 'uuid/evidence', assetReference: 'asset/evidence' };
    for (const blank of ['', '   ', '\t', '\n', '\r\n', ' \t\r\n\v\f ', '\u0085\u00a0\u2003\u202f\u3000']) {
      await expect(db.query(sql, [...params(episode, 'PENDING_MARKED_ORIGIN', candidate), evidence, blank])).rejects.toMatchObject({ code: '23514' });
      for (const key of Object.keys(evidence)) {
        await expect(db.query(sql, [...params(episode, 'PENDING_MARKED_ORIGIN', candidate), { ...evidence, [key]: blank }, 'opaque-account'])).rejects.toMatchObject({ code: '23514' });
      }
    }
    const opaque = ' \tAcct:01\r\n ';
    const validEvidence = { accountNumberReference: opaque, accountUuidReference: opaque, assetReference: opaque };
    const result = await db.query(sql, [...params(episode, 'PENDING_MARKED_ORIGIN', candidate), validEvidence, opaque]);
    expect(result.rows[0]).toMatchObject({ brokerAccountNumber: opaque, identityEvidence: validEvidence });
  });

  it('rejects forged state, provenance, history, deletion and version changes', async () => {
    for (const sql of [
      `UPDATE "TrackedPositionOwnership" SET state='VERIFIED_MARKED_ORIGIN'`,
      `UPDATE "TrackedPositionOwnership" SET state='TERMINAL_WITH_EVIDENCE'`,
      `UPDATE "TrackedPositionOwnership" SET version=99`,
      `UPDATE "TrackedPositionOwnership" SET "firstObservationId"=gen_random_uuid()`,
      `UPDATE "TrackedPositionOwnership" SET "candidateClaimId"=-1`,
      `UPDATE "TrackedPositionOwnershipTransition" SET evidence='{}'`,
      `DELETE FROM "TrackedPositionOwnershipTransition"`,
      `DELETE FROM "TrackedPositionOwnership"`,
      `TRUNCATE "TrackedPositionOwnership", "TrackedPositionOwnershipTransition"`,
      `INSERT INTO "TrackedPositionOwnershipTransition" SELECT "trackedPositionId",99,"candidateOrderIntentId",state,state,"transitionEvidence","recordedAt" FROM "TrackedPositionOwnership"`,
    ]) await expect(db.query(sql)).rejects.toMatchObject({ code: '23514' });
  });

  it('serializes concurrent version advances and retains exactly one prior-state edge', async () => {
    const a = new Client({ connectionString: database.url }), b = new Client({ connectionString: database.url });
    await a.connect(); await b.connect();
    try {
      // A head-only state advance must not reacquire earlier parent locks.
      // Hold the referenced parent keys on an independent transaction.
      await db.query('BEGIN');
      await db.query('SELECT id FROM "TradingAccount" WHERE id=$1 FOR UPDATE', [fixture.paperId]);
      await db.query('SELECT id FROM "OrderIntent" WHERE id=$1 FOR UPDATE', [graph.intentId]);
      await db.query('SELECT id FROM "EntryExposureClaim" WHERE id=$1 FOR UPDATE', [graph.claimId]);
      await db.query('SELECT id FROM "ExternalSignalEntryExecutionObligation" WHERE id=$1 FOR UPDATE', [graph.obligationId]);
      await db.query('SELECT id FROM "TrackedPosition" WHERE id=$1 FOR UPDATE', [position.id]);
      const pids = await blocked(b, a);
      await a.query('BEGIN');
      await a.query("SET LOCAL lock_timeout='2s'");
      expect((await a.query(transition, [position.id])).rows).toEqual([{ version: 2 }]);
      const loser = b.query(transition, [position.id]);
      await waitForLock(pids.waiterPid, pids.blockerPid);
      await a.query('COMMIT');
      expect((await loser).rowCount).toBe(0);
      await db.query('ROLLBACK');
      expect((await db.query(`SELECT version,"priorState","nextState" FROM "TrackedPositionOwnershipTransition"
        WHERE "trackedPositionId"=$1 ORDER BY version`, [position.id])).rows).toEqual([
        { version: 1, priorState: null, nextState: 'PENDING_MARKED_ORIGIN' },
        { version: 2, priorState: 'PENDING_MARKED_ORIGIN', nextState: 'OWNERSHIP_CONFLICT' },
      ]);
      await expect(db.query(`UPDATE "TrackedPositionOwnership" SET state='PENDING_MARKED_ORIGIN' WHERE "trackedPositionId"=$1`, [position.id])).rejects.toMatchObject({ code: '23514' });
    } finally { await db.query('ROLLBACK'); await a.query('ROLLBACK'); await a.end(); await b.end(); }
  });

  it('pins original episode identity through the parent reference', async () => {
    await expect(db.query(`UPDATE "TrackedPosition" SET "openedAt"="openedAt"+interval '1 second' WHERE id=$1`, [position.id])).rejects.toMatchObject({ code: '23503' });
  });

  it('retains the verified opening uniqueness anchor even after terminal disposition', async () => {
    // The production guard unconditionally denies these states. Simulate only
    // the future states inside a rolled-back disposable database transaction.
    await database.verify();
    await db.query('BEGIN');
    try {
      const other = await createPosition(fixture.paperId, graph.target.securityId, graph.target.symbol, 'closed');
      await db.query(insert(), params(other, 'OWNERSHIP_CONFLICT'));
      await db.query('ALTER TABLE "TrackedPositionOwnership" DISABLE TRIGGER "TrackedPositionOwnership_guard"');
      const simulate = (id: number, state: string) => db.query(`UPDATE "TrackedPositionOwnership"
        SET state=$2, version=version+1, "transitionEvidence"='{"fixture":true}', "recordedAt"=clock_timestamp()
        WHERE "trackedPositionId"=$1`, [id, state]);
      await simulate(position.id, 'VERIFIED_MARKED_ORIGIN');
      await simulate(position.id, 'TERMINAL_WITH_EVIDENCE');
      await db.query('SAVEPOINT duplicate_opening');
      await expect(simulate(other.id, 'VERIFIED_MARKED_ORIGIN')).rejects.toMatchObject({
        code: '23505', constraint: 'TrackedPositionOwnershipTransition_verified_opening_key',
      });
      await db.query('ROLLBACK TO SAVEPOINT duplicate_opening');
      await db.query('ALTER TABLE "TrackedPositionOwnership" ENABLE TRIGGER "TrackedPositionOwnership_guard"');
      await db.query('SAVEPOINT terminal_reopen');
      await expect(db.query(`UPDATE "TrackedPositionOwnership" SET state='OWNERSHIP_CONFLICT'
        WHERE "trackedPositionId"=$1`, [position.id])).rejects.toMatchObject({ code: '23514' });
      await db.query('ROLLBACK TO SAVEPOINT terminal_reopen');
    } finally {
      await db.query('ROLLBACK');
    }
    expect((await db.query('SELECT state,version FROM "TrackedPositionOwnership" WHERE "trackedPositionId"=$1',
      [position.id])).rows).toEqual([{ state: 'OWNERSHIP_CONFLICT', version: 2 }]);
  });
});
