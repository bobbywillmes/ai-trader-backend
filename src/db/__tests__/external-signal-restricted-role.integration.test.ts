import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTradingViewGraphFixture } from './tradingview-graph.fixture.js';
import { SECURITY_MANIFEST } from '../../services/database-security-manifest.js';
import { assessDatabaseSecurity, compareWithManifest, CRITICAL_TRIGGERS, readSecurityCatalog, type SecurityReadinessMode } from '../../services/database-security-readiness.service.js';

vi.mock('../../services/risk-gate.service.js', () => ({
  evaluateOrderRisk: vi.fn(async () => ({ allowed: true, statusCode: 200, reason: 'allowed', details: { rule: 'restricted-role' } })),
  logRiskGateBlockedOrder: vi.fn(async () => undefined),
}));

// Roles are cluster-wide, so this suite runs only against a throwaway PostgreSQL server: it creates
// and drops ai_trader_migrator and ai_trader_app. Never enable it against a persistent cluster.
const enabled = process.env.RUN_RESTRICTED_ROLE_TESTS === '1' && process.env.DATABASE_URL;

const TRUSTED_PATH = 'search_path=pg_catalog, public, pg_temp';
const DIGEST = 'public.b2_local_digest(integer,integer,integer,timestamp,uuid)';
const DIGEST_IDENTITY = 'b2_local_digest(account_id integer, position_id integer, security_id integer, opened_at timestamp without time zone, epoch_id uuid)';
// The catalog audit: every function the application schema owns, other than extension members and C or
// internal routines, must carry exactly the trusted function-level path.
const applicationFunctions = `FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
  WHERE n.nspname='public' AND p.prokind IN ('f','p') AND l.lanname NOT IN ('c','internal')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')`;
const unpinnedFunctionsSql = `SELECT p.oid::regprocedure::text AS fn, p.proconfig ${applicationFunctions} AND NOT ('${TRUSTED_PATH}' = ANY (coalesce(p.proconfig, ARRAY[]::text[])))`;
const unauthorizedConfigurationsSql = `SELECT p.oid::regprocedure::text AS fn, p.proconfig ${applicationFunctions}
  AND p.proconfig IS DISTINCT FROM CASE WHEN p.oid = to_regprocedure('${DIGEST}')
    THEN ARRAY['${TRUSTED_PATH}', 'jit=off'] ELSE ARRAY['${TRUSTED_PATH}'] END ORDER BY 1`;
const releaseSql = `UPDATE public."EntryExposureClaim" SET status='RELEASED',"releasedAt"=now(),"releaseReason"='hostile' WHERE id=$1`;
const resetLifecycleSql = `UPDATE public."OrderIntent" SET status='pending' WHERE id=$1`;
const GUARDS = ['external_signal_exposure_claim_c2_guard()', 'external_signal_order_intent_dispatch_quarantine()'];

(enabled ? describe : describe.skip)('least-privilege runtime role (disposable cluster only)', () => {
  const database = `restricted_${randomUUID().replaceAll('-', '')}`;
  const password = randomUUID();
  const sourceUrl = process.env.DATABASE_URL!;
  const fetchSpy = vi.fn(async () => { throw new Error('Restricted-role tests forbid broker network access'); });
  let admin: Client, superDb: Client, app: Client;
  let fixture: Awaited<ReturnType<typeof createTradingViewGraphFixture>>;

  const urlFor = (role: string) => { const url = new URL(sourceUrl); url.username = role; url.password = password; url.pathname = `/${database}`; url.searchParams.delete('schema'); return url.toString(); };
  const superUrl = () => { const url = new URL(sourceUrl); url.pathname = `/${database}`; url.searchParams.delete('schema'); return url.toString(); };

  beforeAll(async () => {
    vi.stubGlobal('fetch', fetchSpy);
    admin = new Client({ connectionString: sourceUrl }); await admin.connect();
    for (const role of ['ai_trader_migrator', 'ai_trader_app']) await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    await admin.query(`CREATE DATABASE "${database}" OWNER ai_trader_migrator`);
    const migrated = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: urlFor('ai_trader_migrator') }, encoding: 'utf8', timeout: 180_000 });
    expect(migrated.status, `${migrated.stderr}\n${migrated.stdout}`).toBe(0);
    const migrator = new Client({ connectionString: urlFor('ai_trader_migrator') }); await migrator.connect();
    await migrator.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8'));
    await migrator.end();
    superDb = new Client({ connectionString: superUrl() }); await superDb.connect();
    process.env.DATABASE_URL = urlFor('ai_trader_app');
    app = new Client({ connectionString: urlFor('ai_trader_app') }); await app.connect();
    fixture = await createTradingViewGraphFixture(app);
  }, 240_000);

  afterAll(async () => {
    await (await import('../../services/trading-account-workflow-lock.service.js')).closeTradingAccountWorkflowLockPool().catch(() => undefined);
    const { prisma } = await import('../prisma.js'); await prisma.$disconnect();
    await app?.end(); await superDb?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      for (const role of ['ai_trader_migrator', 'ai_trader_app']) await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
    process.env.DATABASE_URL = sourceUrl;
    vi.unstubAllGlobals();
  });

  it('denies runtime reads of protected B2 tables', async () => {
    const { rows } = await superDb.query(`SELECT format('%I.%I', schemaname, tablename) AS name
      FROM pg_tables WHERE schemaname='public' AND starts_with(tablename, 'PaperAssurance') ORDER BY tablename`);
    expect(rows.length).toBeGreaterThan(0);
    for (const { name } of rows) {
      await expect(app.query(`SELECT 1 FROM ${name} LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('keeps pending ownership relations read-only for the restricted runtime', async () => {
    for (const table of ['TrackedPositionOwnership', 'TrackedPositionOwnershipTransition']) {
      expect((await app.query(`SELECT * FROM "${table}"`)).rowCount).toBe(0);
      for (const sql of [
        `INSERT INTO "${table}" DEFAULT VALUES`,
        `UPDATE "${table}" SET version=1`,
        `DELETE FROM "${table}"`,
        `TRUNCATE "${table}"`,
        `ALTER TABLE "${table}" DISABLE TRIGGER ALL`,
      ]) await expect(app.query(sql)).rejects.toMatchObject({ code: '42501' });
    }
  });
  it('holds no administrative attribute, membership or table ownership', async () => {
    expect((await app.query(`SELECT rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows[0])
      .toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false });
    expect((await app.query(`SELECT count(*)::int n FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=current_user`)).rows[0].n).toBe(0);
    expect((await app.query(`SELECT count(*)::int n FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner WHERE r.rolname=current_user AND c.relkind IN ('r','S','v','m')`)).rows[0].n).toBe(0);
    expect((await app.query(`SELECT count(*)::int n FROM information_schema.role_table_grants WHERE grantee=current_user AND privilege_type NOT IN ('SELECT','INSERT','UPDATE','DELETE')`)).rows[0].n).toBe(0);
  });

  it.each([
    ['disable a guard trigger', `ALTER TABLE "EntryExposureClaim" DISABLE TRIGGER "EntryExposureClaim_external_signal_c2_guard"`],
    ['drop a guard trigger', `DROP TRIGGER "EntryExposureClaim_external_signal_c2_guard" ON "EntryExposureClaim"`],
    ['replace a guard function', `CREATE OR REPLACE FUNCTION external_signal_c2_delivery_event_fence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`],
    ['bypass triggers by replication role', `SET session_replication_role='replica'`],
    ['truncate evidence', `TRUNCATE "EntryExposureClaimEvent"`],
    ['create a table', `CREATE TABLE restricted_probe (id integer)`],
    ['read migration history', `SELECT * FROM "_prisma_migrations"`],
    ['create a role', `CREATE ROLE restricted_probe`],
    ['create a database', `CREATE DATABASE restricted_probe`],
  ])('cannot %s', async (_label, sql) => {
    await expect(app.query(sql)).rejects.toThrow(/permission denied|must be owner|must be superuser/);
  });

  it('migrates fresh without superuser and leaves the schema without Prisma drift', () => {
    const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'], { env: { ...process.env, DATABASE_URL: urlFor('ai_trader_migrator') }, encoding: 'utf8', timeout: 60_000 });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
  }, 70_000);

  it('enforces B1 causal publication and restrictive references for the runtime role', async () => {
    const symbol = 'B1-' + randomUUID();
    const users = (await app.query(`INSERT INTO "User" (email,"platformRole","updatedAt")
      VALUES ($1,'SYSTEM_OWNER',now()),($2,'SYSTEM_OWNER',now()) RETURNING id`,
    [symbol + '@example.invalid', symbol + '-foreign@example.invalid'])).rows;
    const accounts = (await app.query(`INSERT INTO "TradingAccount" ("accountHolderUserId","displayName","brokerAccountId","updatedAt")
      VALUES ($1,$2,$2,now()),($3,$4,$4,now()) RETURNING id`, [users[0].id, symbol, users[1].id, symbol + '-foreign'])).rows;
    const [account, other] = accounts.map(row => row.id);
    const security = (await app.query(`INSERT INTO "Security" (symbol,name,"assetType","updatedAt")
      VALUES ($1,$1,'STOCK',now()) RETURNING id`, [symbol])).rows[0].id;
    const position = (await app.query(`INSERT INTO "TrackedPosition"
      (broker,symbol,side,qty,"avgEntryPrice","currentPrice","marketValue","costBasis","unrealizedPnL","unrealizedPnLPct",
        "rawPositionJson","securityId","tradingAccountId","openedAt","lastSyncedAt","updatedAt")
      VALUES ('alpaca',$1,'long',10,10,10,100,100,0,0,'{"qty":"10"}',$2,$3,'2026-01-01','2026-01-02',now())
      RETURNING id`, [symbol, security, account])).rows[0].id;
    const attempt = randomUUID();
    const providerQuery = { endpoint: '/v2/account/activities', direction: 'asc', contract: 1, pageSize: 1,
      after: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z' };
    await app.query(`INSERT INTO "BrokerEvidenceAttempt" (id,"accountId","brokerAccountId",namespace,environment,query)
      VALUES ($1,$2,$3,'ALPACA_TRADING','PAPER',$4)`, [attempt, account, symbol, providerQuery]);
    const factSql = `INSERT INTO "BrokerEvidenceFact" ("accountId","brokerAccountId",namespace,environment,"activityId",digest,facts)
      VALUES ($1,$2,'ALPACA_TRADING','PAPER','activity','fake-digest',$3) RETURNING id`;
    const payload = { id: 'activity', activity_type: 'FILL', order_id: 'unlinked', symbol, qty: '10',
      side: 'buy', transaction_time: '2026-01-01T12:00:00Z' };
    const foreignFact = (await app.query(factSql, [other, symbol + '-foreign', payload])).rows[0].id;
    const fact = (await app.query(factSql, [account, symbol, payload])).rows[0].id;
    const page = `INSERT INTO "BrokerEvidencePage" ("attemptId",sequence,next,"factIds","responseHash","requestedAt","receivedAt")
      VALUES ($1,1,'activity',$2,repeat('0',64),now(),now())`;
    await expect(app.query(page, [attempt, [foreignFact]])).rejects.toThrow('B1 fact outside acquisition scope');
    await app.query(page, [attempt, [fact]]);
    await expect(app.query(`INSERT INTO "BrokerEvidenceTerminal" ("attemptId",outcome) VALUES ($1,'TRAVERSAL_EXHAUSTED')`, [attempt]))
      .rejects.toThrow('Invalid B1 terminal cause');
    await app.query(`INSERT INTO "BrokerEvidenceTerminal" ("attemptId",outcome) VALUES ($1,'PAGE_CAP')`, [attempt]);
    const episode = `INSERT INTO "PositionQuantityDiagnostic" ("positionId","accountId","securityId","openedAt",namespace,environment)
      VALUES ($1,$2,$3,'2026-01-01','ALPACA_TRADING','PAPER')`;
    await expect(app.query(episode, [position, other, security])).rejects.toThrow('Invalid B1 episode scope');
    await app.query(episode, [position, account, security]);
    const observation = `INSERT INTO "PositionQuantityObservation"
      ("attemptId","positionId",version,generation,state,reason,sample,evidence,attributable)
      SELECT $1,id,1,3,'UNVERIFIED',$3,jsonb_build_object('status',status,'qty',qty,'lastSyncedAt',"lastSyncedAt",
        'closedAt',"closedAt",'rawPositionJson',"rawPositionJson"),$4,$5 FROM "TrackedPosition" WHERE id=$2
      RETURNING state,evidence,attributable`;
    await expect(app.query(observation, [attempt, position, 'INCOMPLETE_ACQUISITION', { incomplete: false }, 10]))
      .rejects.toThrow('classification is database derived');
    expect((await app.query(observation, [attempt, position, 'DERIVE', {}, null])).rows[0])
      .toMatchObject({ state: 'HELD', evidence: { incomplete: true }, attributable: null });
    for (const reason of ['TRAVERSAL_EXHAUSTED', 'FACT_VERSION_ADDED', 'PAGE_SCOPE_OBSERVED', 'ACTIVITY_DISAPPEARED']) {
      await expect(app.query(`INSERT INTO "BrokerEvidenceGeneration" ("accountId",version,reason,evidence)
        VALUES ($1,4,$2,'{}')`, [account, reason])).rejects.toThrow('Invalid B1 generation cause');
    }
    const comparison = randomUUID();
    await app.query(`INSERT INTO "BrokerEvidenceAttempt" (id,"accountId","brokerAccountId",namespace,environment,query)
      VALUES ($1,$2,$3,'ALPACA_TRADING','PAPER',$4)`, [comparison, account, symbol, providerQuery]);
    await app.query(`INSERT INTO "BrokerEvidencePage" ("attemptId",sequence,"factIds","responseHash","requestedAt","receivedAt")
      VALUES ($1,1,'{}',repeat('0',64),now(),now())`, [comparison]);
    await app.query(`INSERT INTO "BrokerEvidenceTerminal" ("attemptId",outcome) VALUES ($1,'TRAVERSAL_EXHAUSTED')`, [comparison]);
    expect((await app.query(`SELECT version, reason FROM "BrokerEvidenceGeneration" WHERE "accountId"=$1 ORDER BY version`, [account])).rows)
      .toEqual([{ version: '1', reason: 'FACT_VERSION_ADDED' }, { version: '2', reason: 'PAGE_SCOPE_OBSERVED' },
        { version: '3', reason: 'PAGE_CAP' }, { version: '4', reason: 'ACTIVITY_DISAPPEARED' }]);
    const afterComparison = observation.replace('id,1,3', 'id,2,4');
    await expect(app.query(afterComparison, [comparison, position, 'PROVIDER_COMPLETENESS_UNPROVEN', { conflict: false }, null]))
      .rejects.toThrow('classification is database derived');
    expect((await app.query(afterComparison, [comparison, position, 'DERIVE', {}, null])).rows[0])
      .toMatchObject({ state: 'HELD', evidence: { disappearance: true, conflict: true }, attributable: null });
    await expect(app.query(`DELETE FROM "TradingAccount" WHERE id=$1`, [account])).rejects.toThrow(/foreign key/);
    await expect(app.query(`DELETE FROM "TrackedPosition" WHERE id=$1`, [position])).rejects.toThrow(/foreign key/);
    await expect(app.query(`UPDATE "TrackedPosition" SET "openedAt" = now() WHERE id=$1`, [position])).rejects.toThrow(/foreign key/);
    await expect(app.query(`UPDATE "BrokerEvidenceFact" SET digest='rewrite' WHERE id=$1`, [fact])).rejects.toThrow(/append-only/);
    await expect(app.query(`TRUNCATE "BrokerEvidencePageFact"`)).rejects.toThrow(/permission denied/);
    await expect(app.query(`ALTER TABLE "PositionQuantityObservation" DISABLE TRIGGER ALL`)).rejects.toThrow(/must be owner/);
    await expect(app.query(`ALTER TYPE "QuantityDiagnosticState" ADD VALUE 'VERIFIED'`)).rejects.toThrow(/must be owner/);
    await app.query(`UPDATE "TradingAccount" SET "brokerAccountId"=$2 WHERE id=$1`, [account, randomUUID()]);
    await expect(app.query(observation.replace('id,1,3', 'id,3,4'), [attempt, position, 'DERIVE', {}, null]))
      .rejects.toThrow('Invalid B1 acquisition scope for diagnostic');
  });

  it('cuts a superuser-owned database over, keeps Prisma history usable, and rolls back without schema work', async () => {
    const cutover = `restricted_cutover_${randomUUID().replaceAll('-', '')}`;
    const adminUrl = new URL(sourceUrl); adminUrl.pathname = `/${cutover}`; adminUrl.searchParams.delete('schema');
    const roleUrl = (role: string) => { const url = new URL(adminUrl); url.username = role; url.password = password; return url.toString(); };
    await admin.query(`CREATE DATABASE "${cutover}"`);
    const prismaCli = (args: string[], url: string) => spawnSync(process.execPath, ['node_modules/prisma/build/index.js', ...args], { env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8', timeout: 180_000 });
    const superuser = new Client({ connectionString: adminUrl.toString() }); let migrator: Client | null = null, runtime: Client | null = null;
    try {
      const superMigrated = prismaCli(['migrate', 'deploy'], adminUrl.toString());
      expect(superMigrated.status, superMigrated.stderr).toBe(0);
      await superuser.connect();
      await superuser.query(await readFile('docs/database/least-privilege-cutover.sql', 'utf8'));
      migrator = new Client({ connectionString: roleUrl('ai_trader_migrator') }); await migrator.connect();
      await migrator.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8'));
      expect((await superuser.query(`SELECT c.relname,pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_depend d ON d.objid=c.oid AND d.classid='pg_class'::regclass AND d.deptype IN ('a','i','e') WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S') AND d.objid IS NULL AND pg_get_userbyid(c.relowner)<>'ai_trader_migrator'`)).rows).toEqual([]);
      // Database-level privilege change: the cutover runs it as the superuser that owns this database.
      await superuser.query(await readFile('docs/database/least-privilege-temporary-revocation.sql', 'utf8'));
      expect((await superuser.query(`SELECT has_database_privilege('ai_trader_app', current_database(), 'TEMPORARY') AS app, has_database_privilege('ai_trader_migrator', current_database(), 'TEMPORARY') AS migrator`)).rows[0]).toEqual({ app: false, migrator: true });
      expect(prismaCli(['migrate', 'deploy'], roleUrl('ai_trader_migrator')).status).toBe(0);
      expect(prismaCli(['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'], roleUrl('ai_trader_migrator')).status).toBe(0);

      // A later migration by the migrator can replace a guard and gets application grants by default.
      // CREATE OR REPLACE discards function settings, so a replacing migration must restate the path.
      await migrator.query(`CREATE OR REPLACE FUNCTION external_signal_stale_admission_elapsed(observed_utc timestamp, at_instant timestamptz) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$ SELECT (observed_utc AT TIME ZONE 'UTC') <= at_instant - interval '15 minutes' $$`);
      await migrator.query(`CREATE TABLE future_migration_probe (id serial PRIMARY KEY)`);
      runtime = new Client({ connectionString: roleUrl('ai_trader_app') }); await runtime.connect();
      await runtime.query(`INSERT INTO future_migration_probe DEFAULT VALUES`);
      await expect(runtime.query(`CREATE TEMP TABLE "OrderIntent" (id integer)`)).rejects.toThrow(/permission denied to create temporary tables/);
      // Every application function, including ones the cutover transferred, keeps the trusted path.
      expect((await superuser.query(unpinnedFunctionsSql)).rows).toEqual([]);
      await expect(runtime.query(`ALTER TABLE "EntryExposureClaim" DISABLE TRIGGER "EntryExposureClaim_external_signal_c2_guard"`)).rejects.toThrow(/must be owner/);

      // Rollback is only restoring the previous credential, which still has full access.
      await superuser.query(`ALTER TABLE "EntryExposureClaim" DISABLE TRIGGER "EntryExposureClaim_external_signal_c2_guard"`);
      await superuser.query(`ALTER TABLE "EntryExposureClaim" ENABLE TRIGGER "EntryExposureClaim_external_signal_c2_guard"`);
      expect((await superuser.query(`SELECT count(*)::int n FROM future_migration_probe`)).rows[0].n).toBe(1);
    } finally {
      await runtime?.end(); await migrator?.end(); await superuser.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS "${cutover}" WITH (FORCE)`);
    }
  }, 240_000);

  describe('temporary-table shadowing (Phase 4A.2C3A security correction)', () => {
    const attackers: Client[] = [];
    let counter = 0; const next = () => ++counter;
    const connect = async (role = 'ai_trader_app', sessionSql?: string) => {
      const client = new Client({ connectionString: urlFor(role) }); await client.connect(); attackers.push(client);
      if (sessionSql) await client.query(sessionSql);
      return client;
    };
    afterAll(async () => { await Promise.all(attackers.map(client => client.end().catch(() => undefined))); });
    const shadow = async (client: Client, tables: string[]) => {
      for (const table of tables) await client.query(`CREATE TEMP TABLE "${table}" (LIKE public."${table}")`);
    };
    const runtimeReadableTables = async () => (await app.query(`SELECT tablename FROM pg_tables
      WHERE schemaname='public' AND tablename<>'_prisma_migrations'
        AND has_table_privilege(format('%I.%I', schemaname, tablename), 'SELECT') ORDER BY 1`)).rows.map(row => row.tablename as string);
    const claimState = async (claimId: number) => (await app.query(`SELECT status,"releasedAt" IS NOT NULL AS released FROM "EntryExposureClaim" WHERE id=$1`, [claimId])).rows[0];
    const intentStatus = async (intentId: number) => (await app.query(`SELECT status FROM "OrderIntent" WHERE id=$1`, [intentId])).rows[0].status as string;
    const attempt = (client: Client, sql: string, id: number) => client.query(sql, [id]).then(() => null, (error: Error) => error);
    const uncertainSql = `INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'BROKER_DELIVERY_UNCERTAIN','{}')`;

    /** Attack A: a claimed intent with recorded uncertain delivery, released while OrderIntent is shadowed. */
    const attackA = async (client: Client, label: string, tables: string[]) => {
      const graph = await fixture.admit(label); await fixture.workerClaim(graph);
      await app.query(uncertainSql, [graph.claimId]);
      await shadow(client, tables);
      return { error: await attempt(client, releaseSql, graph.claimId), claim: await claimState(graph.claimId) };
    };
    /** Attack B: a worker-owned submitting intent moved back to pending while the event and worker-claim tables are shadowed. */
    const attackB = async (client: Client, label: string, tables: string[]) => {
      const graph = await fixture.admit(label); await fixture.workerClaim(graph);
      await shadow(client, tables);
      return { error: await attempt(client, resetLifecycleSql, graph.intentId), intent: await intentStatus(graph.intentId) };
    };
    const HERMES_A = ['OrderIntent'], HERMES_B = ['EntryExposureClaimEvent', 'ExternalSignalBrokerWorkerClaim'];
    const sessionModes: Array<[string, string | undefined]> = [['the default session path', undefined], ['a hostile session path that searches pg_temp first', 'SET search_path = pg_temp, public'], ['a session path containing only pg_temp', 'SET search_path = pg_temp']];
    const unpinGuards = async () => { for (const fn of GUARDS) await superDb.query(`ALTER FUNCTION ${fn} RESET search_path`); };
    const repinGuards = async () => { for (const fn of GUARDS) await superDb.query(`ALTER FUNCTION ${fn} SET search_path = pg_catalog, public, pg_temp`); };

    it('verifies the attack environment is real: the application role can shadow relations while TEMPORARY is inherited from PUBLIC', async () => {
      expect((await app.query(`SELECT has_database_privilege(current_user, current_database(), 'TEMPORARY') AS temporary`)).rows[0].temporary).toBe(true);
      const client = await connect();
      await shadow(client, ['OrderIntent']);
      expect((await client.query(`SELECT (SELECT count(*)::int FROM "OrderIntent") AS visible, to_regclass('"OrderIntent"')::oid <> 'public."OrderIntent"'::regclass::oid AS shadowed`)).rows[0]).toEqual({ visible: 0, shadowed: true });
    });

    it('audits the catalog: every application function pins exactly the trusted path, none is SECURITY DEFINER, ownership is unchanged', async () => {
      expect((await superDb.query(unpinnedFunctionsSql)).rows).toEqual([]);
      const counted = (await superDb.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE l.lanname='plpgsql')::int AS plpgsql, count(*) FILTER (WHERE p.prosecdef)::int AS definers, count(*) FILTER (WHERE pg_get_userbyid(p.proowner)<>'ai_trader_migrator')::int AS foreign_owner ${applicationFunctions}`)).rows[0];
      const reviewed = Object.values(SECURITY_MANIFEST.functions);
      expect(counted).toEqual({
        total: reviewed.length,
        plpgsql: reviewed.filter(fn => fn.language === 'plpgsql').length,
        definers: 0, foreign_owner: 0,
      });
      expect((await superDb.query(unauthorizedConfigurationsSql)).rows).toEqual([]);
    });

    it('closes nested name resolution: every application function that another application function calls is itself pinned', async () => {
      const edges = (await superDb.query(`SELECT caller.proname AS caller, callee.proname AS callee, caller.proconfig IS NOT NULL AND callee.proconfig IS NOT NULL AS both_pinned
        FROM pg_proc caller JOIN pg_namespace cn ON cn.oid=caller.pronamespace
        JOIN pg_proc callee ON callee.pronamespace=caller.pronamespace AND callee.oid<>caller.oid
        WHERE cn.nspname='public' AND caller.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('plpgsql','sql'))
          AND callee.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('plpgsql','sql'))
          AND caller.prosrc ~ ('\\m' || callee.proname || '\\s*\\(')`)).rows;
      expect(edges.length).toBeGreaterThan(0);
      expect(edges.filter(edge => !edge.both_pinned)).toEqual([]);
    });

    it('negative control: without the function-level path, both original attacks succeed against this schema', async () => {
      try {
        await unpinGuards();
        const a = await attackA(await connect(), `control-a-${next()}`, HERMES_A);
        expect(a.error).toBeNull(); expect(a.claim.released).toBe(true);
        const b = await attackB(await connect(), `control-b-${next()}`, HERMES_B);
        expect(b.error).toBeNull(); expect(b.intent).toBe('pending');
      } finally { await repinGuards(); }
      expect((await superDb.query(unpinnedFunctionsSql)).rows).toEqual([]);
    });

    it.each(sessionModes)('Attack A (uncertain-delivery release) is rejected with TEMPORARY available, under %s', async (_label, sessionSql) => {
      const result = await attackA(await connect('ai_trader_app', sessionSql), `attack-a-${next()}`, HERMES_A);
      expect(result.error?.message).toMatch(/current uncontradicted|possible-delivery/);
      expect(result.claim).toEqual({ status: 'ENTRY_SUBMITTING', released: false });
    });

    it.each(sessionModes)('Attack B (submitting to pending reset) is rejected with TEMPORARY available, under %s', async (_label, sessionSql) => {
      const result = await attackB(await connect('ai_trader_app', sessionSql), `attack-b-${next()}`, HERMES_B);
      expect(result.error?.message).toMatch(/quarantined/);
      expect(result.intent).toBe('submitting');
    });

    it('rejects both attacks even when every runtime-readable application relation is shadowed by an empty temporary table', async () => {
      const tables = await runtimeReadableTables();
      expect(tables).not.toContain('PaperAssuranceActiveEpoch');
      expect(tables.length).toBeGreaterThan(100);
      const a = await attackA(await connect('ai_trader_app', 'SET search_path = pg_temp, public'), `shadow-all-a-${next()}`, tables);
      expect(a.error?.message).toMatch(/current uncontradicted|possible-delivery/);
      expect(a.claim).toEqual({ status: 'ENTRY_SUBMITTING', released: false });
      const b = await attackB(await connect('ai_trader_app', 'SET search_path = pg_temp, public'), `shadow-all-b-${next()}`, tables);
      expect(b.error?.message).toMatch(/quarantined/);
      expect(b.intent).toBe('submitting');
    });

    it('refuses the TEMPORARY revocation to the runtime role, and fails loudly when a role membership would restore it', async () => {
      const script = await readFile('docs/database/least-privilege-temporary-revocation.sql', 'utf8');
      await expect((await connect()).query(script)).rejects.toThrow(/run as a superuser or the owner of database/);
      try {
        await superDb.query(`CREATE ROLE restricted_temp_group NOLOGIN`);
        await superDb.query(`GRANT TEMPORARY ON DATABASE "${database}" TO restricted_temp_group`);
        await superDb.query(`GRANT restricted_temp_group TO ai_trader_app`);
        await expect(superDb.query(script)).rejects.toThrow(/ai_trader_app must hold no role membership.*restricted_temp_group.*nothing was changed/s);
      } finally {
        await superDb.query(`REVOKE restricted_temp_group FROM ai_trader_app`).catch(() => undefined);
        await superDb.query(`REVOKE TEMPORARY ON DATABASE "${database}" FROM restricted_temp_group`).catch(() => undefined);
        await superDb.query(`DROP ROLE IF EXISTS restricted_temp_group`);
      }
    });

    it('revokes TEMPORARY as the database owner, keeps it for the migrator, and drained connections cannot create temporary tables', async () => {
      const survivor = await connect(); survivor.on('error', () => undefined); await shadow(survivor, ['OrderIntent']);
      const survivorPid = (await survivor.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid as number;
      const script = await readFile('docs/database/least-privilege-temporary-revocation.sql', 'utf8');
      const owner = await connect('ai_trader_migrator'); await owner.query(script);
      expect((await owner.query(`SELECT has_database_privilege('ai_trader_app', current_database(), 'TEMPORARY') AS app, has_database_privilege('ai_trader_migrator', current_database(), 'TEMPORARY') AS migrator, has_database_privilege('public', current_database(), 'TEMPORARY') AS pub`)).rows[0]).toEqual({ app: false, migrator: true, pub: false });
      await owner.query(script); // idempotent
      await expect((await connect()).query(`CREATE TEMP TABLE probe (id integer)`)).rejects.toThrow(/permission denied to create temporary tables/);
      // PostgreSQL checks TEMPORARY on every creation in a session's temporary schema, so even a session
      // that predates the revocation cannot create more. What it already created stays, so the cutover
      // still ends old sessions: a shadow table left in a surviving session is not removed by the REVOKE.
      await expect(survivor.query(`CREATE TEMP TABLE survivor_probe (id integer)`)).rejects.toThrow(/permission denied for schema pg_temp/);
      expect((await survivor.query(`SELECT to_regclass('"OrderIntent"')::oid <> 'public."OrderIntent"'::regclass::oid AS shadowed`)).rows[0].shadowed).toBe(true);
      await superDb.query(`SELECT pg_terminate_backend($1)`, [survivorPid]);
      await expect(survivor.query('SELECT 1')).rejects.toThrow();
    });

    it('with TEMPORARY revoked, shadow creation is denied, and the guards still reject the release even with their path unpinned', async () => {
      const client = await connect();
      await expect(shadow(client, ['OrderIntent'])).rejects.toThrow(/permission denied to create temporary tables/);
      await expect(client.query(`CREATE TEMPORARY TABLE x AS SELECT 1`)).rejects.toThrow(/permission denied to create temporary tables/);
      try {
        await unpinGuards();
        const graph = await fixture.admit(`revoked-only-${next()}`); await fixture.workerClaim(graph);
        await app.query(uncertainSql, [graph.claimId]);
        await expect(shadow(client, HERMES_A)).rejects.toThrow(/permission denied/);
        expect((await attempt(client, releaseSql, graph.claimId))?.message).toMatch(/current uncontradicted|possible-delivery/);
        expect(await claimState(graph.claimId)).toEqual({ status: 'ENTRY_SUBMITTING', released: false });
      } finally { await repinGuards(); }
      expect((await superDb.query(unpinnedFunctionsSql)).rows).toEqual([]);
    });

    it('with both defenses active, a fresh application connection still performs normal DML, function and trigger calls', async () => {
      const client = await connect();
      const graph = await fixture.admit(`both-${next()}`);
      await client.query(`UPDATE "OrderIntent" SET status='pending' WHERE id=$1`, [graph.intentId]);
      expect((await client.query(`SELECT external_signal_stale_admission_elapsed((now() AT TIME ZONE 'UTC') - interval '20 minutes', now()) AS elapsed`)).rows[0].elapsed).toBe(true);
      await client.query(`SET search_path = pg_temp, public`);
      await client.query(`UPDATE "OrderIntent" SET status='failed' WHERE id=$1`, [graph.intentId]);
      await expect(client.query(`UPDATE "OrderIntent" SET status='pending' WHERE id=$1`, [graph.intentId])).rejects.toThrow(/terminal TradingView intent/);
    });
  });

  it('runs the worker refusal, stale recovery, uncertainty attention and shared release while triggers still bind', async () => {
    const worker = await import('../../services/external-signal-broker-worker.service.js');
    const scheduler = await import('../../workers/order.worker.js');

    const refused = await fixture.admit('restricted-refusal');
    await app.query(`UPDATE "OrderIntent" SET status='pending' WHERE id=$1`, [refused.intentId]);
    expect(await worker.processTradingViewOrderIntentForC2(refused.intentId)).toEqual({ outcome: 'C2_DISPATCH_REFUSED' });
    expect((await app.query(`SELECT "releasedAt" IS NOT NULL AS released FROM "EntryExposureClaim" WHERE id=$1`, [refused.claimId])).rows[0].released).toBe(true);
    await expect(app.query(`UPDATE "OrderIntent" SET status='failed' WHERE id=$1`, [refused.intentId])).rejects.toThrow(/terminal TradingView intent/);

    const crashed = await fixture.admit('restricted-crash');
    await fixture.workerClaim(crashed);
    await scheduler.recoverStaleSubmittingIntents();
    expect((await app.query(`SELECT i.status,ec."releasedAt" IS NOT NULL AS released FROM "OrderIntent" i JOIN "EntryExposureClaim" ec ON ec."orderIntentId"=i.id WHERE i.id=$1`, [crashed.intentId])).rows[0]).toEqual({ status: 'blocked', released: true });

    const uncertain = await fixture.admit('restricted-uncertain');
    await fixture.workerClaim(uncertain);
    await app.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson") VALUES ($1,'BROKER_DELIVERY_UNCERTAIN','{}')`, [uncertain.claimId]);
    await scheduler.recoverStaleSubmittingIntents(); await scheduler.recoverStaleSubmittingIntents();
    expect((await app.query(`SELECT count(*)::int n FROM "OperationalAttention" WHERE "orderIntentId"=$1 AND status='OPEN'`, [uncertain.intentId])).rows[0].n).toBe(1);
    await expect(app.query(`UPDATE "EntryExposureClaim" SET status='RELEASED',"releasedAt"=now(),"releaseReason"='hostile' WHERE id=$1`, [uncertain.claimId])).rejects.toThrow(/current uncontradicted/);
    await expect(app.query(`UPDATE "EntryExposureClaimEvent" SET "evidenceJson"='{}' WHERE "claimId"=$1`, [uncertain.claimId])).rejects.toThrow(/immutable/);
    await expect(app.query(`DELETE FROM "EntryExposureClaimEvent" WHERE "claimId"=$1`, [uncertain.claimId])).rejects.toThrow(/immutable/);

    const stale = await fixture.admit('restricted-stale');
    await expect(app.query(`UPDATE "EntryExposureClaim" SET "acquiredAt"='2020-01-01' WHERE id=$1`, [stale.claimId])).rejects.toThrow(/immutable/);
    // Only the fixture's separate superuser connection can age the row.
    await superDb.query('BEGIN');
    await superDb.query(`SET LOCAL session_replication_role='replica'`);
    await superDb.query(`UPDATE "OrderIntent" SET "updatedAt"=(clock_timestamp() AT TIME ZONE 'UTC') - interval '20 minutes' WHERE id=$1`, [stale.intentId]);
    await superDb.query(`UPDATE "EntryExposureClaim" SET "acquiredAt"=(clock_timestamp() AT TIME ZONE 'UTC') - interval '20 minutes' WHERE id=$1`, [stale.claimId]);
    await superDb.query('COMMIT');
    await scheduler.recoverStaleSubmittingIntents();
    expect((await app.query(`SELECT i.status,ec."releasedAt" IS NOT NULL AS released FROM "OrderIntent" i JOIN "EntryExposureClaim" ec ON ec."orderIntentId"=i.id WHERE i.id=$1`, [stale.intentId])).rows[0]).toEqual({ status: 'failed', released: true });

    const writes = (fetchSpy.mock.calls as unknown as Array<[unknown, { method?: string }?]>).filter(([, init]) => (init?.method ?? 'GET').toUpperCase() !== 'GET');
    expect(writes).toEqual([]);
  }, 120_000);

  it('cannot delete a TradingView-marked exposure claim, including an unclaimed ENTRY_PENDING claim with no events', async () => {
    expect((await app.query(`SELECT has_table_privilege(current_user,'"EntryExposureClaim"','DELETE') AS can_delete`)).rows[0].can_delete).toBe(true);
    const unclaimed = await fixture.admit('restricted-delete-unclaimed');
    expect((await app.query(`SELECT ec.status,count(e.id)::int events FROM "EntryExposureClaim" ec LEFT JOIN "EntryExposureClaimEvent" e ON e."claimId"=ec.id WHERE ec.id=$1 GROUP BY ec.status`, [unclaimed.claimId])).rows[0]).toEqual({ status: 'ENTRY_PENDING', events: 0 });
    const claimed = await fixture.admit('restricted-delete-claimed'); await fixture.workerClaim(claimed);
    for (const target of [unclaimed, claimed]) {
      await expect(app.query(`DELETE FROM "EntryExposureClaim" WHERE id=$1`, [target.claimId])).rejects.toThrow(/marked exposure ownership is permanent/);
      expect((await app.query(`SELECT count(*)::int n FROM "EntryExposureClaim" WHERE id=$1`, [target.claimId])).rows[0].n).toBe(1);
    }
    await expect(app.query(`DELETE FROM "EntryExposureClaim" WHERE "orderIntentId" IN ($1,$2)`, [unclaimed.intentId, claimed.intentId])).rejects.toThrow(/permanent/);
  });

  // Phase 4A.2C3B.2-1: with ordinary DML privileges on every table (and no TRUNCATE), the runtime role can neither forge, reset, advance, delete
  // nor truncate a dispatch fence, cannot supply or change a Signal receipt, cannot switch the triggers off, and still creates fences normally.
  it('cannot bypass the dispatch fence or the Signal receipt clock with direct SQL (C3B.2-1)', async () => {
    const marked = await fixture.admit('restricted-fence');
    const unmarkedId = (await app.query(`INSERT INTO "OrderIntent" (source,symbol,side,"orderType","timeInForce",status,"clientOrderId","rawRequestJson","tradingAccountId","createdAt","updatedAt") VALUES ('manual','RFN','sell','market','day','received',$2,'{}',$1,now(),now()) RETURNING id`, [fixture.paperId, `rfn-${randomUUID()}`])).rows[0].id as number;
    const privileges = (await app.query(`SELECT has_table_privilege(current_user,'"ExternalSignalDispatchFence"','INSERT') AS i, has_table_privilege(current_user,'"ExternalSignalDispatchFence"','UPDATE') AS u,
      has_table_privilege(current_user,'"ExternalSignalDispatchFence"','DELETE') AS d, has_table_privilege(current_user,'"ExternalSignalDispatchFence"','TRUNCATE') AS t, has_table_privilege(current_user,'"ExternalSignalDispatchFence"','TRIGGER') AS g`)).rows[0];
    // Invoker triggers must be able to write the fence, so the role holds INSERT/UPDATE/DELETE; the guard, not a missing privilege, is the protection.
    expect(privileges).toEqual({ i: true, u: true, d: true, t: false, g: false });
    const version = async () => Number((await app.query(`SELECT version FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [marked.intentId])).rows[0].version);
    const before = await version();
    await expect(app.query(`INSERT INTO "ExternalSignalDispatchFence" ("orderIntentId", version) VALUES ($1, 1)`, [unmarkedId])).rejects.toThrow(/created only by the marked-intent creation trigger/);
    await expect(app.query(`INSERT INTO "ExternalSignalDispatchFence" ("orderIntentId", version) VALUES ($1, 999)`, [unmarkedId])).rejects.toThrow(/created only by the marked-intent creation trigger/);
    await expect(app.query(`UPDATE "ExternalSignalDispatchFence" SET version = version + 1 WHERE "orderIntentId"=$1`, [marked.intentId])).rejects.toThrow(/only trigger-issued \+1 increments/);
    await expect(app.query(`UPDATE "ExternalSignalDispatchFence" SET version = 1 WHERE "orderIntentId"=$1`, [marked.intentId])).rejects.toThrow(/only trigger-issued \+1 increments/);
    await expect(app.query(`DELETE FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [marked.intentId])).rejects.toThrow(/never deleted or truncated/);
    await expect(app.query(`TRUNCATE "ExternalSignalDispatchFence"`)).rejects.toThrow(/permission denied/);
    await expect(app.query(`SELECT external_signal_dispatch_fence_advance(ARRAY[${marked.intentId}])`)).rejects.toThrow(/only trigger-issued \+1 increments/);
    await expect(app.query(`SET session_replication_role = replica`)).rejects.toThrow(/permission denied/);
    await expect(app.query(`ALTER TABLE "ExternalSignalDispatchFence" DISABLE TRIGGER "ExternalSignalDispatchFence_guard"`)).rejects.toThrow(/must be owner|permission denied/);
    await expect(app.query(`ALTER TABLE "Signal" DISABLE TRIGGER "Signal_received_at_guard"`)).rejects.toThrow(/must be owner|permission denied/);
    expect(await version()).toBe(before);
    // A legitimate fenced write by the runtime role still advances the fence, and a marked intent it creates receives its fence.
    await app.query(`UPDATE "OrderIntent" SET status='pending' WHERE id=$1`, [marked.intentId]);
    expect(await version()).toBeGreaterThan(before);
    const signalId = (await app.query(`SELECT "entrySignalId" FROM "ExternalSignalEntryExecutionObligation" WHERE "orderIntentId"=$1`, [marked.intentId])).rows[0].entrySignalId as number;
    await expect(app.query(`UPDATE "Signal" SET "receivedAt" = now() WHERE id=$1`, [signalId])).rejects.toThrow(/immutable/);
    await expect(app.query(`UPDATE "Signal" SET "receivedAt" = NULL WHERE id=$1`, [signalId])).rejects.toThrow(/immutable/);
    await expect(app.query(`INSERT INTO "Signal" ("signalSourceId","strategySignalBindingId","strategyId","securityId","schemaVersion","externalEventId","externalTradeCycleRef","eventFingerprint","strategyRevision","strategySignalRevisionId","externalSignalTradeCycleId",event,symbol,timeframe,"signalTime","canonicalPayloadHash","receivedAt") SELECT "signalSourceId","strategySignalBindingId","strategyId","securityId","schemaVersion",'rr-' || gen_random_uuid(),"externalTradeCycleRef",gen_random_uuid()::text,"strategyRevision","strategySignalRevisionId","externalSignalTradeCycleId",'EXIT_LONG',symbol,timeframe,"signalTime","canonicalPayloadHash",now() FROM "Signal" WHERE id=$1`, [signalId])).rejects.toThrow(/database-owned and cannot be supplied/);
    // The pair columns are database-stamped: the runtime role cannot supply them either (the earlier checks fail first on the missing graph, so
    // assert the privilege-independent guard directly with an empty pair).
    await expect(app.query(`INSERT INTO "ExternalSignalBrokerDispatchConsumption" ("orderIntentId","executionObligationId","workerClaimId","marketPolicyDispatchConsumptionId","rolloutGenerationId","executionAuthorizationId","dispatchStateVersion","clientOrderId","fenceVersion","authorizedAt","evidenceJson") VALUES (1,1,1,1,1,1,1,'x',1,now(),'{}')`)).rejects.toThrow(/database-stamped|evidence graph is inconsistent|foreign key/);
  });

  // ---------------------------------------------------------------------------------------------
  // Phase 4A.2C3B.1: role-membership revocation and the read-only security preflight. A second
  // database keeps these scenarios independent of the TEMPORARY state the tests above leave behind.
  // ---------------------------------------------------------------------------------------------
  describe('role-membership security and database security readiness', () => {
    const secDatabase = `restricted_sec_${randomUUID().replaceAll('-', '')}`;
    let sec: Client, runtime: Client, versionNum = 0;
    const secUrl = (role?: string) => { const url = new URL(sourceUrl); if (role) { url.username = role; url.password = password; } url.pathname = `/${secDatabase}`; url.searchParams.delete('schema'); return url.toString(); };
    const rowsOf = (client: Client) => async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows;
    const expectedIdentity = (databaseName = secDatabase) => ({ role: 'ai_trader_app', database: databaseName, schema: 'public' });
    const preflight = (mode: SecurityReadinessMode, client = runtime) => assessDatabaseSecurity(rowsOf(client) as never, mode === 'BROKER_ENABLED' ? { mode, expected: expectedIdentity() } : { mode });
    const codes = async (client = runtime) => (await preflight('BROKER_ENABLED', client)).findings.map(finding => finding.code);
    const script = () => readFile('docs/database/least-privilege-temporary-revocation.sql', 'utf8');
    const resetTemporary = async () => { await sec.query(`GRANT TEMPORARY ON DATABASE "${secDatabase}" TO PUBLIC`); await sec.query(`REVOKE TEMPORARY ON DATABASE "${secDatabase}" FROM ai_trader_app`); };
    const scenario = async (setup: string[], restore: string[], expected: string) => {
      try {
        for (const sql of setup) await sec.query(sql);
        const broker = await preflight('BROKER_ENABLED'); const development = await preflight('DEVELOPMENT_OBSERVATION');
        expect(broker.findings.map(finding => finding.code), JSON.stringify(broker.findings)).toContain(expected);
        expect(broker.ready).toBe(false); expect(broker.startupAllowed).toBe(false);
        expect(development.findings.map(finding => finding.code)).toContain(expected); expect(development.startupAllowed).toBe(true);
      } finally { for (const sql of restore) await sec.query(sql); }
    };

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE "${secDatabase}" OWNER ai_trader_migrator`);
      const migrated = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: secUrl('ai_trader_migrator') }, encoding: 'utf8', timeout: 180_000 });
      expect(migrated.status, `${migrated.stderr}\n${migrated.stdout}`).toBe(0);
      const migrator = new Client({ connectionString: secUrl('ai_trader_migrator') }); await migrator.connect();
      await migrator.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8')); await migrator.end();
      sec = new Client({ connectionString: secUrl() }); await sec.connect();
      runtime = new Client({ connectionString: secUrl('ai_trader_app') }); await runtime.connect();
      versionNum = Number((await sec.query(`SHOW server_version_num`)).rows[0].server_version_num);
    }, 240_000);
    afterAll(async () => {
      await runtime?.end().catch(() => undefined); await sec?.end().catch(() => undefined);
      await admin?.query(`DROP DATABASE IF EXISTS "${secDatabase}" WITH (FORCE)`);
    });

    it('reports the TEMPORARY gap as outstanding hardening: development may start, broker-enabled readiness fails closed', async () => {
      const development = await preflight('DEVELOPMENT_OBSERVATION'); const broker = await preflight('BROKER_ENABLED');
      expect(development.findings.map(finding => finding.code)).toEqual(['RUNTIME_ROLE_TEMPORARY_PRIVILEGE']);
      expect(development).toMatchObject({ ready: false, startupAllowed: true });
      expect(broker).toMatchObject({ ready: false, startupAllowed: false });
    });

    it('revokes TEMPORARY with the administrative script, repeatably, keeps the migrator privilege, then reads clean at both levels', async () => {
      await sec.query(await script()); await sec.query(await script());
      expect((await sec.query(`SELECT has_database_privilege('ai_trader_app',current_database(),'TEMPORARY') AS app, has_database_privilege('ai_trader_migrator',current_database(),'TEMPORARY') AS migrator`)).rows[0]).toEqual({ app: false, migrator: true });
      for (const mode of ['DEVELOPMENT_OBSERVATION', 'BROKER_ENABLED'] as const) expect(await preflight(mode)).toMatchObject({ ready: true, startupAllowed: true, findings: [], runtimeRole: 'ai_trader_app' });
    });

    it('runs without any access to the migration history table', async () => {
      expect((await runtime.query(`SELECT has_table_privilege(current_user,'"_prisma_migrations"','SELECT') AS can_read`)).rows[0].can_read).toBe(false);
      await expect(runtime.query(`SELECT 1 FROM "_prisma_migrations"`)).rejects.toThrow(/permission denied/);
      expect((await preflight('BROKER_ENABLED')).ready).toBe(true);
    });

    it('is read-only: the whole assessment runs inside a read-only transaction without error', async () => {
      await runtime.query('BEGIN READ ONLY');
      try { expect((await preflight('BROKER_ENABLED')).findings).toEqual([]); } finally { await runtime.query('ROLLBACK'); }
    });

    describe.each([
      ['INHERIT FALSE, SET TRUE (the Hermes finding)', 'WITH INHERIT FALSE, SET TRUE'],
      ['INHERIT TRUE, SET FALSE', 'WITH INHERIT TRUE, SET FALSE'],
      ['INHERIT FALSE, SET FALSE', 'WITH INHERIT FALSE, SET FALSE'],
      ['ADMIN OPTION', 'WITH ADMIN OPTION'],
      ['INHERIT TRUE, SET TRUE', 'WITH INHERIT TRUE, SET TRUE'],
    ])('membership %s', (_label, options) => {
      it('is rejected by the revocation script before it changes anything, and is reported by the preflight', async () => {
        if (versionNum < 160000) return;
        await resetTemporary();
        await sec.query(`CREATE ROLE sec_member_group NOLOGIN`);
        try {
          await sec.query(`GRANT TEMPORARY ON DATABASE "${secDatabase}" TO sec_member_group`);
          await sec.query(`GRANT sec_member_group TO ai_trader_app ${options}`);
          await expect(sec.query(await script())).rejects.toThrow(/ai_trader_app must hold no role membership.*sec_member_group.*nothing was changed/s);
          // Nothing was revoked: PUBLIC still holds TEMPORARY, so the failure was not a half-applied cutover.
          expect((await sec.query(`SELECT has_database_privilege('public',current_database(),'TEMPORARY') AS pub`)).rows[0].pub).toBe(true);
          expect(await codes()).toContain('RUNTIME_ROLE_MEMBERSHIP');
        } finally {
          await sec.query(`REVOKE sec_member_group FROM ai_trader_app`).catch(() => undefined);
          await sec.query(`REVOKE TEMPORARY ON DATABASE "${secDatabase}" FROM sec_member_group`).catch(() => undefined);
          await sec.query(`DROP ROLE sec_member_group`);
          await sec.query(await script());
        }
      });
    });

    it('demonstrates why: a non-inherited SET-capable membership leaves has_database_privilege false yet permits TEMPORARY objects', async () => {
      if (versionNum < 160000) return;
      await resetTemporary();
      await sec.query(`CREATE ROLE sec_set_group NOLOGIN`);
      try {
        await sec.query(`REVOKE TEMPORARY ON DATABASE "${secDatabase}" FROM PUBLIC`);
        await sec.query(`GRANT TEMPORARY ON DATABASE "${secDatabase}" TO sec_set_group`);
        await sec.query(`GRANT sec_set_group TO ai_trader_app WITH INHERIT FALSE, SET TRUE`);
        expect((await runtime.query(`SELECT has_database_privilege(current_user,current_database(),'TEMPORARY') AS direct`)).rows[0].direct).toBe(false);
        const attacker = new Client({ connectionString: secUrl('ai_trader_app') }); await attacker.connect();
        try {
          await expect(attacker.query(`CREATE TEMP TABLE sneaky (id integer)`)).rejects.toThrow(/permission denied/);
          await attacker.query(`SET ROLE sec_set_group`);
          await attacker.query(`CREATE TEMP TABLE sneaky (id integer)`);
          await attacker.query(`RESET ROLE`);
        } finally { await attacker.end(); }
      } finally {
        await sec.query(`REVOKE sec_set_group FROM ai_trader_app`); await sec.query(`REVOKE TEMPORARY ON DATABASE "${secDatabase}" FROM sec_set_group`); await sec.query(`DROP ROLE sec_set_group`);
        await sec.query(await script());
      }
    });

    it('rejects a predefined-role membership and a role with a privileged attribute', async () => {
      await resetTemporary();
      try {
        await sec.query(`GRANT pg_read_all_data TO ai_trader_app`);
        await expect(sec.query(await script())).rejects.toThrow(/must hold no role membership.*pg_read_all_data/s);
      } finally { await sec.query(`REVOKE pg_read_all_data FROM ai_trader_app`); }
      try {
        await sec.query(`ALTER ROLE ai_trader_app CREATEDB`);
        await expect(sec.query(await script())).rejects.toThrow(/must be a plain role.*CREATEDB.*nothing was changed/s);
      } finally { await sec.query(`ALTER ROLE ai_trader_app NOCREATEDB`); await sec.query(await script()); }
      expect((await preflight('BROKER_ENABLED')).ready).toBe(true);
    });

    it('removes a direct TEMPORARY grant to the runtime role, so the post-check never has to fail', async () => {
      await sec.query(`GRANT TEMPORARY ON DATABASE "${secDatabase}" TO ai_trader_app`);
      await sec.query(await script());
      expect((await sec.query(`SELECT has_database_privilege('ai_trader_app',current_database(),'TEMPORARY') AS app`)).rows[0].app).toBe(false);
    });

    it.each([
      ['a superuser runtime role', [`ALTER ROLE ai_trader_app SUPERUSER`], [`ALTER ROLE ai_trader_app NOSUPERUSER`], 'RUNTIME_ROLE_SUPERUSER'],
      ['a CREATEROLE runtime role', [`ALTER ROLE ai_trader_app CREATEROLE`], [`ALTER ROLE ai_trader_app NOCREATEROLE`], 'RUNTIME_ROLE_PRIVILEGED_ATTRIBUTE'],
      ['a BYPASSRLS runtime role', [`ALTER ROLE ai_trader_app BYPASSRLS`], [`ALTER ROLE ai_trader_app NOBYPASSRLS`], 'RUNTIME_ROLE_PRIVILEGED_ATTRIBUTE'],
      ['a runtime role that owns a table', [`CREATE TABLE sec_owned_probe (id integer)`, `ALTER TABLE sec_owned_probe OWNER TO ai_trader_app`], [`DROP TABLE IF EXISTS sec_owned_probe`], 'RUNTIME_ROLE_OWNS_OBJECTS'],
      ['a runtime role that owns a guard function', [`ALTER FUNCTION external_signal_exposure_claim_delete_guard() OWNER TO ai_trader_app`], [`ALTER FUNCTION external_signal_exposure_claim_delete_guard() OWNER TO ai_trader_migrator`], 'RUNTIME_ROLE_OWNS_OBJECTS'],
      ['a role that may SET session_replication_role', [`GRANT SET ON PARAMETER session_replication_role TO ai_trader_app`], [`REVOKE SET ON PARAMETER session_replication_role FROM ai_trader_app`], 'RUNTIME_ROLE_CAN_BYPASS_TRIGGERS'],
      ['a role with the TEMPORARY privilege', [`GRANT TEMPORARY ON DATABASE current_database_placeholder TO ai_trader_app`], [`REVOKE TEMPORARY ON DATABASE current_database_placeholder FROM ai_trader_app`], 'RUNTIME_ROLE_TEMPORARY_PRIVILEGE'],
      ['a role that can read the migration history table', [`GRANT SELECT ON "_prisma_migrations" TO ai_trader_app`], [`REVOKE SELECT ON "_prisma_migrations" FROM ai_trader_app`], 'RUNTIME_ROLE_MIGRATION_ADMINISTRATOR'],
      ['a disabled critical trigger', [`ALTER TABLE "EntryExposureClaim" DISABLE TRIGGER "EntryExposureClaim_external_signal_delete_guard"`], [`ALTER TABLE "EntryExposureClaim" ENABLE TRIGGER "EntryExposureClaim_external_signal_delete_guard"`], 'CRITICAL_TRIGGER_UNSAFE'],
      ['a replica-only critical trigger', [`ALTER TABLE "EntryExposureClaim" ENABLE REPLICA TRIGGER "EntryExposureClaim_external_signal_c2_guard"`], [`ALTER TABLE "EntryExposureClaim" ENABLE TRIGGER "EntryExposureClaim_external_signal_c2_guard"`], 'CRITICAL_TRIGGER_UNSAFE'],
      ['a dropped critical trigger', [`DROP TRIGGER "EntryExposureClaim_external_signal_delete_guard" ON "EntryExposureClaim"`], [`CREATE TRIGGER "EntryExposureClaim_external_signal_delete_guard" BEFORE DELETE ON "EntryExposureClaim" FOR EACH ROW EXECUTE FUNCTION external_signal_exposure_claim_delete_guard()`], 'CRITICAL_TRIGGER_UNSAFE'],
      ['a function that lost its search_path pin', [`ALTER FUNCTION external_signal_exposure_claim_c2_guard() RESET search_path`], [`ALTER FUNCTION external_signal_exposure_claim_c2_guard() SET search_path = pg_catalog, public, pg_temp`], 'FUNCTION_SEARCH_PATH_UNPINNED'],
      ['a function replaced by a migration without restating its pin', [`DO $$ DECLARE src text; BEGIN SELECT prosrc INTO src FROM pg_proc WHERE proname='external_signal_stale_admission_elapsed'; EXECUTE format('CREATE OR REPLACE FUNCTION external_signal_stale_admission_elapsed(observed_utc timestamp, at_instant timestamptz) RETURNS boolean LANGUAGE sql STABLE AS %L', src); END $$`], [`ALTER FUNCTION external_signal_stale_admission_elapsed(timestamp, timestamptz) SET search_path = pg_catalog, public, pg_temp`], 'FUNCTION_SEARCH_PATH_UNPINNED'],
      ['a function with a different pinned path', [`ALTER FUNCTION external_signal_exposure_claim_c2_guard() SET search_path = public, pg_catalog`], [`ALTER FUNCTION external_signal_exposure_claim_c2_guard() SET search_path = pg_catalog, public, pg_temp`], 'FUNCTION_SEARCH_PATH_UNPINNED'],
      ['a protected function that became SECURITY DEFINER', [`ALTER FUNCTION external_signal_exposure_claim_c2_guard() SECURITY DEFINER`], [`ALTER FUNCTION external_signal_exposure_claim_c2_guard() SECURITY INVOKER`], 'FUNCTION_SECURITY_DEFINER'],
    ] as const)('detects %s', async (_label, setup, restore, expected) => {
      if (expected === 'RUNTIME_ROLE_CAN_BYPASS_TRIGGERS' && versionNum < 150000) return;
      const fill = (sql: string) => sql.replaceAll('current_database_placeholder', `"${secDatabase}"`);
      await scenario(setup.map(fill), restore.map(fill), expected);
      expect((await preflight('BROKER_ENABLED')).findings, 'the scenario was fully restored').toEqual([]);
    });

    it('treats an unevaluable check as a finding, so broker-enabled readiness fails closed and development still starts', async () => {
      const broken = await assessDatabaseSecurity(async () => { throw new Error('catalog unavailable'); }, { mode: 'BROKER_ENABLED', expected: expectedIdentity() });
      expect(broken.ready).toBe(false); expect(broken.startupAllowed).toBe(false);
      expect(broken.findings.map(finding => finding.code)).toContain('CHECK_UNAVAILABLE');
      expect((await assessDatabaseSecurity(async () => { throw new Error('catalog unavailable'); }, { mode: 'DEVELOPMENT_OBSERVATION' })).startupAllowed).toBe(true);
    });

    it('lists exactly the critical triggers a fresh migration installs', async () => {
      const installed = (await sec.query(`SELECT c.relname AS t, t.tgname AS n FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid WHERE NOT t.tgisinternal AND p.proname LIKE 'external_signal%'`)).rows.map(row => `${row.t}/${row.n}`).sort();
      expect(CRITICAL_TRIGGERS.map(([table, trigger]) => `${table}/${trigger}`).sort()).toEqual(installed);
    });

    it('performs no write: nothing in the assessment changes the catalog state it reads', async () => {
      const snapshot = async () => (await sec.query(`SELECT (SELECT count(*) FROM pg_auth_members) AS members, (SELECT count(*) FROM pg_trigger) AS triggers, (SELECT md5(string_agg(proconfig::text || prosecdef::text, ',' ORDER BY oid)) FROM pg_proc WHERE pronamespace='public'::regnamespace) AS functions, (SELECT datacl::text FROM pg_database WHERE datname=current_database()) AS acl`)).rows[0];
      const before = await snapshot(); await preflight('BROKER_ENABLED'); await preflight('DEVELOPMENT_OBSERVATION');
      expect(await snapshot()).toEqual(before);
    });

    describe('exact B2 digest function configuration', () => {
      const approved = [TRUSTED_PATH, 'jit=off'];
      const alter = `ALTER FUNCTION ${DIGEST}`;
      const catalog = () => readSecurityCatalog(rowsOf(sec));
      const exactState = async () => {
        expect((await sec.query(unauthorizedConfigurationsSql)).rows).toEqual([]);
        expect(await catalog()).toEqual({ functions: SECURITY_MANIFEST.functions, triggers: SECURITY_MANIFEST.triggers });
      };
      const withMutation = async (run: () => Promise<void>) => {
        await sec.query('BEGIN');
        try {
          await sec.query('SAVEPOINT configuration_probe');
          await run();
        } finally {
          try {
            await sec.query('ROLLBACK TO SAVEPOINT configuration_probe');
            await exactState();
          } finally {
            await sec.query('ROLLBACK');
          }
        }
      };
      const replaceDigest = async (config: string, rename = false) => {
        const { rows: [digest] } = await sec.query('SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure', [DIGEST]);
        const identity = rename ? DIGEST_IDENTITY.replace('account_id integer', 'probe_account_id integer') : DIGEST_IDENTITY;
        if (rename) {
          // Preserve the body verbatim so this control changes only the catalog identity.
          await sec.query('SET LOCAL check_function_bodies=off');
          await sec.query(`DROP FUNCTION ${DIGEST}`);
        }
        await sec.query(`CREATE OR REPLACE FUNCTION public.${identity} RETURNS bytea
          LANGUAGE sql STABLE SECURITY INVOKER ${config} AS $configuration_probe$${digest.prosrc}$configuration_probe$`);
      };
      const path = 'SET search_path = pg_catalog, public, pg_temp';
      const mutations: Array<{
        name: string;
        actual: string[] | null;
        sql?: string[];
        replacement?: string;
        target?: string;
        rename?: boolean;
        unreviewed?: boolean;
        predicate?: boolean;
      }> = [
        { name: '1 RESET jit', sql: [`${alter} RESET jit`], actual: [TRUSTED_PATH] },
        { name: '2 SET jit=on', sql: [`${alter} SET jit=on`], actual: [TRUSTED_PATH, 'jit=on'] },
        { name: '2 SET jit=false', sql: [`${alter} SET jit=false`], actual: [TRUSTED_PATH, 'jit=false'] },
        { name: '3 add statement_timeout', sql: [`${alter} SET statement_timeout='1s'`], actual: [...approved, 'statement_timeout=1s'] },
        { name: '3 add work_mem', sql: [`${alter} SET work_mem='8MB'`], actual: [...approved, 'work_mem=8MB'] },
        { name: '4 reorder search_path', sql: [`${alter} RESET search_path`, `${alter} ${path}`], actual: ['jit=off', TRUSTED_PATH] },
        { name: '5 replace with only search_path', replacement: path, actual: [TRUSTED_PATH] },
        { name: '6 replace with no configuration', replacement: '', actual: null },
        { name: '7 add jit=off to another function', sql: ['ALTER FUNCTION public.assert_strategy_market_policy_prepared() SET jit=off'],
          target: 'assert_strategy_market_policy_prepared()', actual: approved },
        { name: '8 add a digest overload', sql: [`CREATE FUNCTION public.b2_local_digest(integer) RETURNS bytea
          LANGUAGE sql STABLE ${path} SET jit=off AS $$ SELECT NULL::bytea $$`],
          target: 'b2_local_digest(integer)', actual: approved, unreviewed: true },
        ...['b2_publication_authorized()', 'b2_fixture_closure_authorized()'].map(target => ({
          name: `9 add jit=off to ${target}`, sql: [`ALTER FUNCTION public.${target} SET jit=off`],
          target, actual: approved, predicate: true,
        })),
        { name: '10 recreate with a renamed parameter', replacement: `${path} SET jit=off`, rename: true, actual: approved },
      ];
      it.each(mutations)('$name', async (mutation) => {
        await withMutation(async () => {
          for (const sql of mutation.sql ?? []) await sec.query(sql);
          if (mutation.replacement !== undefined) await replaceDigest(mutation.replacement, mutation.rename);
          const drift = compareWithManifest(await catalog());
          const report = await assessDatabaseSecurity(rowsOf(sec), { mode: 'ADMIN_DIAGNOSTIC', inspectRole: 'ai_trader_app' });
          const unexpected = (await sec.query(unauthorizedConfigurationsSql)).rows;
          if (mutation.rename) {
            const renamed = DIGEST_IDENTITY.replace('account_id integer', 'probe_account_id integer');
            expect(unexpected).toEqual([]);
            expect(drift.functionsMissing).toEqual([DIGEST_IDENTITY]);
            expect(drift.functionsUnreviewed).toEqual([renamed]);
            expect(report.findings.map(({ code }) => code)).toEqual(expect.arrayContaining(['PROTECTED_FUNCTION_MISSING', 'FUNCTION_NOT_IN_MANIFEST']));
            return;
          }
          const target = mutation.target ?? DIGEST_IDENTITY;
          const signature = mutation.target ?? 'b2_local_digest(integer,integer,integer,timestamp without time zone,uuid)';
          expect(unexpected).toEqual([{ fn: signature, proconfig: mutation.actual }]);
          expect(report.findings).toContainEqual(expect.objectContaining({ code: 'FUNCTION_CONFIG_DRIFT',
            detail: [{ fn: signature, configuration: JSON.stringify(mutation.actual ?? []) }] }));
          if (mutation.unreviewed) {
            expect(drift.functionsUnreviewed).toEqual([target]);
            expect(report.findings.map(({ code }) => code)).toContain('FUNCTION_NOT_IN_MANIFEST');
          } else {
            expect(drift.functionsChanged).toEqual([{ function: target, fields: ['configuration'] }]);
            expect(report.findings.map(({ code }) => code)).toContain('PROTECTED_FUNCTION_CHANGED');
          }
          if (mutation.predicate) expect(report.findings.map(({ code }) => code)).toContain('B2_AUTHORIZATION_FUNCTION_CONFIG_DRIFT');
          if (mutation.actual === null) expect(report.findings.map(({ code }) => code)).toContain('FUNCTION_SEARCH_PATH_UNPINNED');
        });
      });

      it('preserves the exact inventory when the canonical global search-path block is reapplied', async () => {
        const migration = await readFile('prisma/migrations/20261204160000_prospective_paper_assurance_foundation/migration.sql', 'utf8');
        const block = migration.match(/DO \$c3a_global\$[\s\S]+?END \$c3a_global\$;/)?.[0];
        expect(block).toBeDefined();
        await withMutation(async () => {
          await sec.query(block!);
          await exactState();
        });
      });

      it('11 restores caller JIT settings after nested digest success and errors', async () => {
        await withMutation(async () => {
          await sec.query(`CREATE FUNCTION pg_temp.digest_jit_probe(expect_error boolean) RETURNS text
            LANGUAGE plpgsql SET jit=on AS $$
            BEGIN
              BEGIN
                PERFORM public.b2_local_digest(-1,-1,-1,timestamp '2026-01-01',gen_random_uuid());
                IF expect_error THEN RAISE EXCEPTION 'digest unexpectedly completed'; END IF;
              EXCEPTION WHEN undefined_table THEN
                IF NOT expect_error THEN RAISE; END IF;
              END;
              RETURN current_setting('jit');
            END $$`);
          await sec.query('SET LOCAL jit=off');
          const verify = async (expectError: boolean) => {
            expect((await sec.query(`SELECT pg_temp.digest_jit_probe($1) AS nested`, [expectError])).rows).toEqual([{ nested: 'on' }]);
            expect((await sec.query('SHOW jit')).rows).toEqual([{ jit: 'off' }]);
          };
          await verify(false);
          await sec.query('ALTER TABLE public."OrderIntent" RENAME TO "DigestJitProbeOrderIntent"');
          await verify(true);
        });
      });

      it('12 denies runtime digest execution and configuration changes after grants reapplication', async () => {
        const migrator = new Client({ connectionString: secUrl('ai_trader_migrator') });
        await migrator.connect();
        try {
          await migrator.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8'));
        } finally {
          await migrator.end();
        }
        await withMutation(async () => {
          expect((await sec.query(`SELECT pg_get_userbyid(proowner) AS owner,
            EXISTS (SELECT 1 FROM aclexplode(coalesce(proacl, acldefault('f', proowner)))
              WHERE grantee=0 AND privilege_type='EXECUTE') AS public_execute,
            has_function_privilege('ai_trader_app', oid, 'EXECUTE') AS runtime_execute
            FROM pg_proc WHERE oid=$1::regprocedure`, [DIGEST])).rows)
            .toEqual([{ owner: 'ai_trader_migrator', public_execute: false, runtime_execute: false }]);
          for (const sql of [
            `SELECT public.b2_local_digest(-1,-1,-1,timestamp '2026-01-01',gen_random_uuid())`,
            `${alter} RESET jit`,
          ]) {
            await sec.query('SAVEPOINT runtime_probe');
            await sec.query('SET LOCAL ROLE ai_trader_app');
            await expect(sec.query(sql)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('b2_local_digest') });
            await sec.query('ROLLBACK TO SAVEPOINT runtime_probe');
          }
        });
      });
    });

    // -------------------------------------------------------------------------------------------
    // Phase 4A.2C3B.1 final corrections: every Hermes finding reproduced as a broker-enabled negative control.
    // -------------------------------------------------------------------------------------------
    describe('final corrections: negative controls for the broker-enabled preflight', () => {
      const unsafeDatabase = `restricted_unsafe_${randomUUID().replaceAll('-', '')}`;
      let unsafeAdmin: Client;
      const urlOf = (databaseName: string, role?: string) => { const url = new URL(sourceUrl); if (role) { url.username = role; url.password = password; } url.pathname = `/${databaseName}`; url.searchParams.delete('schema'); return url.toString(); };
      type Cli = { status: number | null; stdout: string; stderr: string; report?: { ready: boolean; startupAllowed: boolean; brokerReadinessAuthorized: boolean; findings: Array<{ code: string }>; identity: Record<string, string> | null } };
      /** Runs the real command-line script as a child process with an explicit environment. */
      const cli = (args: string[], databaseUrl: string | undefined, extraEnv: Record<string, string> = {}): Cli => {
        const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
        delete env.SECURITY_PREFLIGHT_DATABASE_URL; if (extraEnv.SECURITY_PREFLIGHT_DATABASE_URL) env.SECURITY_PREFLIGHT_DATABASE_URL = extraEnv.SECURITY_PREFLIGHT_DATABASE_URL;
        if (databaseUrl) env.DATABASE_URL = databaseUrl; else delete env.DATABASE_URL;
        const run = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/check-database-security.ts', ...args], { env, encoding: 'utf8', timeout: 90_000, cwd: process.cwd() });
        let report: Cli['report']; try { report = JSON.parse(run.stdout); } catch { report = undefined; }
        return { status: run.status, stdout: run.stdout, stderr: run.stderr, ...(report ? { report } : {}) };
      };
      const brokerCli = (databaseUrl = secUrl('ai_trader_app')) => cli(['--mode', 'broker-enabled'], databaseUrl);
      const expectRefused = (result: Cli, code?: string) => {
        expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
        if (code) expect(result.report?.findings.map(finding => finding.code)).toContain(code);
        expect(result.report?.brokerReadinessAuthorized ?? false).toBe(false);
      };
      const secClean = async () => expect((await preflight('BROKER_ENABLED')).findings, 'the database was restored').toEqual([]);

      beforeAll(async () => {
        unsafeAdmin = new Client({ connectionString: sourceUrl }); await unsafeAdmin.connect();
        await unsafeAdmin.query(`CREATE DATABASE "${unsafeDatabase}" OWNER ai_trader_migrator`);
        const migrated = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: urlOf(unsafeDatabase, 'ai_trader_migrator') }, encoding: 'utf8', timeout: 180_000 });
        expect(migrated.status, `${migrated.stderr}\n${migrated.stdout}`).toBe(0);
        const migrator = new Client({ connectionString: urlOf(unsafeDatabase, 'ai_trader_migrator') }); await migrator.connect();
        // Deliberately unsafe: the application role may TRUNCATE, and TEMPORARY was never revoked.
        await migrator.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8'));
        await migrator.query(`GRANT TRUNCATE ON ALL TABLES IN SCHEMA public TO ai_trader_app`);
        await migrator.end();
        await sec.query(await script());
        await secClean();
      }, 300_000);
      afterAll(async () => { await unsafeAdmin?.query(`DROP DATABASE IF EXISTS "${unsafeDatabase}" WITH (FORCE)`); await unsafeAdmin?.end().catch(() => undefined); });

      it('accepts the valid restricted runtime identity, in every accepted argument syntax (positive control)', async () => {
        for (const args of [['--mode=broker-enabled'], ['--mode', 'broker-enabled'], ['--mode', 'broker-enabled', '--runtime-role', 'ai_trader_app'], ['--mode=broker-enabled', '--runtime-role=ai_trader_app']]) {
          const result = cli(args, secUrl('ai_trader_app'));
          expect(result.status, `${args.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
          expect(result.report).toMatchObject({ mode: 'BROKER_ENABLED', ready: true, startupAllowed: true, brokerReadinessAuthorized: true, findings: [], identity: { sessionUser: 'ai_trader_app', currentUser: 'ai_trader_app', database: secDatabase, schema: 'public' } });
        }
        // Normal runtime operation survives the stricter audit.
        expect((await runtime.query(`SELECT has_table_privilege(current_user,'"OrderIntent"','SELECT,INSERT,UPDATE,DELETE') AS dml, has_sequence_privilege(current_user,'"OrderIntent_id_seq"','USAGE') AS seq, has_table_privilege(current_user,'"OrderIntent"','TRUNCATE') AS trunc`)).rows[0]).toEqual({ dml: true, seq: true, trunc: false });
        expect(JSON.stringify(brokerCli())).not.toContain(password);
      });

      it('control 1: an invalid mode or malformed invocation exits nonzero and never prints a ready report', () => {
        const url = secUrl('ai_trader_app');
        for (const args of [['--mode=broker_enabled'], ['--mode=Broker-Enabled'], ['--mode=broker-enable'], ['--mode'], ['--mode='], ['--mode', '--runtime-role', 'ai_trader_app'], ['--mod=broker-enabled'], ['--broker-enabled'], ['broker-enabled'], ['--mode=broker-enabled', '--bogus'], ['--mode=broker-enabled', '--mode=development-observation'], ['--mode=broker-enabled', '--mode', 'broker-enabled'], ['--mode=broker-enabled', '--runtime-role'], [], ['--mode=development']]) {
          const result = cli(args, url);
          expect(result.status, `${JSON.stringify(args)} must fail`).toBe(64);
          expect(result.stdout, JSON.stringify(args)).toBe('');
          expect(result.stderr).toMatch(/Invalid arguments/);
        }
        expect(cli(['--mode=development-observation'], url).status).toBe(0);
        expect(cli(['--mode', 'development-observation'], url).report).toMatchObject({ mode: 'DEVELOPMENT_OBSERVATION', startupAllowed: true });
      }, 20_000);

      it('control 2: a hardened database cannot authorize an application configured for an unsafe one', async () => {
        const unsafeApp = urlOf(unsafeDatabase, 'ai_trader_app');
        // The override variable is refused outright for broker-enabled readiness...
        const overridden = cli(['--mode', 'broker-enabled'], unsafeApp, { SECURITY_PREFLIGHT_DATABASE_URL: secUrl('ai_trader_app') });
        expect(overridden.status).toBe(64); expect(overridden.stdout).toBe(''); expect(overridden.stderr).toMatch(/SECURITY_PREFLIGHT_DATABASE_URL/);
        // ...and without it the check runs over the application's actual (unsafe) database and fails.
        const actual = cli(['--mode', 'broker-enabled'], unsafeApp);
        expectRefused(actual, 'RUNTIME_ROLE_TRUNCATE_PRIVILEGE');
        expect(actual.report?.findings.map(finding => finding.code)).toContain('RUNTIME_ROLE_TEMPORARY_PRIVILEGE');
        // A connection to the hardened database is rejected when the application is configured for the unsafe one.
        const crossed = await assessDatabaseSecurity(rowsOf(runtime) as never, { mode: 'BROKER_ENABLED', expected: expectedIdentity(unsafeDatabase) });
        expect(crossed.ready).toBe(false); expect(crossed.findings.map(finding => finding.code)).toContain('RUNTIME_IDENTITY_MISMATCH');
        expect(crossed.brokerReadinessAuthorized).toBe(false);
        // The hardened database on its own remains ready.
        expect(brokerCli().status).toBe(0);
      });

      it('control 3: an administrator connection claiming to assess ai_trader_app never produces a broker-ready result', async () => {
        const viaCli = cli(['--mode', 'broker-enabled', '--runtime-role', 'ai_trader_app'], secUrl());
        expectRefused(viaCli, 'RUNTIME_IDENTITY_MISMATCH');
        expect(viaCli.report?.identity).toMatchObject({ sessionUser: expect.not.stringMatching(/^ai_trader_app$/) });
        // SET ROLE keeps session_user as the administrator; SET SESSION AUTHORIZATION changes both, so only the first is hidden by role alone.
        const impersonator = new Client({ connectionString: secUrl() }); await impersonator.connect();
        try {
          await impersonator.query(`SET ROLE ai_trader_app`);
          const report = await assessDatabaseSecurity(rowsOf(impersonator) as never, { mode: 'BROKER_ENABLED', expected: expectedIdentity() });
          expect(report.brokerReadinessAuthorized).toBe(false);
          expect(report.findings.map(finding => finding.code)).toContain('RUNTIME_IDENTITY_MISMATCH');
          expect(JSON.stringify(report.findings)).toMatch(/session_user is/);
          // Without an expected identity at all, broker-enabled fails closed too.
          expect((await assessDatabaseSecurity(rowsOf(runtime) as never, { mode: 'BROKER_ENABLED' })).findings.map(finding => finding.code)).toContain('RUNTIME_IDENTITY_UNCONFIGURED');
        } finally { await impersonator.end(); }
        // The labeled diagnostic can inspect the role as an administrator but is never an authorization.
        const diagnostic = cli(['--mode', 'admin-diagnostic', '--runtime-role', 'ai_trader_app'], secUrl());
        expect(diagnostic.stderr).toMatch(/DIAGNOSTIC ONLY/);
        expect(diagnostic.report).toMatchObject({ mode: 'ADMIN_DIAGNOSTIC', startupAllowed: false, brokerReadinessAuthorized: false, runtimeRole: 'ai_trader_app' });
        expect(cli(['--mode', 'admin-diagnostic'], secUrl()).status).toBe(64);
      });

      it('control 4: a runtime TRUNCATE privilege is the only readiness finding while protected descendants still refuse CASCADE', async () => {
        const legacyTables = (await sec.query(`SELECT format('%I.%I', schemaname, tablename) AS name
          FROM pg_tables WHERE schemaname='public'
            AND has_table_privilege('ai_trader_app', format('%I.%I', schemaname, tablename), 'SELECT')
          ORDER BY tablename`)).rows.map(row => row.name).join(', ');
        await sec.query(`GRANT TRUNCATE ON ${legacyTables} TO ai_trader_app`);
        try {
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code)).toEqual(['RUNTIME_ROLE_TRUNCATE_PRIVILEGE']);
          expectRefused(brokerCli(), 'RUNTIME_ROLE_TRUNCATE_PRIVILEGE');
          // New protected descendants make the old parent CASCADE probe fail closed too; the privilege remains
          // unacceptable because unprotected application tables can still be truncated.
          await runtime.query('BEGIN');
          try { await expect(runtime.query(`TRUNCATE "EntryExposureClaim" CASCADE`)).rejects.toThrow(/append-only|forbidden/); } finally { await runtime.query('ROLLBACK'); }
        } finally { await sec.query(`REVOKE TRUNCATE ON ${legacyTables} FROM ai_trader_app`); }
        await sec.query(`GRANT TRUNCATE ON public."PaperAssuranceActiveEpoch" TO ai_trader_app`);
        try {
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code).sort())
            .toEqual(['B2_POLICY_RELATION_GRANTED', 'RUNTIME_ROLE_TRUNCATE_PRIVILEGE']);
        } finally {
          await sec.query(`REVOKE TRUNCATE ON public."PaperAssuranceActiveEpoch" FROM ai_trader_app`);
        }
        for (const grant of [`GRANT TRUNCATE ON "EntryExposureClaim" TO ai_trader_app`, `GRANT TRUNCATE ON "Signal" TO PUBLIC`]) {
          try {
            await sec.query(grant);
            expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code), grant).toEqual(['RUNTIME_ROLE_TRUNCATE_PRIVILEGE']);
            expectRefused(brokerCli());
          } finally { await sec.query(grant.replace('GRANT', 'REVOKE').replace(' TO ', ' FROM ')); }
        }
        await secClean();
      });

      it('control 5: a TRIGGER privilege on a protected table is refused', async () => {
        for (const [grant, table] of [[`GRANT TRIGGER ON "EntryExposureClaim" TO ai_trader_app`, 'EntryExposureClaim'], [`GRANT TRIGGER ON "OrderIntent" TO PUBLIC`, 'OrderIntent']] as const) {
          try {
            await sec.query(grant);
            const report = await preflight('BROKER_ENABLED');
            expect(report.findings.map(finding => finding.code), grant).toEqual(['RUNTIME_ROLE_TRIGGER_PRIVILEGE']);
            expect(report.findings[0]!.detail).toContain(table);
            expectRefused(brokerCli());
          } finally { await sec.query(grant.replace('GRANT', 'REVOKE').replace(' TO ', ' FROM ')); }
        }
        await secClean();
      });

      it('control 6: CREATE on the application schema is refused, directly or through PUBLIC', async () => {
        for (const [grant, undo] of [[`GRANT CREATE ON SCHEMA public TO ai_trader_app`, `REVOKE CREATE ON SCHEMA public FROM ai_trader_app`], [`GRANT CREATE ON SCHEMA public TO PUBLIC`, `REVOKE CREATE ON SCHEMA public FROM PUBLIC`]] as const) {
          try {
            await sec.query(grant);
            expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code), grant).toEqual(['RUNTIME_ROLE_SCHEMA_CREATE_PRIVILEGE']);
            expectRefused(brokerCli());
          } finally { await sec.query(undo); }
        }
        await secClean();
      });

      it('control 7: the database-level CREATE privilege is refused', async () => {
        try {
          await sec.query(`GRANT CREATE ON DATABASE "${secDatabase}" TO ai_trader_app`);
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code)).toEqual(['RUNTIME_ROLE_DATABASE_CREATE_PRIVILEGE']);
          expectRefused(brokerCli());
        } finally { await sec.query(`REVOKE CREATE ON DATABASE "${secDatabase}" FROM ai_trader_app`); }
        await secClean();
      });

      it('privileges gained through a role membership or object ownership are refused as well', async () => {
        if (versionNum < 160000) return;
        await sec.query(`CREATE ROLE sec_priv_group NOLOGIN`);
        try {
          await sec.query(`GRANT TRUNCATE ON ALL TABLES IN SCHEMA public TO sec_priv_group`);
          await sec.query(`GRANT sec_priv_group TO ai_trader_app WITH INHERIT TRUE, SET FALSE`);
          const inherited = (await preflight('BROKER_ENABLED')).findings.map(finding => finding.code);
          expect(inherited).toEqual(expect.arrayContaining(['RUNTIME_ROLE_TRUNCATE_PRIVILEGE', 'RUNTIME_ROLE_MEMBERSHIP']));
          await sec.query(`REVOKE sec_priv_group FROM ai_trader_app`);
          await sec.query(`GRANT sec_priv_group TO ai_trader_app WITH INHERIT FALSE, SET TRUE`);
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code)).toContain('RUNTIME_ROLE_MEMBERSHIP');
        } finally {
          await sec.query(`REVOKE sec_priv_group FROM ai_trader_app`).catch(() => undefined);
          await sec.query(`DROP OWNED BY sec_priv_group`); await sec.query(`DROP ROLE sec_priv_group`);
        }
        try {
          await sec.query(`ALTER TABLE "EntryExposureClaim" OWNER TO ai_trader_app`);
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code)).toContain('RUNTIME_ROLE_OWNS_OBJECTS');
        } finally { await sec.query(`ALTER TABLE "EntryExposureClaim" OWNER TO ai_trader_migrator`); }
        await secClean();
      });

      const guardTrigger = `"EntryExposureClaim_external_signal_delete_guard" ON "EntryExposureClaim"`;
      const originalGuard = `CREATE TRIGGER "EntryExposureClaim_external_signal_delete_guard" BEFORE DELETE ON "EntryExposureClaim" FOR EACH ROW EXECUTE FUNCTION external_signal_exposure_claim_delete_guard()`;
      const withReplacedGuard = async (replacement: string, expectedFields: string[]) => {
        try {
          await sec.query(`DROP TRIGGER ${guardTrigger}`); await sec.query(replacement);
          const report = await preflight('BROKER_ENABLED');
          expect(report.findings.map(finding => finding.code), JSON.stringify(report.findings)).toEqual(['TRIGGER_DEFINITION_CHANGED']);
          expect((report.findings[0]!.detail as Array<{ fields: string[] }>)[0]!.fields).toEqual(expect.arrayContaining(expectedFields));
          expectRefused(brokerCli(), 'TRIGGER_DEFINITION_CHANGED');
        } finally { await sec.query(`DROP TRIGGER IF EXISTS ${guardTrigger}`); await sec.query(originalGuard); }
        await secClean();
      };

      it('control 8: a delete guard changed to AFTER INSERT is refused, though present, enabled and bound to the same function', () =>
        withReplacedGuard(`CREATE TRIGGER "EntryExposureClaim_external_signal_delete_guard" AFTER INSERT ON "EntryExposureClaim" FOR EACH ROW EXECUTE FUNCTION external_signal_exposure_claim_delete_guard()`, ['timing', 'events']));

      it('control 9: a delete guard neutralized by WHEN (false) is refused; so are statement scope and a different event set', async () => {
        await withReplacedGuard(`CREATE TRIGGER "EntryExposureClaim_external_signal_delete_guard" BEFORE DELETE ON "EntryExposureClaim" FOR EACH ROW WHEN (false) EXECUTE FUNCTION external_signal_exposure_claim_delete_guard()`, ['when']);
        await withReplacedGuard(`CREATE TRIGGER "EntryExposureClaim_external_signal_delete_guard" BEFORE DELETE ON "EntryExposureClaim" FOR EACH STATEMENT EXECUTE FUNCTION external_signal_exposure_claim_delete_guard()`, ['scope']);
        await withReplacedGuard(`CREATE TRIGGER "EntryExposureClaim_external_signal_delete_guard" BEFORE UPDATE ON "EntryExposureClaim" FOR EACH ROW EXECUTE FUNCTION external_signal_exposure_claim_delete_guard()`, ['events']);
      });

      it('control 10: a protected function body replaced with a no-op that keeps its trusted search_path is refused', async () => {
        const original = (await sec.query(`SELECT pg_get_functiondef('external_signal_exposure_claim_delete_guard()'::regprocedure) AS def`)).rows[0].def as string;
        try {
          await sec.query(`CREATE OR REPLACE FUNCTION external_signal_exposure_claim_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$ BEGIN RETURN OLD; END $$`);
          const report = await preflight('BROKER_ENABLED');
          // The earlier pin-only audit is blind to this; the reviewed body digest is not.
          expect(report.findings.map(finding => finding.code)).toEqual(['PROTECTED_FUNCTION_CHANGED']);
          expect(JSON.stringify(report.findings[0]!.detail)).toContain('bodySha256');
          expectRefused(brokerCli(), 'PROTECTED_FUNCTION_CHANGED');
        } finally { await sec.query(original); }
        await secClean();
      });

      it('refuses unreviewed new functions and triggers', async () => {
        try {
          await sec.query(`CREATE FUNCTION sec_unreviewed_probe() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$ BEGIN RETURN NEW; END $$`);
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code)).toEqual(['FUNCTION_NOT_IN_MANIFEST']);
          await sec.query(`CREATE TRIGGER sec_unreviewed_trigger BEFORE INSERT ON "Signal" FOR EACH ROW EXECUTE FUNCTION sec_unreviewed_probe()`);
          expect((await preflight('BROKER_ENABLED')).findings.map(finding => finding.code)).toEqual(['FUNCTION_NOT_IN_MANIFEST', 'TRIGGER_NOT_IN_MANIFEST']);
          expectRefused(brokerCli());
        } finally { await sec.query(`DROP TRIGGER IF EXISTS sec_unreviewed_trigger ON "Signal"`); await sec.query(`DROP FUNCTION IF EXISTS sec_unreviewed_probe()`); }
        await secClean();
      });

      const triggerDef = async (table: string, trigger: string) => (await sec.query(`SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t WHERE t.tgrelid=$1::regclass AND t.tgname=$2`, [`public."${table}"`, trigger])).rows[0].def as string;
      const splitKey = (key: string) => key.split('/') as [string, string];
      // Committed drop, visible to the runtime session and the CLI. The trigger is restored from its catalog definition;
      // secClean then proves the restoration equals the reviewed manifest.
      const dropCommitted = async (key: string, assess: () => Promise<void> | void) => {
        const [table, trigger] = splitKey(key); const def = await triggerDef(table, trigger);
        try { await sec.query(`DROP TRIGGER "${trigger}" ON public."${table}"`); await assess(); }
        finally { await sec.query(def); }
        await secClean();
      };

      it('refuses every reviewed trigger that is missing, including the critical and the otherwise harmless ones', async () => {
        const critical = new Set(CRITICAL_TRIGGERS.map(([table, trigger]) => `${table}/${trigger}`));
        const noncritical = Object.keys(SECURITY_MANIFEST.triggers).filter(key => !critical.has(key));
        expect(noncritical.length).toBeGreaterThan(100);
        const harmless = noncritical.find(key => !['EntryExposureClaimEvent/EntryExposureClaimEvent_append_only', 'OrderIntent/OrderIntent_require_market_policy_enforcement_obligation'].includes(key) && SECURITY_MANIFEST.triggers[key]!.when === '' && SECURITY_MANIFEST.triggers[key]!.events === 'UPDATE')!;
        expect(harmless).toBeDefined();
        for (const key of ['EntryExposureClaimEvent/EntryExposureClaimEvent_append_only', 'OrderIntent/OrderIntent_require_market_policy_enforcement_obligation', harmless]) {
          expect(SECURITY_MANIFEST.triggers[key], key).toBeDefined();
          await dropCommitted(key, async () => {
            const report = await preflight('BROKER_ENABLED');
            expect(report.findings.map(finding => finding.code), key).toContain('PROTECTED_TRIGGER_MISSING');
            expect(report.ready).toBe(false); expect(report.brokerReadinessAuthorized).toBe(false); expect(report.startupAllowed).toBe(false);
            const refused = brokerCli(); expect(refused.status, key).toBe(1); expectRefused(refused, 'PROTECTED_TRIGGER_MISSING');
          });
        }
        // Sweep: every other noncritical reviewed trigger, dropped one at a time inside a transaction that is rolled back
        // (so nothing is re-created from a deparsed definition), is reported missing by the broker-enabled assessment.
        const survivors: string[] = [];
        for (const key of noncritical) {
          const [table, trigger] = splitKey(key);
          await sec.query('BEGIN');
          try {
            await sec.query(`DROP TRIGGER "${trigger}" ON public."${table}"`);
            const report = await assessDatabaseSecurity(rowsOf(sec) as never, { mode: 'BROKER_ENABLED', expected: { role: 'postgres', database: secDatabase, schema: 'public' } });
            if (!report.findings.some(finding => finding.code === 'PROTECTED_TRIGGER_MISSING') || report.brokerReadinessAuthorized) survivors.push(key);
          } finally { await sec.query('ROLLBACK'); }
        }
        expect(survivors, 'reviewed triggers whose absence went undetected').toEqual([]);
        await secClean();
      }, 180_000);

      it('hashes function bodies with CRLF equal to LF but keeps a standalone carriage return significant', async () => {
        const { readSecurityCatalog, bodyDigestSql } = await import('../../services/database-security-readiness.service.js');
        const definition = (eol: string) => `CREATE FUNCTION sec_digest_probe() RETURNS text LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$${eol}SELECT 'a'::text${eol}$$`;
        const digest = async (sql: string) => { await sec.query(sql); try { return (await readSecurityCatalog(rowsOf(sec) as never)).functions['sec_digest_probe()']!.bodySha256; } finally { await sec.query(`DROP FUNCTION sec_digest_probe()`); } };
        const lf = await digest(definition('\n')); const crlf = await digest(definition('\r\n')); const cr = await digest(definition('\r'));
        expect(crlf).toBe(lf); expect(cr).not.toBe(lf);
        const literal = async (body: string) => (await sec.query(`SELECT ${bodyDigestSql('$1::text')} AS d`, [body])).rows[0].d as string;
        expect(await literal('x\r\ny')).toBe(await literal('x\ny'));
        expect(await literal("'ab\rc'")).not.toBe(await literal("'abc'"));
        await secClean();
      });

      it('control 11: a standalone carriage return placed inside a status literal changes the digest and is refused', async () => {
        const original = (await sec.query(`SELECT pg_get_functiondef('external_signal_order_intent_dispatch_quarantine()'::regprocedure) AS def`)).rows[0].def as string;
        const needle = "NEW.status IN ('received','pending','blocked','failed')";
        expect(original).toContain(needle);
        try {
          await sec.query(original.replace(needle, "NEW.status IN ('received','pending','blocked\r','failed')"));
          const report = await preflight('BROKER_ENABLED');
          expect(report.findings.map(finding => finding.code)).toEqual(['PROTECTED_FUNCTION_CHANGED']);
          expectRefused(brokerCli(), 'PROTECTED_FUNCTION_CHANGED');
        } finally { await sec.query(original); }
        await secClean();
      });

      it('control 12: the backend always runs in public, so a DATABASE_URL naming another schema is rejected rather than assessed', async () => {
        for (const suffix of ['?schema=other', '?schema=trading', '?schema=public&schema=other']) {
          const result = cli(['--mode', 'broker-enabled'], `${secUrl('ai_trader_app')}${suffix}`);
          expect(result.status, suffix).toBe(64); expect(result.stdout).toBe(''); expect(result.stderr).toMatch(/always runs in "public"/);
          expect(result.report?.brokerReadinessAuthorized ?? false).toBe(false);
        }
        expect(cli(['--mode', 'broker-enabled'], `${secUrl('ai_trader_app')}?schema=public`).report?.brokerReadinessAuthorized).toBe(true);
        // A connection whose active schema differs from the runtime schema is not authorized either.
        const other = await assessDatabaseSecurity(rowsOf(runtime) as never, { mode: 'BROKER_ENABLED', expected: { role: 'ai_trader_app', database: secDatabase, schema: 'other' } });
        expect(other.brokerReadinessAuthorized).toBe(false); expect(other.findings.map(finding => finding.code)).toContain('RUNTIME_IDENTITY_MISMATCH');
      });

      it('keeps the reviewed manifest equal to what a fresh migration installs, and consistent with the critical-trigger list', async () => {
        const { readSecurityCatalog, compareWithManifest } = await import('../../services/database-security-readiness.service.js');
        const { SECURITY_MANIFEST } = await import('../../services/database-security-manifest.js');
        const catalog = await readSecurityCatalog(rowsOf(sec) as never);
        const drift = compareWithManifest(catalog);
        expect(drift, 'regenerate with scripts/generate-database-security-manifest.ts after a migration changes a function or trigger').toEqual({ functionsChanged: [], functionsMissing: [], functionsUnreviewed: [], triggersChanged: [], triggersMissing: [], triggersUnreviewed: [] });
        for (const [table, trigger, fn] of CRITICAL_TRIGGERS) expect(SECURITY_MANIFEST.triggers[`${table}/${trigger}`], `${table}/${trigger}`).toMatchObject({ function: `${fn}()`, enabled: 'O', timing: expect.stringMatching(/^(BEFORE|AFTER)$/), scope: expect.stringMatching(/^(ROW|STATEMENT)$/) });
        expect(SECURITY_MANIFEST.migration).toBe((await sec.query(`SELECT migration_name FROM _prisma_migrations ORDER BY migration_name DESC LIMIT 1`)).rows[0].migration_name);
      });
    });
  });
});
