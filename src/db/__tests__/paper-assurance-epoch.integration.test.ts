import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { acquireBrokerEvidence, inspectQuantityEvidence, publishQuantityDiagnostic } from '../../services/broker-evidence-observation.service.js';
import { assessDatabaseSecurity, compareWithManifest, readSecurityCatalog } from '../../services/database-security-readiness.service.js';
import { createDisposablePostgresDatabase, type DisposablePostgresDatabase } from './disposable-postgres.js';

import { beginFixtureWriters, verifyFixtureRelationSnapshot, withFixtureWriters, type FixtureWriter } from './paper-assurance-fixture-locks.js';

const credentialsFixture = vi.hoisted(() => ({
  db: undefined as PrismaClient | undefined,
  brokerAccount: vi.fn(),
}));
vi.mock('../prisma.js', () => ({
  get prisma() {
    if (!credentialsFixture.db) throw new Error('Disposable credential database is unavailable');
    return credentialsFixture.db;
  },
}));
vi.mock('../../services/account.service.js', () => ({ getNormalizedAccount: credentialsFixture.brokerAccount }));
vi.mock('../../services/trading-account.service.js', () => ({
  getTradingAccountForAdmin: (id: number) => credentialsFixture.db!.tradingAccount.findUnique({
    where: { id }, select: { id: true },
  }),
}));
vi.mock('../../config/env.js', () => ({
  env: {
    TRADING_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 42).toString('base64'),
    TRADING_CREDENTIAL_ENCRYPTION_KEY_ID: 'disposable-b2-fixture',
  },
}));

const describeDatabase = process.env.RUN_DATABASE_INTEGRITY_TESTS === '1' && process.env.DATABASE_URL
  ? describe
  : describe.skip;

describeDatabase('inert PAPER assurance eligibility epochs', () => {
  let disposable: DisposablePostgresDatabase;
  let db: PrismaClient;

  beforeAll(async () => {
    disposable = await createDisposablePostgresDatabase(process.env.DATABASE_URL!, 'b2_epoch');
    await disposable.migrate();
    await disposable.verify();
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: disposable.url }) });
    credentialsFixture.db = db;
    await fixtureSql('assumption', Prisma.sql`INSERT INTO public."PaperAssuranceAssumptionSet" ("version", definition) VALUES (1, '{}')`);
    await fixtureSql('policy', Prisma.sql`INSERT INTO public."PaperAssurancePolicyVersion"
      (version, "assumptionVersion", "assumptionDigest", "maxObservationAgeMs", "maxProofLifetimeMs", definition)
      SELECT 1, version, digest, 600000, 600000, '{}' FROM public."PaperAssuranceAssumptionSet"`);
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await disposable?.drop();
  });

  it('has zero Prisma drift after a clean migration replay', () => {
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'diff', '--from-config-datasource',
      '--to-schema', 'prisma/schema.prisma', '--exit-code'], {
      env: { ...process.env, DATABASE_URL: disposable.url }, timeout: 120_000, stdio: 'pipe',
    });
  }, 120_000);

  async function fixtureSql(writer: FixtureWriter, statement: Prisma.Sql) {
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      return (await withFixtureWriters(owner, [writer], () => owner.query(statement.text, [...statement.values]))).rows;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === '55P03'
          && error.message.includes('relation "public.Subscription"')) {
        // NOWAIT has already returned. Capture currently granted conflicting locks
        // without creating a waiter or changing the fixture's lock deadline.
        const { rows } = await owner.query(`SELECT l.pid, l.mode, a.state, a.wait_event_type, a.wait_event,
          a.application_name, a.backend_type, a.xact_start
          FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'relation' AND l.relation = 'public."Subscription"'::regclass
            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND l.granted
            AND l.mode NOT IN ('AccessShareLock', 'RowShareLock')
          ORDER BY l.pid, l.mode`).catch(() => ({ rows: [] }));
        console.error('Subscription NOWAIT lock snapshot', { writer, rows });
      }
      throw error;
    } finally {
      await owner.end();
    }
  }

  function lockRefusal(reason = /^(?:could not obtain lock on (?:row in )?relation "[^"]+"|B2 .+ unavailable)$/) {
    return {
      code: '55P03',
      message: expect.stringMatching(new RegExp(
        '^(?![\\s\\S]*canceling statement due to lock timeout)[\\s\\S]*?(?:' + reason.source + ')', reason.flags,
      )),
    };
  }

  async function expectAttemptAdvisorySet(
    observer: Client, pid: number, accountId: number, securityId: number, qualified: boolean,
  ) {
    const { rows } = await observer.query(`
      WITH expected AS (
        SELECT 4212::bigint AS classid, 2::bigint AS objid, 2 AS objsubid
        UNION ALL SELECT 4212, 1, 2 WHERE $4::boolean
        UNION ALL
        SELECT (key >> 32) & 4294967295, key & 4294967295, 1
        FROM (
          SELECT hashtextextended(key, 0) AS key FROM unnest(ARRAY[
            'entry-exposure:' || $2::integer || ':' || $3::integer, 'b1-evidence:' || $2::integer
          ]) AS keys(key)
          UNION ALL
          SELECT hashtextextended(key, 0) FROM public."PaperAssuranceFixtureIdentity" i,
            LATERAL unnest(ARRAY['b2:alpaca:paper:number:' || i."brokerAccountNumber",
              'b2:alpaca:paper:uuid:' || i."brokerAccountUuid"]) AS keys(key)
          WHERE i."accountId" = $2 AND $4
        ) hashes
      ), held AS (
        SELECT classid::bigint, objid::bigint, objsubid, mode, granted FROM pg_locks
        WHERE pid = $1 AND locktype = 'advisory'
      )
      SELECT
        NOT EXISTS (SELECT *, 'ExclusiveLock', true FROM expected EXCEPT ALL SELECT * FROM held)
        AND NOT EXISTS (SELECT * FROM held EXCEPT ALL SELECT *, 'ExclusiveLock', true FROM expected) AS exact
    `, [pid, accountId, securityId, qualified]);
    expect(rows).toEqual([{ exact: true }]);
  }

  async function probeTuple(
    peer: Client, select: string, value: string | number,
    compatible: 'KEY SHARE' | 'SHARE' | 'NO KEY UPDATE',
    conflicting: 'SHARE' | 'NO KEY UPDATE' | 'UPDATE',
  ) {
    await peer.query('BEGIN');
    try {
      await expect(peer.query(`${select} FOR ${compatible} NOWAIT`, [value]))
        .resolves.toMatchObject({ rowCount: 1 });
      await expect(peer.query(`${select} FOR ${conflicting} NOWAIT`, [value]))
        .rejects.toMatchObject(lockRefusal());
    } finally {
      await peer.query('ROLLBACK');
    }
  }

  async function fixture(sharedSecurity?: { id: number; symbol: string }) {
    const key = randomUUID().replaceAll('-', '');
    const user = await db.user.create({ data: { email: key + '@example.invalid' } });
    const account = await db.tradingAccount.create({
      data: { accountHolderUserId: user.id, displayName: key, brokerAccountId: key },
    });
    const credential = await db.tradingAccountCredential.create({
      data: { tradingAccountId: account.id, status: 'ACTIVE', keyFingerprint: key, verifiedAt: new Date() },
    });
    const strategy = await db.strategy.create({ data: { key, name: key } });
    const security = sharedSecurity ?? await db.security.create({ data: { symbol: key, name: key, assetType: 'STOCK' } });
    const exitProfile = await db.exitProfile.create({
      data: { key, name: key, exitMode: 'fixture', takeProfitBehavior: 'fixture' },
    });
    const subscription = await db.subscription.create({
      data: { key, name: key, symbol: security.symbol, strategyId: strategy.id, securityId: security.id, exitProfileId: exitProfile.id },
    });
    const assignment = await db.tradingAccountSubscription.create({
      data: { tradingAccountId: account.id, subscriptionId: subscription.id },
    });
    return { account, credential, strategy, security, subscription, assignment, key };
  }

  function identityStatement(f: Awaited<ReturnType<typeof fixture>>, providerUuid: string) {
    return Prisma.sql`
      INSERT INTO public."PaperAssuranceFixtureIdentity"
        ("accountId", "brokerAccountNumber", "brokerAccountUuid", "credentialId", "credentialFingerprint", "evidenceReference")
      VALUES (${f.account.id}, ${f.key}, ${providerUuid}::uuid, ${f.credential.id}, ${f.credential.keyFingerprint}, 'isolated-fixture-evidence')`;
  }

  function bind(f: Awaited<ReturnType<typeof fixture>>, providerUuid = randomUUID()) {
    return fixtureSql('identity', identityStatement(f, providerUuid));
  }

  function epochStatement(f: Awaited<ReturnType<typeof fixture>>, assignmentId = f.assignment.id, providerAssetId = 'fixture-asset') {
    return Prisma.sql`
      INSERT INTO public."PaperAssuranceEligibilityEpoch"
        (id, "accountId", namespace, environment, endpoint, "credentialId", "credentialFingerprint",
         "configurationRevision", "assumptionVersion", "assumptionDigest", "assignmentId",
         "strategyId", "subscriptionId", "securityId", "providerAssetId", version, "publicationEligible")
      SELECT gen_random_uuid(), ${f.account.id}, 'ALPACA_TRADING', 'PAPER', 'https://paper-api.alpaca.markets',
         ${f.credential.id}, ${f.credential.keyFingerprint}, 'fixture-revision', "version", digest, ${assignmentId},
         ${f.strategy.id}, ${f.subscription.id}, ${f.security.id}, ${providerAssetId}, 99, true
      FROM public."PaperAssuranceAssumptionSet" WHERE "version" = 1
      RETURNING version, "publicationEligible"`;
  }

  function insertEpoch(f: Awaited<ReturnType<typeof fixture>>, assignmentId = f.assignment.id) {
    return fixtureSql('epoch', epochStatement(f, assignmentId));
  }

  it('locks policy keys before DML and takes only KEY SHARE on the assumption FK target', async () => {
    const writer = new Client({ connectionString: disposable.url });
    const probe = new Client({ connectionString: disposable.url });
    await Promise.all([writer.connect(), probe.connect()]);
    const assumption = 'INSERT INTO public."PaperAssuranceAssumptionSet" (version, definition) VALUES (2, \'{}\')';
    const policy = `INSERT INTO public."PaperAssurancePolicyVersion"
      (version, "assumptionVersion", "assumptionDigest", "maxObservationAgeMs", "maxProofLifetimeMs", definition)
      SELECT 2, version, digest, 600000, 600000, '{}' FROM public."PaperAssuranceAssumptionSet" WHERE version = 1`;
    const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const verifyParked = async () => {
      expect((await probe.query(`
        SELECT a.wait_event_type, pg_blocking_pids(a.pid) AS blockers, l.classid::int, l.objid::int, l.objsubid
        FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
        WHERE a.pid = $1 AND l.locktype = 'advisory' AND l.granted`, [pid])).rows)
        .toEqual([{ wait_event_type: 'Client', blockers: [], classid: 4212, objid: 1, objsubid: 2 }]);
    };
    try {
      const assumptionPlan = await beginFixtureWriters(writer, ['assumption']);
      await writer.query(assumption);
      await verifyFixtureRelationSnapshot(writer, assumptionPlan);
      await verifyParked();
      const duplicate = vi.fn(() => probe.query(assumption));
      await expect(withFixtureWriters(probe, ['assumption'], duplicate)).rejects.toMatchObject(lockRefusal());
      expect(duplicate).not.toHaveBeenCalled();
      await writer.query('ROLLBACK');
      await beginFixtureWriters(probe, ['assumption']);
      await expect(probe.query(assumption)).resolves.toMatchObject({ rowCount: 1 });
      await expect(probe.query(assumption)).rejects.toMatchObject({ code: '23514' });
      await probe.query('ROLLBACK');

      const policyPlan = await beginFixtureWriters(writer, ['policy']);
      await writer.query(policy);
      await verifyFixtureRelationSnapshot(writer, policyPlan);
      await verifyParked();
      await probe.query('BEGIN');
      const target = 'SELECT version FROM public."PaperAssuranceAssumptionSet" WHERE version = 1';
      await expect(probe.query(target + ' FOR NO KEY UPDATE NOWAIT')).resolves.toMatchObject({ rowCount: 1 });
      await expect(probe.query(target + ' FOR UPDATE NOWAIT')).rejects.toMatchObject(lockRefusal());
      await probe.query('ROLLBACK');
      await writer.query('ROLLBACK');
      await beginFixtureWriters(probe, ['policy']);
      await expect(probe.query(policy)).resolves.toMatchObject({ rowCount: 1 });
      await expect(probe.query(policy)).rejects.toMatchObject({ code: '23514' });
      await probe.query('ROLLBACK');
    } finally {
      await Promise.all([writer.query('ROLLBACK'), probe.query('ROLLBACK')]);
      await Promise.all([writer.end(), probe.end()]);
    }
  });

  it('serializes two first epoch writers and rolls back the uncommitted slot', async () => {
    const f = await fixture();
    const uuid = randomUUID();
    const writer = new Client({ connectionString: disposable.url });
    const observer = new Client({ connectionString: disposable.url });
    await Promise.all([writer.connect(), observer.connect()]);
    const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const statement = epochStatement(f);
    const snapshot = () => observer.query(`
      SELECT (SELECT count(*)::int FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1) AS epochs,
             (SELECT count(*)::int FROM public."PaperAssuranceActiveEpoch" WHERE "accountId" = $1) AS slots
    `, [f.account.id]);
    const advisory = (epoch: boolean) => observer.query(`
      WITH expected(key) AS (
        VALUES (hashtextextended('b2:alpaca:paper:number:' || $2, 0)),
               (hashtextextended('b2:alpaca:paper:uuid:' || $3, 0))
        UNION ALL
        SELECT hashtextextended('entry-exposure:' || $4 || ':' || $5, 0) WHERE $6::boolean
      ), held AS (
        SELECT classid, objid, objsubid, mode FROM pg_locks
        WHERE pid = $1 AND locktype = 'advisory' AND granted
      )
      SELECT wait_event_type, pg_blocking_pids(pid) AS blockers,
        (SELECT count(*)::int FROM held) AS keys,
        EXISTS (SELECT FROM held WHERE (classid::bigint, objid::bigint, objsubid, mode) =
          (4212, 2, 2, 'ExclusiveLock')) AS fixture,
        NOT EXISTS (SELECT key FROM expected EXCEPT
          SELECT (classid::bigint << 32) | objid::bigint FROM held
          WHERE objsubid = 1 AND mode = 'ExclusiveLock') AS exact_hashed_keys
      FROM pg_stat_activity WHERE pid = $1`,
    [pid, f.key, uuid, String(f.account.id), String(f.security.id), epoch]);
    try {
      const identityPlan = await beginFixtureWriters(writer, ['identity']);
      const identity = identityStatement(f, uuid);
      expect((await writer.query(identity.text, [...identity.values])).rowCount).toBe(1);
      await verifyFixtureRelationSnapshot(writer, identityPlan);
      expect((await advisory(false)).rows).toEqual([
        { wait_event_type: 'Client', blockers: [], keys: 3, fixture: true, exact_hashed_keys: true },
      ]);
      await expect(bind(f, uuid)).rejects.toMatchObject(lockRefusal());
      await writer.query('ROLLBACK');
      await bind(f, uuid);

      for (const [target, key, id] of [
        ['PaperAssuranceAssumptionSet', 'version', 1],
        ['PaperAssuranceFixtureIdentity', '"accountId"', f.account.id],
      ] as const) {
        await observer.query('BEGIN');
        expect((await observer.query(
          `SELECT 1 FROM public."${target}" WHERE ${key} = $1 FOR UPDATE NOWAIT`, [id],
        )).rowCount).toBe(1);
        await expect(insertEpoch(f)).rejects.toMatchObject(lockRefusal(new RegExp(
          `^could not obtain lock on row in relation "${target}"$`,
        )));
        expect((await snapshot()).rows).toEqual([{ epochs: 0, slots: 0 }]);
        await observer.query('COMMIT');
        const retryPlan = await beginFixtureWriters(writer, ['epoch']);
        expect((await writer.query(statement.text, [...statement.values])).rows)
          .toEqual([{ version: 1, publicationEligible: false }]);
        await verifyFixtureRelationSnapshot(writer, retryPlan);
        await writer.query('ROLLBACK');
      }

      // Hold both advisory targets, then only the later exposure target.
      // The conflicting guard identifies which category was reached first.
      const exposureKey = `entry-exposure:${f.account.id}:${f.security.id}`;
      const blockedKeys = async (keys: string[], reason: RegExp) => {
        await observer.query('BEGIN');
        try {
          for (const key of keys) await observer.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
          await expect(insertEpoch(f)).rejects.toMatchObject(lockRefusal(reason));
          expect((await snapshot()).rows).toEqual([{ epochs: 0, slots: 0 }]);
        } finally {
          await observer.query('ROLLBACK');
        }
      };
      await blockedKeys([`b2:alpaca:paper:uuid:${uuid}`, exposureKey], /canonical broker identity lock unavailable/);
      await blockedKeys([exposureKey], /fixture exposure lock unavailable/);

      const plan = await beginFixtureWriters(writer, ['epoch']);
      expect((await writer.query(statement.text, [...statement.values])).rows)
        .toEqual([{ version: 1, publicationEligible: false }]);
      await verifyFixtureRelationSnapshot(writer, plan);
      expect((await advisory(true)).rows).toEqual([
        { wait_event_type: 'Client', blockers: [], keys: 4, fixture: true, exact_hashed_keys: true },
      ]);
      await probeTuple(observer, 'SELECT id FROM public."TradingAccount" WHERE id = $1',
        f.account.id, 'KEY SHARE', 'SHARE');
      for (const [table, key, value] of [
        ['PaperAssuranceFixtureIdentity', '"accountId"', f.account.id],
        ['TradingAccountCredential', 'id', f.credential.id],
        ['TradingAccountSubscription', 'id', f.assignment.id],
        ['Subscription', 'id', f.subscription.id],
        ['Security', 'id', f.security.id],
        ['PaperAssuranceAssumptionSet', 'version', 1],
      ] as const) {
        await probeTuple(observer, `SELECT 1 FROM public."${table}" WHERE ${key} = $1`,
          value, 'NO KEY UPDATE', 'UPDATE');
      }
      await expect(insertEpoch(f)).rejects.toMatchObject(lockRefusal());
      expect((await snapshot()).rows).toEqual([{ epochs: 0, slots: 0 }]);
      await writer.query('ROLLBACK');
      expect((await snapshot()).rows).toEqual([{ epochs: 0, slots: 0 }]);
      await writer.query('BEGIN');
      await writer.query('UPDATE public."TradingAccount" SET "brokerAccountId" = $1 WHERE id = $2',
        [randomUUID().replaceAll('-', ''), f.account.id]);
      await expect(insertEpoch(f)).rejects.toMatchObject(lockRefusal());
      await writer.query('COMMIT');
      await expect(insertEpoch(f)).rejects.toThrow(/missing or duplicate PAPER broker identity/i);
      expect((await snapshot()).rows).toEqual([{ epochs: 0, slots: 0 }]);
      await writer.query('UPDATE public."TradingAccount" SET "brokerAccountId" = $1 WHERE id = $2', [f.key, f.account.id]);
      await expect(insertEpoch(f)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
      await expect(insertEpoch(f)).rejects.toMatchObject({ code: '23505' });
      expect((await snapshot()).rows).toEqual([{ epochs: 1, slots: 1 }]);
    } finally {
      await Promise.all([writer.query('ROLLBACK'), observer.query('ROLLBACK')]);
      await Promise.all([writer.end(), observer.end()]);
    }
  }, 30_000);

  it('accepts the exact approved constant-false predicate in the database readiness assessment', async () => {
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      const report = await assessDatabaseSecurity(
        async (sql, params) => (await owner.query(sql, params)).rows as never,
        { mode: 'ADMIN_DIAGNOSTIC' },
      );
      expect(report.findings).toEqual([]);
      expect((await owner.query(`SELECT public.b2_fixture_closure_authorized() AS closure,
        public.b2_publication_authorized() AS publication`)).rows).toEqual([{ closure: false, publication: false }]);
    } finally {
      await owner.end();
    }
  });

  it.each(['b2_fixture_closure_authorized', 'b2_publication_authorized'])(
    'fails readiness for catalog and privilege drift of %s', async predicate => {
      const owner = new Client({ connectionString: disposable.url });
      await owner.connect();
      const signature = `public.${predicate}()`;
      try {
        await owner.query('BEGIN');
        await owner.query('CREATE ROLE b2_readiness_runtime; CREATE ROLE b2_readiness_delegate');
        const findings = async () => (await assessDatabaseSecurity(
          async (sql, params) => (await owner.query(sql, params)).rows as never,
          { mode: 'ADMIN_DIAGNOSTIC', inspectRole: 'b2_readiness_runtime' },
        )).findings.map(finding => finding.code);
        const cases: [string, string[]][] = [
          [`ALTER FUNCTION ${signature} RESET search_path`, ['FUNCTION_SEARCH_PATH_UNPINNED', 'B2_AUTHORIZATION_FUNCTION_CONFIG_DRIFT']],
          [`ALTER FUNCTION ${signature} SET search_path = public, pg_catalog`, ['FUNCTION_SEARCH_PATH_UNPINNED', 'B2_AUTHORIZATION_FUNCTION_CONFIG_DRIFT']],
          [`ALTER FUNCTION ${signature} SET work_mem = '8MB'`, ['B2_AUTHORIZATION_FUNCTION_CONFIG_DRIFT']],
          [`CREATE OR REPLACE FUNCTION ${signature} RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
            SET search_path = pg_catalog, public, pg_temp AS 'SELECT true'`, ['PROTECTED_FUNCTION_CHANGED']],
          [`ALTER FUNCTION ${signature} VOLATILE`, ['PROTECTED_FUNCTION_CHANGED']],
          [`ALTER FUNCTION ${signature} IMMUTABLE`, ['PROTECTED_FUNCTION_CHANGED']],
          [`ALTER FUNCTION ${signature} SECURITY DEFINER`, ['PROTECTED_FUNCTION_CHANGED', 'FUNCTION_SECURITY_DEFINER']],
          [`ALTER FUNCTION ${signature} OWNER TO b2_readiness_delegate`, ['B2_FUNCTION_OWNER_DRIFT']],
          [`GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`, ['B2_FUNCTION_EXECUTE_GRANTED']],
          [`GRANT EXECUTE ON FUNCTION ${signature} TO b2_readiness_runtime`, ['B2_FUNCTION_EXECUTE_GRANTED']],
          [`GRANT EXECUTE ON FUNCTION ${signature} TO b2_readiness_delegate;
            GRANT b2_readiness_delegate TO b2_readiness_runtime WITH INHERIT TRUE, SET FALSE`,
          ['B2_FUNCTION_EXECUTE_GRANTED', 'RUNTIME_ROLE_MEMBERSHIP']],
          [`GRANT EXECUTE ON FUNCTION ${signature} TO b2_readiness_delegate;
            GRANT b2_readiness_delegate TO b2_readiness_runtime WITH INHERIT FALSE, SET TRUE`,
          ['B2_FUNCTION_EXECUTE_GRANTED', 'RUNTIME_ROLE_MEMBERSHIP']],
          [`CREATE FUNCTION public.${predicate}(unused integer DEFAULT 0) RETURNS boolean LANGUAGE sql STABLE
            SET search_path = pg_catalog, public, pg_temp AS 'SELECT false'`, ['FUNCTION_NOT_IN_MANIFEST']],
          [`ALTER FUNCTION ${signature} RENAME TO b2_renamed_predicate`, ['PROTECTED_FUNCTION_MISSING']],
          [`CREATE FUNCTION public.b2_unrelated_unpinned() RETURNS boolean LANGUAGE sql AS 'SELECT false'`,
          ['FUNCTION_SEARCH_PATH_UNPINNED']],
        ];
        for (const [sql, expected] of cases) {
          await owner.query('SAVEPOINT predicate_probe');
          await owner.query(sql);
          expect(await findings(), sql).toEqual(expect.arrayContaining(expected));
          await owner.query('ROLLBACK TO SAVEPOINT predicate_probe');
        }
        expect((await owner.query(`SELECT p.proconfig
          FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [signature])).rows)
          .toEqual([{ proconfig: ['search_path=pg_catalog, public, pg_temp'] }]);
        expect((await owner.query(`SELECT has_function_privilege('b2_readiness_runtime', $1, 'EXECUTE') AS predicate,
          has_function_privilege('b2_readiness_runtime',
            'public.b2_inspect_fixture_episode(integer,integer,integer,timestamp)', 'EXECUTE') AS inspector`,
        [signature])).rows).toEqual([{ predicate: false, inspector: false }]);
      } finally {
        await owner.query('ROLLBACK');
        await owner.end();
      }
    },
  );

  it('stamps inert eligibility and rejects mutation and a duplicate epoch', async () => {
    const f = await fixture();
    await bind(f);
    await expect(insertEpoch(f)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
    await expect(insertEpoch(f)).rejects.toThrow(/duplicate key/);
    await expect(db.$executeRaw`UPDATE public."PaperAssuranceEligibilityEpoch" SET "publicationEligible" = true
      WHERE "accountId" = ${f.account.id}`).rejects.toThrow(/immutable/);
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query(`CREATE OR REPLACE FUNCTION public.b2_publication_authorized()
        RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp
        AS 'SELECT true'`);
      const historical = await owner.query(`SELECT public.b2_publication_authorized() AS authorized,
        "publicationEligible" FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1`, [f.account.id]);
      expect(historical.rows).toEqual([{ authorized: true, publicationEligible: false }]);
    } finally {
      await owner.query('ROLLBACK');
      await owner.end();
    }
  });

  it('encodes account configuration and epoch components without session-dependent float or timestamp formats', async () => {
    const f = await fixture();
    await bind(f);
    await insertEpoch(f);
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    const projection = () => owner.query(`
      SELECT public.b2_account_configuration("accountId", id) AS configuration,
             public.b2_epoch_projection("accountId", id) AS epoch,
             public.b2_binary64('-0'::double precision) = public.b2_binary64(0::double precision) AS canonical_zero,
             public.b2_utc_microseconds(timestamp '2026-12-04 12:34:56.012345') AS instant
      FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1`, [f.account.id]);
    try {
      const initial = (await projection()).rows[0];
      expect(initial.canonical_zero).toBe(true);
      await owner.query("SET TIME ZONE 'Asia/Kathmandu'");
      await owner.query('SET extra_float_digits = -2');
      expect((await projection()).rows[0]).toEqual(initial);
      await expect(owner.query("SELECT public.b2_binary64('Infinity'::double precision)"))
        .rejects.toMatchObject({ code: '22003' });
      await owner.query('UPDATE public."TradingAccount" SET "displayName" = $1 WHERE id = $2', ['display only', f.account.id]);
      expect((await projection()).rows[0]).toEqual(initial);
      await owner.query('UPDATE public."TradingAccountSubscription" SET "entriesEnabled" = false WHERE id = $1', [f.assignment.id]);
      expect((await projection()).rows[0].configuration).not.toEqual(initial.configuration);
      await owner.query('UPDATE public."TradingAccountSubscription" SET "entriesEnabled" = true WHERE id = $1', [f.assignment.id]);
      expect((await projection()).rows[0]).toEqual(initial);
      await withFixtureWriters(owner, ['terminate'], () => owner.query(`INSERT INTO public."PaperAssuranceEpochEvent"
        ("epochId", "accountId", "expectedPriorVersion", disposition, reason)
        SELECT id, "accountId", 1, 'TERMINATED', 'fixture ended'
        FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1`, [f.account.id]));
      expect((await projection()).rows[0].epoch).not.toEqual(initial.epoch);
    } finally {
      await owner.end();
    }
  });

  it('rejects use of the same provider UUID for a different account and mismatched assignment', async () => {
    const first = await fixture();
    const second = await fixture();
    const providerUuid = randomUUID();
    await bind(first, providerUuid);
    await expect(bind(second, providerUuid)).rejects.toThrow(/duplicate key/);
    await bind(second);
    await expect(insertEpoch(first, second.assignment.id)).rejects.toThrow(/assignment binding mismatch/);
  });

  it('releases the active slot only when the terminal event commits', async () => {
    const f = await fixture();
    await bind(f);
    await insertEpoch(f);
    const [epoch] = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = ${f.account.id}`;
    const owner = new Client({ connectionString: disposable.url });
    const probe = new Client({ connectionString: disposable.url });
    await Promise.all([owner.connect(), probe.connect()]);
    const terminate = (expected: number) => owner.query(
      `INSERT INTO public."PaperAssuranceEpochEvent"
        ("epochId", "accountId", version, "expectedPriorVersion", disposition, reason)
       VALUES ($1, $2, 99, $3, 'TERMINATED', 'fixture ended') RETURNING version`,
      [epoch!.id, f.account.id, expected],
    );
    try {
      await expect(withFixtureWriters(owner, ['terminate'], () => terminate(9))).rejects.toThrow(/version mismatch/);
      await expect(owner.query(`DELETE FROM public."PaperAssuranceActiveEpoch" WHERE "epochId" = $1`, [epoch!.id]))
        .rejects.toThrow(/authoritative epoch transition/);
      await probe.query('BEGIN');
      await probe.query('SELECT "epochId" FROM public."PaperAssuranceActiveEpoch" WHERE "epochId" = $1 FOR KEY SHARE NOWAIT',
        [epoch!.id]);
      await expect(withFixtureWriters(owner, ['terminate'], () => terminate(1))).rejects.toMatchObject(lockRefusal());
      expect((await probe.query('SELECT 1 FROM public."PaperAssuranceEpochEvent" WHERE "epochId" = $1', [epoch!.id]))
        .rowCount).toBe(0);
      expect((await probe.query('SELECT 1 FROM public."PaperAssuranceActiveEpoch" WHERE "epochId" = $1', [epoch!.id]))
        .rowCount).toBe(1);
      await probe.query('ROLLBACK');
      const plan = await beginFixtureWriters(owner, ['terminate']);
      await expect(terminate(1)).resolves.toMatchObject({ rows: [{ version: 2 }] });
      await verifyFixtureRelationSnapshot(owner, plan);
      const pid = (await owner.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect((await probe.query(`
        SELECT a.wait_event_type, pg_blocking_pids(a.pid) AS blockers, l.classid::int, l.objid::int, l.objsubid
        FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
        WHERE a.pid = $1 AND l.locktype = 'advisory' AND l.granted`, [pid])).rows)
        .toEqual([{ wait_event_type: 'Client', blockers: [], classid: 4212, objid: 2, objsubid: 2 }]);
      await probe.query('BEGIN');
      await expect(probe.query(`SELECT id FROM public."PaperAssuranceEligibilityEpoch"
        WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [epoch!.id])).resolves.toMatchObject({ rowCount: 1 });
      await expect(probe.query(`SELECT id FROM public."PaperAssuranceEligibilityEpoch"
        WHERE id = $1 FOR UPDATE NOWAIT`, [epoch!.id])).rejects.toMatchObject(lockRefusal());
      await probe.query('ROLLBACK');
      await expect(probe.query(`SELECT "epochId" FROM public."PaperAssuranceActiveEpoch"
        WHERE "epochId" = $1 FOR KEY SHARE NOWAIT`, [epoch!.id])).rejects.toMatchObject(lockRefusal());
      await expect(insertEpoch(f)).rejects.toMatchObject(lockRefusal(/B2 fixture identity lock unavailable/));
      await owner.query('ROLLBACK');
      await expect(insertEpoch(f)).rejects.toThrow(/duplicate key/);
      await expect(withFixtureWriters(owner, ['terminate'], () => terminate(1))).resolves.toMatchObject({ rows: [{ version: 2 }] });
      await expect(withFixtureWriters(owner, ['terminate'], () => terminate(2))).rejects.toThrow(/inactive/);
      await expect(owner.query(`DELETE FROM public."PaperAssuranceEpochEvent" WHERE "epochId" = $1`, [epoch!.id]))
        .rejects.toThrow(/immutable/);
      await expect(owner.query(`INSERT INTO public."PaperAssuranceActiveEpoch"
        ("epochId", "accountId", "brokerAccountNumber", "brokerAccountUuid")
        SELECT $1, "accountId", "brokerAccountNumber", "brokerAccountUuid"
        FROM public."PaperAssuranceFixtureIdentity" WHERE "accountId" = $2`, [epoch!.id, f.account.id]))
        .rejects.toThrow(/authoritative epoch transition/);
      await expect(insertEpoch(f)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
    } finally {
      await Promise.all([owner.query('ROLLBACK'), probe.query('ROLLBACK')]);
      await Promise.all([owner.end(), probe.end()]);
    }
  });

  it('requires a new epoch after hypothetical fixture authorization changes', async () => {
    const f = await fixture();
    await bind(f);
    await insertEpoch(f);
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      await beginFixtureWriters(owner, ['terminate', 'epoch']);
      await owner.query(`INSERT INTO public."PaperAssuranceEpochEvent"
        ("epochId", "accountId", "expectedPriorVersion", disposition, reason)
        SELECT id, "accountId", 1, 'TERMINATED', 'fixture activation boundary'
        FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1`, [f.account.id]);
      await owner.query(`CREATE OR REPLACE FUNCTION public.b2_publication_authorized()
        RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp
        AS 'SELECT true'`);
      const replacement = await owner.query(`INSERT INTO public."PaperAssuranceEligibilityEpoch"
        (id, "accountId", namespace, environment, endpoint, "credentialId", "credentialFingerprint",
         "configurationRevision", "assumptionVersion", "assumptionDigest", "assignmentId",
         "strategyId", "subscriptionId", "securityId", "providerAssetId")
        SELECT gen_random_uuid(), "accountId", namespace, environment, endpoint, "credentialId", "credentialFingerprint",
         "configurationRevision", "assumptionVersion", "assumptionDigest", "assignmentId",
         "strategyId", "subscriptionId", "securityId", "providerAssetId"
        FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1
        RETURNING "publicationEligible"`, [f.account.id]);
      expect(replacement.rows).toEqual([{ publicationEligible: true }]);
      const historical = await owner.query(`SELECT e."publicationEligible"
        FROM public."PaperAssuranceEligibilityEpoch" e
        JOIN public."PaperAssuranceEpochEvent" event ON event."epochId" = e.id
        WHERE e."accountId" = $1`, [f.account.id]);
      expect(historical.rows).toEqual([{ publicationEligible: false }]);
    } finally {
      await owner.query('ROLLBACK');
      await owner.end();
    }
  });

  it('rejects terminal account history and unattributed nonterminal rows', async () => {
    const used = await fixture();
    const virgin = await fixture();
    await bind(used);
    await bind(virgin);
    const intent = {
      source: 'fixture', symbol: used.key, side: 'buy', orderType: 'limit', timeInForce: 'gtc', rawRequestJson: {},
    };
    await db.orderIntent.create({ data: { ...intent, status: 'filled', tradingAccountId: used.account.id } });
    await expect(insertEpoch(used)).rejects.toThrow(/non-virgin/);
    const orphan = await db.orderIntent.create({ data: { ...intent, symbol: virgin.key, status: 'pending' } });
    await expect(insertEpoch(virgin)).rejects.toThrow(/non-virgin/);
    await db.orderIntent.update({ where: { id: orphan.id }, data: { tradingAccountId: used.account.id } });
    await expect(insertEpoch(virgin)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
  });

  it.each(['open position', 'closed position', 'terminal broker order', 'broker activity', 'active claim', 'released claim'] as const)(
    'rejects an epoch for %s and allows an unrelated account with the same symbol',
    async history => {
      const used = await fixture();
      const unrelated = await fixture();
      await bind(used);
      await bind(unrelated);
      const account = { tradingAccountId: used.account.id };
      const security = { securityId: used.security.id };
      const symbol = unrelated.key;
      if (history === 'open position' || history === 'closed position') {
        const closed = history === 'closed position';
        await db.trackedPosition.create({ data: {
          ...account, ...security, symbol, broker: 'alpaca', side: 'long',
          status: closed ? 'closed' : 'open', closedAt: closed ? new Date() : null,
          qty: closed ? 0 : 1, avgEntryPrice: 20, currentPrice: 20, marketValue: closed ? 0 : 20,
          costBasis: 20, unrealizedPnL: 0, unrealizedPnLPct: 0, rawPositionJson: {},
        } });
      } else if (history === 'terminal broker order') {
        const intent = await db.orderIntent.create({ data: {
          symbol, source: 'fixture', side: 'buy', status: 'filled', orderType: 'limit', timeInForce: 'gtc',
          rawRequestJson: {},
        } });
        await db.brokerOrder.create({ data: {
          ...account, ...security, symbol, orderIntentId: intent.id, broker: 'alpaca',
          brokerOrderId: randomUUID(), clientOrderId: randomUUID(), side: 'buy', status: 'filled', rawBrokerJson: {},
        } });
      } else if (history === 'broker activity') {
        await db.brokerActivity.create({ data: {
          ...account, symbol, broker: 'alpaca', mode: 'paper', activityId: randomUUID(),
          activityType: 'FILL', rawBrokerJson: {},
        } });
      } else {
        const released = history === 'released claim';
        // The claim supplies the account association for its terminal legacy intent.
        const intent = await db.orderIntent.create({ data: {
          symbol, source: 'fixture', side: 'buy', status: 'filled', orderType: 'limit', timeInForce: 'gtc',
          rawRequestJson: {},
        } });
        await db.entryExposureClaim.create({ data: {
          ...account, ...security, orderIntentId: intent.id, ownerKey: randomUUID(),
          status: released ? 'RELEASED' : 'ENTRY_PENDING',
          releasedAt: released ? new Date() : null, releaseReason: released ? 'fixture history' : null,
        } });
      }
      await expect(insertEpoch(used)).rejects.toThrow(/non-virgin/);
      await expect(insertEpoch(unrelated)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
    },
  );

  it('fences epoch creation during an intent transition and follows exact activity attribution', async () => {
    const used = await fixture();
    const unrelated = await fixture();
    await bind(used);
    await bind(unrelated);
    const intent = await db.orderIntent.create({ data: {
      tradingAccountId: used.account.id, source: 'fixture', symbol: unrelated.key, side: 'buy',
      status: 'pending', orderType: 'limit', timeInForce: 'gtc', rawRequestJson: {},
    } });
    const writer = new Client({ connectionString: disposable.url });
    await writer.connect();
    try {
      await writer.query("SET statement_timeout = '5s'");
      await writer.query('BEGIN');
      expect((await writer.query(`UPDATE public."OrderIntent" SET status = 'filled' WHERE id = $1`,
        [intent.id])).rowCount).toBe(1);
      await expect(insertEpoch(unrelated)).rejects.toMatchObject(lockRefusal());
      await writer.query('COMMIT');

      await writer.query('BEGIN');
      await writer.query(`INSERT INTO public."BrokerActivity"
        ("orderIntentId", symbol, broker, mode, "activityId", "activityType", "rawBrokerJson", "updatedAt")
        VALUES ($1, $2, 'alpaca', 'paper', $3, 'FILL', '{}', clock_timestamp())`,
      [intent.id, unrelated.key, randomUUID()]);
      const preview = () => writer.query(`SELECT public.b2_virgin_account($1) AS used,
        public.b2_virgin_account($2) AS unrelated`, [used.account.id, unrelated.account.id]);
      expect((await preview()).rows).toEqual([{ used: false, unrelated: false }]);
      await writer.query(`UPDATE public."BrokerActivity" SET "tradingAccountId" = $1 WHERE "orderIntentId" = $2`,
        [used.account.id, intent.id]);
      expect((await preview()).rows).toEqual([{ used: false, unrelated: true }]);
      await writer.query(`UPDATE public."BrokerActivity" SET "tradingAccountId" = $1 WHERE "orderIntentId" = $2`,
        [unrelated.account.id, intent.id]);
      expect((await preview()).rows).toEqual([{ used: false, unrelated: false }]);
      await writer.query('ROLLBACK');

      await expect(insertEpoch(used)).rejects.toThrow(/non-virgin/);
      await expect(insertEpoch(unrelated)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
    } finally {
      await writer.query('ROLLBACK');
      await writer.end();
    }
  }, 30_000);

  async function withIsolatedC6Database(run: () => Promise<void>) {
    const previousDatabase = disposable;
    const previousClient = db;
    const isolated = await createDisposablePostgresDatabase(process.env.DATABASE_URL!, 'b2_c6');
    try {
      await isolated.migrate();
      await isolated.verify();
      disposable = isolated;
      db = new PrismaClient({ adapter: new PrismaPg({ connectionString: isolated.url }) });
      await fixtureSql('assumption', Prisma.sql`
        INSERT INTO public."PaperAssuranceAssumptionSet" (version, definition) VALUES (1, '{}')`);
      await run();
    } finally {
      const isolatedClient = db === previousClient ? undefined : db;
      db = previousClient;
      disposable = previousDatabase;
      try {
        await isolatedClient?.$disconnect();
      } finally {
        await isolated.drop();
      }
    }
  }

  it.each([
    ['C6-1', 'NULL-account filled intent anchored only by consumption and decision owner'],
    ['C6-2', 'NULL-account filled intent anchored only by opportunity account and assignment'],
    ['C6-3', 'closed NULL-account position anchored only by assignment'],
    ['C6-4', 'NULL-account intent with broker order owner: pending, filled, padded FILLED, failed'],
    ['C6-5', 'NULL-account order with intent owner: new, filled, partially_filled'],
    ['C6-6', 'NULL-account position with intent owner: open, closed without and with timestamp, uppercase CLOSED'],
    ['C6-7', 'filled history on one account with shared Security and provider asset across accounts'],
  ] as const)('%s: %s', (scenario, _description) => withIsolatedC6Database(async () => {
    const used = await fixture();
    const unrelated = await fixture(scenario === 'C6-7' ? used.security : undefined);
    const bystander = await fixture();
    await bind(used);
    await bind(unrelated);
    await bind(bystander);
    const check = async (u: boolean, n: boolean, b: boolean) => {
      const rows = await db.$queryRaw`
        SELECT public.b2_virgin_account(${used.account.id}::integer) AS u,
               public.b2_virgin_account(${unrelated.account.id}::integer) AS n,
               public.b2_virgin_account(${bystander.account.id}::integer) AS b`;
      expect(rows).toEqual([{ u, n, b }]);
    };
    const eligible = () => expect(insertEpoch(unrelated)).resolves
      .toEqual([{ version: 1, publicationEligible: false }]);
    const globallyRefused = async () => {
      await check(false, false, false);
      await expect(insertEpoch(unrelated)).rejects.toThrow(/non-virgin/);
    };
    const owner = { tradingAccountId: used.account.id };
    const assignment = { accountSubscriptionId: used.assignment.id };
    const symbol = used.security.symbol;
    const intentData = { source: 'fixture', side: 'buy', status: 'filled', orderType: 'limit',
      timeInForce: 'gtc', rawRequestJson: {}, clientOrderId: randomUUID(), symbol };
    const orderData = { broker: 'alpaca', brokerOrderId: randomUUID(), clientOrderId: randomUUID(),
      side: 'buy', status: 'filled', rawBrokerJson: {}, symbol, securityId: used.security.id };
    const positionData = { broker: 'alpaca', side: 'long', status: 'open', qty: 1, avgEntryPrice: 20,
      currentPrice: 20, marketValue: 20, costBasis: 20, unrealizedPnL: 0, unrealizedPnLPct: 0,
      rawPositionJson: {}, symbol, securityId: used.security.id };
    await check(true, true, true);

    if (scenario === 'C6-1' || scenario === 'C6-2') {
      // Seed committed legacy evidence in this disposable database. Current writer guards
      // cannot create these anchor-only rows without an already attributed intent.
      const decisionId = await db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        const intent = await tx.orderIntent.create({ data: intentData });
        if (scenario === 'C6-1') {
          const decision = await tx.marketPolicyBrokerDispatchDecision.create({ data: {
            ...owner, ...assignment, orderIntentId: intent.id, decisionKey: randomUUID(),
            decisionVersion: 'MARKET_POLICY_BROKER_TIME_ENFORCEMENT_V1',
            dispatchSequence: 1, clientOrderId: intentData.clientOrderId,
            environment: 'PAPER', rolloutEnabled: true, rolloutVersion: 1, evaluatedAt: new Date(),
            outcome: 'TECHNICAL_FAILURE', technicalDiagnostic: 'disposable C6 attribution fixture',
            reasonCode: 'fixture', dispatchDisposition: 'NOT_SENT_TECHNICAL_FAILURE', evidenceJson: {},
          } });
          await tx.marketPolicyBrokerDispatchConsumption.create({ data: {
            decisionId: decision.id, orderIntentId: intent.id, clientOrderId: intentData.clientOrderId, evidenceJson: {},
          } });
          return decision.id;
        }
        const coverage = await tx.orderIntentMarketPolicyCoverage.create({ data: {
          ...owner, ...assignment, orderIntentId: intent.id, provenance: 'UNENROLLED', compositionCapture: 'LEGACY_UNKNOWN',
        } });
        await tx.orderIntentBrokerPostOpportunity.create({ data: {
          ...owner, ...assignment, orderIntentId: intent.id, intentCoverageId: coverage.id,
          clientOrderId: intentData.clientOrderId, opportunitySequence: 1, idempotencyKey: randomUUID(),
          compositionCapture: 'NONE_VISIBLE', applicability: 'NOT_APPLICABLE_UNENROLLED',
        } });
        return null;
      });
      await check(false, true, true);
      await eligible();
      if (decisionId !== null) {
        await db.$transaction(async tx => {
          await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
          await tx.marketPolicyBrokerDispatchDecision.update({
            where: { id: decisionId }, data: { tradingAccountId: unrelated.account.id },
          });
        });
        await check(true, false, true);
        await expect(insertEpoch(unrelated)).rejects.toThrow(/non-virgin/);
      }
      return;
    }
    if (scenario === 'C6-3') {
      await db.trackedPosition.create({ data: {
        ...positionData, tradingAccountSubscriptionId: used.assignment.id, status: 'closed', closedAt: new Date(),
      } });
    } else if (scenario === 'C6-4') {
      const intent = await db.orderIntent.create({ data: { ...intentData, status: 'pending' } });
      await db.brokerOrder.create({ data: { ...orderData, ...owner, orderIntentId: intent.id } });
      await globallyRefused();
      for (const status of ['filled', ' FILLED ']) {
        await db.orderIntent.update({ where: { id: intent.id }, data: { status } });
        await check(false, true, true);
      }
      await eligible();
      await db.orderIntent.update({ where: { id: intent.id }, data: { status: 'failed' } });
      await globallyRefused();
      await db.orderIntent.update({ where: { id: intent.id }, data: { status: 'filled' } });
      return;
    } else if (scenario === 'C6-5') {
      const intent = await db.orderIntent.create({ data: { ...intentData, ...owner } });
      const order = await db.brokerOrder.create({ data: { ...orderData, orderIntentId: intent.id, status: 'new' } });
      await globallyRefused();
      await db.brokerOrder.update({ where: { id: order.id }, data: { status: 'filled' } });
      await check(false, true, true);
      await eligible();
      await db.brokerOrder.update({ where: { id: order.id }, data: { status: 'partially_filled' } });
      await globallyRefused();
      await db.brokerOrder.update({ where: { id: order.id }, data: { status: 'filled' } });
      return;
    } else if (scenario === 'C6-6') {
      const position = await db.trackedPosition.create({ data: positionData });
      await db.orderIntent.create({ data: { ...intentData, ...owner, trackedPositionId: position.id } });
      await globallyRefused();
      const update = (status: string, closedAt: Date | null) => db.trackedPosition.update({
        where: { id: position.id }, data: { status, closedAt },
      });
      await update('closed', null);
      await globallyRefused();
      const closedAt = new Date();
      await update('closed', closedAt);
      await check(false, true, true);
      await eligible();
      await update('CLOSED', closedAt);
      await globallyRefused();
      await update('closed', closedAt);
      return;
    } else {
      expect(unrelated.subscription.securityId).toBe(used.security.id);
      const providerAssetId = randomUUID();
      await fixtureSql('epoch', epochStatement(used, used.assignment.id, providerAssetId));
      await db.orderIntent.create({ data: {
        ...intentData, ...owner, tradingAccountSubscriptionId: used.assignment.id,
      } });
      await expect(insertEpoch(used)).rejects.toThrow(/non-virgin/);
      await check(false, true, true);
      await expect(fixtureSql('epoch', epochStatement(unrelated, unrelated.assignment.id, providerAssetId)))
        .resolves.toEqual([{ version: 1, publicationEligible: false }]);
      expect(await db.$queryRaw`SELECT "providerAssetId", "securityId"
        FROM public."PaperAssuranceEligibilityEpoch" ORDER BY "accountId"`).toEqual([
        { providerAssetId, securityId: used.security.id }, { providerAssetId, securityId: used.security.id },
      ]);
      return;
    }
    await check(false, true, true);
    await eligible();
  }), 120_000);

  it('preserves exact C6 attribution with post-opportunity and recovery evidence', async () => {
    const used = await fixture();
    const unrelated = await fixture();
    await bind(used);
    await bind(unrelated);
    const scope = { tradingAccountId: used.account.id, accountSubscriptionId: used.assignment.id };
    const clientOrderId = randomUUID();
    const intent = await db.orderIntent.create({ data: {
      tradingAccountId: scope.tradingAccountId, tradingAccountSubscriptionId: scope.accountSubscriptionId,
      source: 'fixture', symbol: unrelated.key, side: 'buy', status: 'filled', orderType: 'limit',
      timeInForce: 'gtc', rawRequestJson: {}, clientOrderId,
    } });
    const coverage = await db.orderIntentMarketPolicyCoverage.create({ data: {
      ...scope, orderIntentId: intent.id, provenance: 'UNENROLLED', compositionCapture: 'LEGACY_UNKNOWN',
    } });
    const data = {
      ...scope, orderIntentId: intent.id, intentCoverageId: coverage.id, clientOrderId,
      opportunitySequence: 1, idempotencyKey: randomUUID(),
      compositionCapture: 'NONE_VISIBLE', applicability: 'NOT_APPLICABLE_UNENROLLED',
    } as const;
    await expect(db.orderIntentBrokerPostOpportunity.create({
      data: { ...data, tradingAccountId: unrelated.account.id, accountSubscriptionId: unrelated.assignment.id },
    })).rejects.toThrow(/Broker opportunity identity is inconsistent/);
    const opportunity = await db.orderIntentBrokerPostOpportunity.create({ data });
    await db.orderIntentBrokerOpportunityEvent.create({ data: {
      orderIntentId: intent.id, opportunityId: opportunity.id, sequence: 1,
      eventType: 'RECOVERY_INCONCLUSIVE', evidenceJson: { source: 'fixture' },
    } });
    expect(await db.orderIntentBrokerPostOpportunity.count({ where: { orderIntentId: intent.id } })).toBe(1);
    await expect(insertEpoch(used)).rejects.toThrow(/non-virgin/);
    await expect(insertEpoch(unrelated)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
  });

  it('fails the barrier immediately while a normal relation writer holds its lock', async () => {
    const f = await fixture();
    await bind(f);
    const writer = new Client({ connectionString: disposable.url });
    await writer.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE public."TradingAccount" SET notes = $1 WHERE id = $2', ['fixture', f.account.id]);
      await expect(insertEpoch(f)).rejects.toMatchObject(lockRefusal());
      await writer.query('COMMIT');
    } finally {
      await writer.end();
    }
    await expect(insertEpoch(f)).resolves.toEqual([{ version: 1, publicationEligible: false }]);
  });

  it('keeps epoch records and fixture functions inaccessible to a restricted login', async () => {
    const name = `b2_fixture_${randomUUID().replaceAll('-', '')}`;
    const password = randomUUID();
    const url = new URL(disposable.url);
    url.username = name;
    url.password = password;
    await disposable.admin.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}'`);
    const runtime = new Client({ connectionString: url.toString() });
    try {
      await runtime.connect();
      await expect(runtime.query('SELECT session_user')).resolves.toMatchObject({ rows: [{ session_user: name }] });
      await expect(runtime.query('SELECT * FROM public."PaperAssuranceEligibilityEpoch"'))
        .rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('SELECT public.b2_virgin_account(1)')).rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('UPDATE public."PaperAssuranceEligibilityEpoch" SET "publicationEligible" = true'))
        .rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('DELETE FROM public."PaperAssuranceActiveEpoch"'))
        .rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('INSERT INTO public."PaperAssuranceEpochEvent" DEFAULT VALUES'))
        .rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('INSERT INTO public."PaperAssuranceScopeEvent" DEFAULT VALUES'))
        .rejects.toMatchObject({ code: '42501' });
      await expect(runtime.query('INSERT INTO public."PaperAssuranceAttempt" DEFAULT VALUES'))
        .rejects.toMatchObject({ code: '42501' });
      for (const sql of [
        'SELECT public.b2_fixture_closure_authorized()',
        'SELECT public.b2_publication_authorized()',
        'ALTER FUNCTION public.b2_fixture_closure_authorized() RESET search_path',
        'ALTER FUNCTION public.b2_publication_authorized() RESET search_path',
        "SELECT public.b2_local_digest(1, 1, 1, timestamp '2026-01-01', gen_random_uuid())",
        "SELECT public.b2_inspect_fixture_episode(1, 1, 1, timestamp '2026-01-01')",
        'INSERT INTO public."PaperAssuranceFixtureClosureEvidence" DEFAULT VALUES',
        'INSERT INTO public."PaperAssuranceFixtureClosureTerminal" DEFAULT VALUES',
        'UPDATE public."PaperAssuranceEpisodeHead" SET "terminalVersion" = NULL',
        'TRUNCATE public."PaperAssuranceEpisodeEvent"',
      ]) {
        await expect(runtime.query(sql)).rejects.toMatchObject({ code: '42501' });
      }
      await expect(runtime.query('SELECT public.b2_account_configuration(1, gen_random_uuid())'))
        .rejects.toMatchObject({ code: '42501' });
    } finally {
      await runtime.end();
      await disposable.admin.query(`DROP ROLE "${name}"`);
    }
  });

  it('re-revokes fixture privileges when least-privilege grants are reapplied', async () => {
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query('CREATE ROLE ai_trader_migrator; CREATE ROLE ai_trader_app');
      await owner.query('GRANT EXECUTE ON FUNCTION public.b2_fixture_closure_authorized() TO PUBLIC, ai_trader_app');
      await owner.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8'));
      await owner.query('SET LOCAL ROLE ai_trader_app');
      const { rows } = await owner.query(`SELECT
        has_function_privilege(current_user, 'public.b2_fixture_closure_authorized()', 'EXECUTE') AS authorize,
        has_function_privilege(current_user, 'public.b2_inspect_fixture_episode(integer,integer,integer,timestamp)', 'EXECUTE') AS inspect,
        has_table_privilege(current_user, 'public."PaperAssuranceEpisodeHead"', 'UPDATE') AS head,
        has_table_privilege(current_user, 'public."PaperAssuranceFixtureClosureEvidence"', 'INSERT') AS evidence,
        has_table_privilege(current_user, 'public."PaperAssuranceFixtureClosureTerminal"', 'INSERT') AS terminal`);
      expect(rows).toEqual([{ authorize: false, inspect: false, head: false, evidence: false, terminal: false }]);
    } finally {
      await owner.query('ROLLBACK');
      await owner.end();
    }
  });

  it('serializes scoped history, derives versions, and rejects clearance and cross-account epoch scope', async () => {
    const f = await fixture();
    const peer = await fixture();
    await bind(f);
    await bind(peer);
    await insertEpoch(f);
    const [epoch] = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = ${f.account.id}`;
    const insert = (accountId: number, expected: number, kind: string, epochId: string | null = null) =>
      fixtureSql(epochId ? 'epochScope' : 'accountScope', Prisma.sql`
        INSERT INTO public."PaperAssuranceScopeEvent"
          ("scopeKey", version, "expectedPriorVersion", "accountId", "epochId", kind, reason)
        VALUES ('caller-scope', 99, ${expected}, ${accountId}, ${epochId}::uuid, ${kind}, 'fixture finding')
        RETURNING "scopeKey", version`);
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      await beginFixtureWriters(owner, ['accountScope']);
      await owner.query(`INSERT INTO public."PaperAssuranceScopeEvent" ("expectedPriorVersion", "accountId", kind, reason)
        VALUES (0, $1, 'HOLD', 'uncommitted fixture hold')`, [f.account.id]);
      await expect(insert(f.account.id, 0, 'INVALIDATED')).rejects.toMatchObject(lockRefusal());
      await owner.query('ROLLBACK');
      await expect(insert(f.account.id, 0, 'HOLD')).resolves.toEqual([{ scopeKey: `account:${f.account.id}`, version: 1 }]);
      await expect(insert(f.account.id, 0, 'INVALIDATED')).rejects.toThrow(/version mismatch/);
      await expect(insert(f.account.id, 1, 'CLEAR')).rejects.toThrow(/check constraint/);
      await expect(insert(f.account.id, 1, 'INVALIDATED')).resolves.toEqual([{ scopeKey: `account:${f.account.id}`, version: 2 }]);
      await expect(insert(peer.account.id, 0, 'HOLD', epoch!.id)).rejects.toThrow(/outside the account/);
      await expect(insert(f.account.id, 0, 'HOLD', epoch!.id)).resolves.toEqual([{ scopeKey: `epoch:${epoch!.id}`, version: 1 }]);
      await expect(owner.query('DELETE FROM public."PaperAssuranceScopeEvent" WHERE "accountId" = $1', [f.account.id]))
        .rejects.toThrow(/immutable/);
    } finally {
      await owner.end();
    }
  });

  it.each([
    ['accountScope', 'HOLD'], ['accountScope', 'INVALIDATED'],
    ['epochScope', 'HOLD'], ['epochScope', 'INVALIDATED'],
    ['episodeScope', 'HOLD'], ['episodeScope', 'INVALIDATED'],
  ] as const)('probes tuple modes and rollback for %s %s', async (writer, kind) => {
    const episode = await closureFixture();
    const probe = new Client({ connectionString: disposable.url });
    await probe.connect();
    const { owner, accountId, position, query } = episode;
    const epochId = (await probe.query(
      'SELECT id FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1', [accountId],
    )).rows[0].id;
    const write = (prior: number) => owner.query(`
      INSERT INTO public."PaperAssuranceScopeEvent"
        ("accountId", "epochId", "positionId", "securityId", "openedAt", kind, reason,
         "expectedPriorVersion", "expectedEpisodeEventVersion")
      VALUES ($1, $2, $3, $4, $5::timestamptz AT TIME ZONE 'UTC', $6, 'lock probe', $7, $7)
      RETURNING version, "episodeEventVersion"`,
    [accountId, writer === 'epochScope' ? epochId : null,
      writer === 'episodeScope' ? position.id : null, writer === 'episodeScope' ? position.securityId : null,
      writer === 'episodeScope' ? query.after : null, kind, prior]);
    const lock = async (select: string, value: number | string, mode: string, compatible: boolean) => {
      await probe.query('BEGIN');
      try {
        const result = probe.query(`${select} FOR ${mode} NOWAIT`, [value]);
        if (compatible) await expect(result).resolves.toMatchObject({ rowCount: 1 });
        else await expect(result).rejects.toMatchObject(lockRefusal());
      } finally {
        await probe.query('ROLLBACK');
      }
    };
    const keyShare = async (select: string, value: number | string) => {
      await lock(select, value, 'NO KEY UPDATE', true);
      await lock(select, value, 'UPDATE', false);
    };
    const versions = (version: number) => [{ version, episodeEventVersion: writer === 'episodeScope' ? version : null }];
    try {
      expect((await withFixtureWriters(owner, [writer], () => write(0))).rows).toEqual(versions(1));
      const plan = await beginFixtureWriters(owner, [writer]);
      expect((await write(1)).rows).toEqual(versions(2));
      await verifyFixtureRelationSnapshot(owner, plan);
      const pid = (await owner.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect((await probe.query(`
        SELECT wait_event_type, pg_blocking_pids(pid) AS blockers,
          (SELECT count(*)::int FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted) AS keys
        FROM pg_stat_activity WHERE pid = $1`, [pid])).rows)
        .toEqual([{ wait_event_type: 'Client', blockers: [], keys: writer === 'episodeScope' ? 2 : 1 }]);
      await keyShare('SELECT id FROM public."TradingAccount" WHERE id = $1', accountId);
      if (writer === 'epochScope') {
        await keyShare('SELECT id FROM public."PaperAssuranceEligibilityEpoch" WHERE id = $1', epochId);
        await keyShare('SELECT "epochId" FROM public."PaperAssuranceActiveEpoch" WHERE "epochId" = $1', epochId);
      }
      if (writer === 'episodeScope') {
        await keyShare('SELECT id FROM public."Security" WHERE id = $1', position.securityId);
        await lock('SELECT id FROM public."TrackedPosition" WHERE id = $1', position.id, 'SHARE', true);
        await lock('SELECT id FROM public."TrackedPosition" WHERE id = $1', position.id, 'NO KEY UPDATE', false);
        await lock('SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1', accountId, 'KEY SHARE', false);
      }
      await owner.query('ROLLBACK');
      expect((await probe.query(`SELECT version, "episodeEventVersion" FROM public."PaperAssuranceScopeEvent"
        WHERE "accountId" = $1 ORDER BY version`, [accountId])).rows).toEqual(versions(1));
      if (writer === 'episodeScope') {
        expect((await probe.query(`SELECT "episodeEventVersion", "attemptVersion" FROM public."PaperAssuranceEpisodeHead"
          WHERE "accountId" = $1`, [accountId])).rows).toEqual([{ episodeEventVersion: 1, attemptVersion: 0 }]);
      }
      expect((await withFixtureWriters(owner, [writer], () => write(1))).rows).toEqual(versions(2));
    } finally {
      await owner.query('ROLLBACK');
      await Promise.all([owner.end(), probe.end()]);
    }
  });

  async function closureFixture(seed?: Awaited<ReturnType<typeof fixture>>) {
    const f = seed ?? await fixture();
    await bind(f);
    await insertEpoch(f);
    const query = { after: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z', pageSize: 1 };
    const position = await db.trackedPosition.create({ data: {
      broker: 'alpaca', symbol: f.key, securityId: f.security.id, side: 'long', tradingAccountId: f.account.id,
      openedAt: new Date(query.after), lastSyncedAt: new Date(query.until), qty: 1, avgEntryPrice: 20,
      currentPrice: 20, marketValue: 20, costBasis: 20, unrealizedPnL: 0, unrealizedPnLPct: 0, rawPositionJson: { qty: '1' },
    } });
    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    const key = [f.account.id, position.id, f.security.id, query.after];
    let planned: Map<string, string[]> | undefined;
    const write = async (writer: FixtureWriter, sql: string, params: unknown[]) => {
      if (!planned) return withFixtureWriters(owner, [writer], () => owner.query(sql, params));
      const result = await owner.query(sql, params);
      await verifyFixtureRelationSnapshot(owner, planned);
      return result;
    };
    return {
      begin: async (writers: FixtureWriter[]) => {
        planned = await beginFixtureWriters(owner, writers);
      },
      owner, query, position, accountId: f.account.id, credentialId: f.credential.id,
      authorize: (authorized: boolean) => owner.query(`CREATE OR REPLACE FUNCTION public.b2_fixture_closure_authorized()
        RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp
        AS 'SELECT ${authorized ? 'true' : 'false'}'`),
      evidence: (id: string) => write('evidence', `INSERT INTO public."PaperAssuranceFixtureClosureEvidence"
        (id, "assertionId", "accountId", "positionId", "securityId", "openedAt", "epochId", "brokerAccountNumber",
         "brokerAccountUuid", namespace, environment, kind, "authorizedAtRecording")
        SELECT $5, $5::uuid::text, e."accountId", $2, e."securityId", $4::timestamptz AT TIME ZONE 'UTC', e.id,
          e."brokerAccountNumber", e."brokerAccountUuid", e.namespace, e.environment, 'caller-kind', true
        FROM public."PaperAssuranceEligibilityEpoch" e WHERE e."accountId" = $1 AND e."securityId" = $3
        RETURNING kind, "authorizedAtRecording"`, [...key, id]),
      close: (id: string, prior = 0) => write('terminal', `INSERT INTO public."PaperAssuranceFixtureClosureTerminal"
        ("evidenceId", "accountId", "positionId", "securityId", "openedAt", broker, "epochId", "brokerAccountNumber",
         "brokerAccountUuid", namespace, environment, kind, "expectedEpisodeEventVersion", "authorizedAtRecording")
        SELECT id, "accountId", "positionId", "securityId", "openedAt", broker, "epochId", "brokerAccountNumber",
          "brokerAccountUuid", namespace, environment, kind, $2, false
        FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1
        RETURNING "episodeEventVersion"`, [id, prior]),
      inspect: async (reader = owner) => (await reader.query(`SELECT public.b2_inspect_fixture_episode($1, $2, $3,
        $4::timestamptz AT TIME ZONE 'UTC') AS result`, key)).rows[0].result,
      hold: (prior: number, scopePrior = 0) => write('episodeScope', `INSERT INTO public."PaperAssuranceScopeEvent"
        ("expectedPriorVersion", "expectedEpisodeEventVersion", "accountId", "positionId", "securityId", "openedAt", kind, reason)
        VALUES ($6, $5, $1, $2, $3, $4::timestamptz AT TIME ZONE 'UTC', 'HOLD', 'fixture hold')
        RETURNING "episodeEventVersion"`, [...key, prior, scopePrior]),
      terminate: () => write('terminate', `INSERT INTO public."PaperAssuranceEpochEvent"
        ("epochId", "accountId", "expectedPriorVersion", disposition, reason)
        SELECT id, "accountId", version, 'TERMINATED', 'fixture termination'
        FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1`, [f.account.id]),
    };
  }

  it('observes the raw pre-trigger wait and rejects it in fixture preflight', async () => {
    const blocker = new Client({ connectionString: disposable.url });
    const fixture = new Client({ connectionString: disposable.url });
    const observer = new Client({ connectionString: disposable.url });
    await Promise.all([blocker.connect(), fixture.connect(), observer.connect()]);
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE public."PaperAssuranceFixtureClosureEvidence" IN ACCESS EXCLUSIVE MODE NOWAIT');
      const pid = (await fixture.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await fixture.query("SET statement_timeout = '5s'");
      const raw = fixture.query('INSERT INTO public."PaperAssuranceFixtureClosureEvidence" DEFAULT VALUES')
        .then(() => 'unexpected success', error => String(error.code));
      for (;;) {
        const sample = await Promise.race([
          raw.then(code => ({ code })),
          observer.query(`SELECT a.wait_event_type, l.mode FROM pg_stat_activity a
            JOIN pg_locks l ON l.pid = a.pid AND NOT l.granted
            WHERE a.pid = $1 AND l.relation = 'public."PaperAssuranceFixtureClosureEvidence"'::regclass`, [pid]),
        ]);
        if ('code' in sample) throw new Error(`Raw writer completed before the lock wait was observed: ${sample.code}`);
        if (!sample.rows.length) continue;
        expect(sample.rows).toEqual([{ wait_event_type: 'Lock', mode: 'RowExclusiveLock' }]);
        break;
      }
      await observer.query('SELECT pg_cancel_backend($1)', [pid]);
      expect(await raw).toBe('57014');

      const write = vi.fn(async () => undefined);
      await expect(withFixtureWriters(fixture, ['evidence'], write)).rejects.toMatchObject(lockRefusal());
      expect(write).not.toHaveBeenCalled();
      const remaining = await observer.query(`SELECT a.xact_start, l.locktype FROM pg_stat_activity a
        LEFT JOIN pg_locks l ON l.pid = a.pid WHERE a.pid = $1`, [pid]);
      expect(remaining.rows).toEqual([{ xact_start: null, locktype: null }]);
    } finally {
      await blocker.query('ROLLBACK');
      await Promise.all([blocker.end(), fixture.end(), observer.end()]);
    }
  });

  it.each([
    ['epoch', 'PaperAssuranceActiveEpoch'],
    ['attempt', 'PaperAssuranceEligibilityEpoch'],
    ['episodeScope', 'PaperAssuranceEpisodeEvent'],
    ['terminal', 'PaperAssuranceEpisodeHead'],
    ['terminal', 'PaperAssuranceFixtureClosureEvidence'],
  ] as const)('aborts %s before DML when %s is locked', async (writer, relation) => {
    const blocker = new Client({ connectionString: disposable.url });
    const fixture = new Client({ connectionString: disposable.url });
    await Promise.all([blocker.connect(), fixture.connect()]);
    try {
      await blocker.query('BEGIN');
      await blocker.query(`LOCK TABLE public."${relation}" IN ACCESS EXCLUSIVE MODE NOWAIT`);
      const write = vi.fn(async () => undefined);
      await expect(withFixtureWriters(fixture, [writer], write)).rejects.toMatchObject(lockRefusal());
      expect(write).not.toHaveBeenCalled();
      expect((await blocker.query('SELECT pg_try_advisory_xact_lock(4212, 2) AS acquired')).rows)
        .toEqual([{ acquired: true }]);
    } finally {
      await blocker.query('ROLLBACK');
      await Promise.all([blocker.end(), fixture.end()]);
    }
  });

  it('rolls back on an FK-target tuple conflict and succeeds in a fresh transaction', async () => {
    const f = await closureFixture();
    const blocker = new Client({ connectionString: disposable.url });
    await blocker.connect();
    const evidenceId = randomUUID();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT id FROM public."PaperAssuranceEligibilityEpoch"
        WHERE "accountId" = $1 FOR UPDATE NOWAIT`, [f.accountId]);
      await expect(f.evidence(evidenceId)).rejects.toMatchObject(lockRefusal(/^could not obtain lock on row in relation /));
      expect((await blocker.query('SELECT 1 FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1',
        [evidenceId])).rowCount).toBe(0);
      await blocker.query('ROLLBACK');
      expect((await f.evidence(evidenceId)).rows).toEqual([
        { kind: 'SYNTHETIC_FIXTURE_V1', authorizedAtRecording: false },
      ]);
    } finally {
      await blocker.query('ROLLBACK');
      await Promise.all([blocker.end(), f.owner.end()]);
    }
  });

  it('preflights invalidation across account, epoch and episode scope', async () => {
    const f = await closureFixture();
    try {
      const { rows: [epoch] } = await f.owner.query(`SELECT id FROM public."PaperAssuranceEligibilityEpoch"
        WHERE "accountId" = $1`, [f.accountId]);
      const scopes = [
        { writer: 'accountScope', epochId: null, positionId: null, securityId: null, openedAt: null, prior: null },
        { writer: 'epochScope', epochId: epoch.id, positionId: null, securityId: null, openedAt: null, prior: null },
        { writer: 'episodeScope', epochId: null, positionId: f.position.id, securityId: f.position.securityId,
          openedAt: f.query.after, prior: 0 },
      ] as const;
      for (const scope of scopes) {
        const result = await fixtureSql(scope.writer, Prisma.sql`INSERT INTO public."PaperAssuranceScopeEvent"
          ("expectedPriorVersion", "expectedEpisodeEventVersion", "accountId", "epochId", "positionId", "securityId",
           "openedAt", kind, reason)
          VALUES (0, ${scope.prior}, ${f.accountId}, ${scope.epochId}::uuid, ${scope.positionId}, ${scope.securityId},
            ${scope.openedAt}::timestamptz AT TIME ZONE 'UTC', 'INVALIDATED', 'fixture invalidation')
          RETURNING version, "episodeEventVersion"`);
        expect(result).toEqual([{ version: 1, episodeEventVersion: scope.prior === null ? null : 1 }]);
      }
      expect(await f.inspect()).toMatchObject({ state: 'UNQUALIFIED', holds: [] });
    } finally {
      await f.owner.end();
    }
  });

  it('rejects index rebuild contention on a read dependency before DML', async () => {
    const blocker = new Client({ connectionString: disposable.url });
    const fixture = new Client({ connectionString: disposable.url });
    await Promise.all([blocker.connect(), fixture.connect()]);
    try {
      await blocker.query('BEGIN');
      await blocker.query('REINDEX INDEX public."PaperAssuranceEligibilityEpoch_pkey"');
      const write = vi.fn(async () => undefined);
      await expect(withFixtureWriters(fixture, ['evidence'], write)).rejects.toMatchObject(lockRefusal());
      expect(write).not.toHaveBeenCalled();
    } finally {
      await blocker.query('ROLLBACK');
      await Promise.all([blocker.end(), fixture.end()]);
    }
  });

  it('serializes duplicate evidence, first-head creation, terminal keys and consumption before DML', async () => {
    const f = await closureFixture();
    const peer = new Client({ connectionString: disposable.url });
    await peer.connect();
    try {
      await f.authorize(true);
      const evidenceId = randomUUID();
      await f.begin(['evidence', 'terminal']);
      await f.evidence(evidenceId);
      await probeTuple(peer, 'SELECT id FROM public."TradingAccount" WHERE id = $1',
        f.accountId, 'KEY SHARE', 'SHARE');
      await probeTuple(peer, 'SELECT id FROM public."TrackedPosition" WHERE id = $1',
        f.position.id, 'NO KEY UPDATE', 'UPDATE');
      await probeTuple(peer, 'SELECT id FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1',
        f.accountId, 'NO KEY UPDATE', 'UPDATE');
      const write = vi.fn(async () => undefined);
      await expect(withFixtureWriters(peer, ['evidence'], write)).rejects.toMatchObject(lockRefusal());
      await f.close(evidenceId);
      for (const writer of ['terminal', 'episodeScope', 'attempt', 'terminate'] as const) {
        await expect(withFixtureWriters(peer, [writer], write)).rejects.toMatchObject(lockRefusal());
      }
      expect(write).not.toHaveBeenCalled();
      await f.owner.query('ROLLBACK');
      expect(await f.inspect()).toMatchObject({ state: 'UNQUALIFIED', closure: null });
      const { rows } = await peer.query(`SELECT "epochId" FROM public."PaperAssuranceActiveEpoch" WHERE "accountId" = $1`,
        [f.accountId]);
      expect(rows).toHaveLength(1);
      expect((await peer.query('SELECT 1 FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1', [evidenceId])).rowCount).toBe(0);
      expect((await peer.query(`
        SELECT (SELECT count(*)::int FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1) AS heads,
               (SELECT count(*)::int FROM public."PaperAssuranceEpisodeEvent" WHERE "accountId" = $1) AS events,
               (SELECT count(*)::int FROM public."PaperAssuranceFixtureClosureTerminal" WHERE "accountId" = $1) AS terminals
      `, [f.accountId])).rows).toEqual([{ heads: 0, events: 0, terminals: 0 }]);
    } finally {
      await f.owner.query('ROLLBACK');
      await f.authorize(false);
      await Promise.all([peer.end(), f.owner.end()]);
    }
  });

  it('refuses episode HOLD behind a pre-existing position tuple lock, then commits version 1', async () => {
    const f = await closureFixture();
    const blocker = new Client({ connectionString: disposable.url });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      expect((await blocker.query('SELECT id FROM public."TrackedPosition" WHERE id = $1 FOR UPDATE NOWAIT',
        [f.position.id])).rowCount).toBe(1);
      await expect(f.hold(0)).rejects.toMatchObject(lockRefusal(
        /^could not obtain lock on row in relation "TrackedPosition"$/,
      ));
      expect((await blocker.query(`
        SELECT (SELECT count(*)::int FROM public."PaperAssuranceScopeEvent" WHERE "accountId" = $1) AS scopes,
               (SELECT count(*)::int FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1) AS heads,
               (SELECT count(*)::int FROM public."PaperAssuranceEpisodeEvent" WHERE "accountId" = $1) AS events
      `, [f.accountId])).rows).toEqual([{ scopes: 0, heads: 0, events: 0 }]);
      await blocker.query('COMMIT');
      expect((await f.hold(0)).rows).toEqual([{ episodeEventVersion: 1 }]);
    } finally {
      await blocker.query('ROLLBACK');
      await Promise.all([blocker.end(), f.owner.end()]);
    }
  });

  it('probes the synthetic terminal FK targets and rolls back shared-head advancement', async () => {
    const f = await closureFixture();
    const peer = new Client({ connectionString: disposable.url });
    await peer.connect();
    try {
      await f.authorize(true);
      const evidenceId = randomUUID();
      await f.begin(['evidence']);
      await f.evidence(evidenceId);
      await probeTuple(peer, 'SELECT id FROM public."TradingAccount" WHERE id = $1',
        f.accountId, 'KEY SHARE', 'SHARE');
      await probeTuple(peer, 'SELECT id FROM public."TrackedPosition" WHERE id = $1',
        f.position.id, 'NO KEY UPDATE', 'UPDATE');
      await probeTuple(peer, 'SELECT id FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1',
        f.accountId, 'NO KEY UPDATE', 'UPDATE');
      await f.owner.query('COMMIT');
      await f.begin(['episodeScope']);
      await f.hold(0);
      await f.owner.query('COMMIT');
      await peer.query('BEGIN');
      await peer.query('SELECT id FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1 FOR UPDATE NOWAIT',
        [evidenceId]);
      await f.begin(['terminal']);
      await expect(f.close(evidenceId, 1)).rejects.toMatchObject(lockRefusal());
      await f.owner.query('ROLLBACK');
      await peer.query('ROLLBACK');
      await f.begin(['terminal']);
      expect((await f.close(evidenceId, 1)).rows).toEqual([{ episodeEventVersion: 2 }]);
      await probeTuple(peer, 'SELECT id FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1',
        evidenceId, 'NO KEY UPDATE', 'UPDATE');
      await probeTuple(peer, 'SELECT "epochId" FROM public."PaperAssuranceActiveEpoch" WHERE "accountId" = $1',
        f.accountId, 'SHARE', 'NO KEY UPDATE');
      await expect(peer.query('SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1 FOR KEY SHARE NOWAIT',
        [f.accountId])).rejects.toMatchObject(lockRefusal());
      await f.owner.query('ROLLBACK');
      expect((await peer.query(`SELECT "episodeEventVersion", "attemptVersion" FROM public."PaperAssuranceEpisodeHead"
        WHERE "accountId" = $1`, [f.accountId])).rows).toEqual([{ episodeEventVersion: 1, attemptVersion: 0 }]);
      expect((await peer.query(`SELECT 1 FROM public."PaperAssuranceFixtureClosureTerminal" WHERE "evidenceId" = $1`,
        [evidenceId])).rowCount).toBe(0);
      expect((await peer.query(`SELECT version, kind FROM public."PaperAssuranceEpisodeEvent"
        WHERE "accountId" = $1 ORDER BY version`, [f.accountId])).rows).toEqual([{ version: 1, kind: 'HOLD' }]);
    } finally {
      await Promise.all([f.owner.query('ROLLBACK'), peer.query('ROLLBACK')]);
      await f.authorize(false);
      await Promise.all([peer.end(), f.owner.end()]);
    }
  });

  it('gates fixture closure at recording, insertion and inspection and preserves holds', async () => {
    const f = await closureFixture();
    try {
      await f.begin(['evidence', 'terminal', 'episodeScope', 'terminate', 'inspect']);
      const unauthorized = randomUUID();
      expect((await f.evidence(unauthorized)).rows).toEqual([{ kind: 'SYNTHETIC_FIXTURE_V1', authorizedAtRecording: false }]);
      await f.authorize(true);
      await f.owner.query('SAVEPOINT denied');
      await expect(f.close(unauthorized)).rejects.toThrow(/requires exact authorized evidence/);
      await f.owner.query('ROLLBACK TO SAVEPOINT denied');
      const authorized = randomUUID();
      expect((await f.evidence(authorized)).rows[0].authorizedAtRecording).toBe(true);
      await f.authorize(false);
      await f.owner.query('SAVEPOINT withdrawn');
      await expect(f.close(authorized)).rejects.toThrow(/closure is unauthorized/);
      await f.owner.query('ROLLBACK TO SAVEPOINT withdrawn');
      expect((await f.owner.query('SELECT count(*)::int AS count FROM public."PaperAssuranceEpisodeHead" WHERE "positionId" = $1',
        [f.position.id])).rows[0].count).toBe(0);
      expect((await f.hold(0)).rows).toEqual([{ episodeEventVersion: 1 }]);
      const held = await f.inspect();
      expect(held.state).toBe('HELD');
      await f.authorize(true);
      await f.owner.query('SAVEPOINT skipped_version');
      await expect(f.close(authorized, 3)).rejects.toThrow(/terminal or version mismatch/);
      await f.owner.query('ROLLBACK TO SAVEPOINT skipped_version');
      await f.owner.query('SAVEPOINT evidence_duplication');
      await expect(f.evidence(authorized)).rejects.toMatchObject({ code: '23505' });
      await f.owner.query('ROLLBACK TO SAVEPOINT evidence_duplication');
      expect((await f.close(authorized, 1)).rows).toEqual([{ episodeEventVersion: 2 }]);
      for (const evidenceId of [authorized, randomUUID()]) {
        if (evidenceId !== authorized) await f.evidence(evidenceId);
        await f.owner.query('SAVEPOINT duplicate_terminal');
        await expect(f.close(evidenceId, 2)).rejects.toThrow(/terminal or version mismatch/);
        await f.owner.query('ROLLBACK TO SAVEPOINT duplicate_terminal');
      }
      expect(await f.inspect()).toMatchObject({ state: 'CLOSED', holds: held.holds,
        closure: { kind: 'SYNTHETIC_FIXTURE_V1', evidenceId: authorized } });
      await f.terminate();
      expect((await f.inspect()).state).toBe('CLOSED');
      await f.authorize(false);
      expect(await f.inspect()).toEqual(held);
      await f.owner.query('SAVEPOINT terminal');
      await expect(f.hold(2, 1)).rejects.toThrow(/terminal or version mismatch/);
      await f.owner.query('ROLLBACK TO SAVEPOINT terminal');
      for (const sql of [
        'UPDATE public."PaperAssuranceEpisodeHead" SET "terminalVersion" = NULL',
        'UPDATE public."PaperAssuranceEpisodeHead" SET "episodeEventVersion" = 99',
        'TRUNCATE public."PaperAssuranceEpisodeEvent" CASCADE',
        'DELETE FROM public."PaperAssuranceFixtureClosureEvidence"',
        'DELETE FROM public."PaperAssuranceFixtureClosureTerminal"',
      ]) {
        await f.owner.query('SAVEPOINT protected_history');
        await expect(f.owner.query(sql)).rejects.toThrow(/trigger-controlled|immutable/);
        await f.owner.query('ROLLBACK TO SAVEPOINT protected_history');
      }
    } finally {
      await f.owner.query('ROLLBACK');
      await f.owner.end();
    }
  });

  it('suppresses owner-forged closure under the production predicate and reports sticky B1 HELD', async () => {
    const f = await closureFixture();
    try {
      const traversal = await acquireBrokerEvidence(db, { async readPage() { return []; } }, {
        accountId: f.accountId, query: f.query, maxPages: 1,
      });
      const episode = { accountId: f.accountId, positionId: f.position.id };
      const inspected = (await inspectQuantityEvidence(db, episode))!;
      await publishQuantityDiagnostic(db, {
        ...episode, attemptId: traversal.attemptId, expectedGeneration: inspected.generation,
        expectedVersion: 0n, expectedSample: inspected.position.sample,
      });
      const locks = await beginFixtureWriters(f.owner, ['evidence']);
      const evidence = randomUUID();
      const seeded = await f.owner.query(`INSERT INTO public."PaperAssuranceFixtureClosureEvidence"
        (id, "assertionId", "accountId", "positionId", "securityId", "openedAt", "epochId",
         "brokerAccountNumber", "brokerAccountUuid", namespace, environment)
        SELECT $1, $1::uuid::text, e."accountId", $2, e."securityId", $3::timestamptz AT TIME ZONE 'UTC', e.id,
          e."brokerAccountNumber", e."brokerAccountUuid", e.namespace, e.environment
        FROM public."PaperAssuranceEligibilityEpoch" e WHERE e."accountId" = $4 RETURNING "authorizedAtRecording"`,
      [evidence, f.position.id, f.query.after, f.accountId]);
      expect(seeded.rows[0].authorizedAtRecording).toBe(false);
      await verifyFixtureRelationSnapshot(f.owner, locks);
      await f.owner.query("SET LOCAL session_replication_role = 'replica'");
      await f.owner.query(`UPDATE public."PositionQuantityObservation" SET state = 'HELD'
        WHERE "positionId" = $1`, [f.position.id]);
      await f.owner.query(`UPDATE public."PaperAssuranceFixtureClosureEvidence" SET "authorizedAtRecording" = true
        WHERE id = $1`, [evidence]);
      await f.owner.query(`INSERT INTO public."PaperAssuranceEpisodeHead"
          ("accountId", "positionId", "securityId", "openedAt", "episodeEventVersion", "terminalVersion")
        SELECT "accountId", "positionId", "securityId", "openedAt", 1, 1
        FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1`, [evidence]);
      await f.owner.query(`INSERT INTO public."PaperAssuranceEpisodeEvent"
          ("accountId", "positionId", "securityId", "openedAt", version, kind)
        SELECT "accountId", "positionId", "securityId", "openedAt", 1, 'CLOSURE'
        FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1`, [evidence]);
      await f.owner.query(`INSERT INTO public."PaperAssuranceFixtureClosureTerminal"
          ("evidenceId", "accountId", "positionId", "securityId", "openedAt", broker, "epochId", "brokerAccountNumber",
           "brokerAccountUuid", namespace, environment, kind, "expectedEpisodeEventVersion",
           "episodeEventVersion", "authorizedAtRecording")
        SELECT id, "accountId", "positionId", "securityId", "openedAt", broker, "epochId", "brokerAccountNumber",
          "brokerAccountUuid", namespace, environment, kind, 0, 1, true
        FROM public."PaperAssuranceFixtureClosureEvidence" WHERE id = $1`, [evidence]);
      await f.owner.query("SET LOCAL session_replication_role = 'origin'");
      expect(await f.inspect()).toMatchObject({
        state: 'HELD', closure: null, holds: [{ source: 'B1', positionId: f.position.id, version: 1 }],
      });
    } finally {
      await f.owner.query('ROLLBACK');
      await f.owner.end();
    }
  });

  it('rejects fixture closure after epoch termination and detects protected trigger drift', async () => {
    const f = await closureFixture();
    try {
      await f.owner.query('BEGIN');
      const catalog = () => readSecurityCatalog(async (sql, params) => (await f.owner.query(sql, params)).rows as never);
      expect(compareWithManifest(await catalog()).triggersChanged).toEqual([]);
      await f.owner.query('ALTER TABLE public."PaperAssuranceEpisodeHead" DISABLE TRIGGER "PaperAssuranceEpisodeHead_write_guard"');
      expect(compareWithManifest(await catalog()).triggersChanged)
        .toContainEqual(expect.objectContaining({
          trigger: 'PaperAssuranceEpisodeHead/PaperAssuranceEpisodeHead_write_guard', fields: ['enabled'],
        }));
      await f.owner.query('ROLLBACK');
      await f.begin(['evidence', 'terminate', 'terminal']);
      await f.authorize(true);
      const evidenceId = randomUUID();
      await f.evidence(evidenceId);
      await f.terminate();
      await f.owner.query('SAVEPOINT inactive');
      await expect(f.close(evidenceId)).rejects.toThrow(/requires an active exact epoch/);
      await f.owner.query('ROLLBACK TO SAVEPOINT inactive');
      expect(await f.inspect()).toMatchObject({ state: 'UNQUALIFIED', closure: null });
    } finally {
      await f.owner.query('ROLLBACK');
      await f.owner.end();
    }
  });

  for (const b1First of [true, false]) {
    it(`commits B1 and fixture closure with ${b1First ? 'B1' : 'closure'} holding locks first`, async () => {
      const f = await closureFixture();
      let releaseB1!: () => void;
      let reportB1!: () => void;
      const resumeB1 = new Promise<void>(resolve => { releaseB1 = resolve; });
      const parkedB1 = new Promise<void>(resolve => { reportB1 = resolve; });
      let publication: Promise<unknown> | undefined;
      try {
        const shared = { tradingAccountId: f.accountId, trackedPositionId: f.position.id };
        const intent = await db.orderIntent.create({ data: {
          ...shared, source: 'fixture', symbol: f.position.symbol, side: 'buy', orderType: 'limit',
          timeInForce: 'gtc', status: 'filled', rawRequestJson: {},
        } });
        const order = await db.brokerOrder.create({ data: {
          ...shared, securityId: f.position.securityId, orderIntentId: intent.id, broker: 'alpaca',
          symbol: f.position.symbol, side: 'buy',
          brokerOrderId: randomUUID(), clientOrderId: randomUUID(), status: 'filled', rawBrokerJson: {},
        } });
        const claim = await db.entryExposureClaim.create({ data: {
          ...shared, securityId: f.position.securityId, orderIntentId: intent.id, ownerKey: randomUUID(), status: 'POSITION_OPEN',
        } });
        const traversal = await acquireBrokerEvidence(db, { async readPage() { return []; } }, {
          accountId: f.accountId, query: f.query, maxPages: 1,
        });
        const episode = { accountId: f.accountId, positionId: f.position.id };
        const inspected = (await inspectQuantityEvidence(db, episode))!;
        const instrumented = db.$extends({
          query: {
            brokerEvidenceAttempt: {
              async findFirstOrThrow({ args, query }) {
                const result = await query(args);
                if (b1First) {
                  // The real publisher has taken its exposure and position locks by this query.
                  reportB1();
                  await resumeB1;
                }
                return result;
              },
            },
          },
        }) as unknown as PrismaClient;
        const publish = () => publishQuantityDiagnostic(instrumented, {
          ...episode, attemptId: traversal.attemptId, expectedGeneration: inspected.generation,
          expectedVersion: 0n, expectedSample: inspected.position.sample,
        });
        await f.authorize(true);
        const evidenceId = randomUUID();
        await f.evidence(evidenceId);
        if (b1First) {
          publication = publish();
          await Promise.race([parkedB1, publication.then(() => { throw new Error('B1 did not park'); })]);
          const parked = await f.owner.query(`SELECT a.wait_event_type FROM pg_stat_activity a
            JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
            WHERE a.datname = current_database() AND a.state = 'idle in transaction'
            AND l.classid::bigint = (hashtextextended($1, 0) >> 32 & 4294967295)
            AND l.objid::bigint = (hashtextextended($1, 0) & 4294967295)`,
          [`entry-exposure:${f.accountId}:${f.position.securityId}`]);
          expect(parked.rows).toEqual([{ wait_event_type: 'Client' }]);
          await f.close(evidenceId);
          releaseB1();
          await publication;
        } else {
          await f.begin(['terminal']);
          await f.close(evidenceId);
          const relationLocks = await f.owner.query(`SELECT c.relname, l.mode FROM pg_locks l
            JOIN pg_class c ON c.oid = l.relation
            WHERE l.pid = pg_backend_pid() AND l.granted
              AND c.relname IN ('TrackedPosition', 'TradingAccount', 'PaperAssuranceActiveEpoch',
                                'PaperAssuranceEpisodeHead', 'PaperAssuranceEpisodeEvent')`);
          expect(relationLocks.rows).toEqual(expect.arrayContaining([
            { relname: 'TrackedPosition', mode: 'ShareRowExclusiveLock' },
            { relname: 'TradingAccount', mode: 'ShareRowExclusiveLock' },
            { relname: 'PaperAssuranceActiveEpoch', mode: 'RowShareLock' },
            { relname: 'PaperAssuranceEpisodeHead', mode: 'RowExclusiveLock' },
            { relname: 'PaperAssuranceEpisodeEvent', mode: 'RowExclusiveLock' },
          ]));
          const forbiddenKeys = await f.owner.query(`SELECT 1 FROM pg_locks l
            CROSS JOIN unnest($1::text[]) keys(key)
            WHERE l.pid = pg_backend_pid() AND l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
              AND l.classid::bigint = (hashtextextended(key, 0) >> 32 & 4294967295)
              AND l.objid::bigint = (hashtextextended(key, 0) & 4294967295)`,
          [[`entry-exposure:${f.accountId}:${f.position.securityId}`, `b1-evidence:${f.accountId}`]]);
          expect(forbiddenKeys.rows).toEqual([]);
          const probe = new Client({ connectionString: disposable.url });
          await probe.connect();
          try {
            await probe.query('SELECT id FROM public."TradingAccount" WHERE id = $1 FOR KEY SHARE NOWAIT', [f.accountId]);
            await expect(probe.query('SELECT id FROM public."TradingAccount" WHERE id = $1 FOR SHARE NOWAIT', [f.accountId]))
              .rejects.toMatchObject(lockRefusal());
            await probe.query('SELECT id FROM public."TrackedPosition" WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [f.position.id]);
            await expect(probe.query('SELECT id FROM public."TrackedPosition" WHERE id = $1 FOR UPDATE NOWAIT', [f.position.id]))
              .rejects.toMatchObject(lockRefusal());
            for (const [table, id] of [
              ['OrderIntent', intent.id], ['EntryExposureClaim', claim.id], ['BrokerOrder', order.id],
            ] as const) {
              await expect(probe.query(`SELECT id FROM public."${table}" WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [id]))
                .resolves.toMatchObject({ rowCount: 1 });
            }
          } finally {
            await probe.end();
          }
          publication = publish();
          let completed = false;
          void publication.then(() => { completed = true; }, () => { completed = true; });
          while (!completed) {
            const waits = await f.owner.query(`SELECT query FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
            expect(waits.rows).toEqual([]);
          }
          await publication;
          await f.owner.query('COMMIT');
        }
        expect((await f.inspect()).state).toBe('CLOSED');
        expect(await db.positionQuantityObservation.count({ where: { positionId: f.position.id } })).toBe(1);
      } finally {
        releaseB1();
        await f.owner.query('ROLLBACK');
        await publication?.catch(() => undefined);
        await f.authorize(false);
        await f.owner.end();
      }
    }, 15_000);
  }

  it('measures local projection cost and refuses contradictory account graphs', async () => {
    const f = await closureFixture();
    try {
      const peer = await fixture();
      await bind(peer);
      const sql = `SELECT public.b2_local_digest(e."accountId", $1, e."securityId",
        $2::timestamptz AT TIME ZONE 'UTC', e.id) AS digest
        FROM public."PaperAssuranceEligibilityEpoch" e WHERE e."accountId" = $3`;
      const args = [f.position.id, f.query.after, f.accountId];
      const version = (await f.owner.query('SHOW server_version')).rows[0].server_version;
      const settings = (await f.owner.query("SELECT current_setting('jit') AS jit, current_setting('statement_timeout') AS statement_timeout")).rows[0];
      const measure = async (scenario: string, attachedIntents: number, expectDigest: boolean) => {
        const samples: number[] = [];
        for (let i = 0; i < 6; i++) {
          const plan = await f.owner.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, args);
          samples.push(plan.rows[0]['QUERY PLAN'][0]['Execution Time']);
        }
        const result = (await f.owner.query(sql, args)).rows[0].digest;
        expect(result === null).toBe(!expectDigest);
        process.stdout.write(JSON.stringify({ version, settings, scenario, attachedIntents, executionMs: samples }) + '\n');
      };
      const seed = (count: number, ownerId: number) => db.orderIntent.createMany({
        data: Array.from({ length: count }, () => ({
          source: 'b2-graph-audit', symbol: f.position.symbol, side: 'buy', orderType: 'limit',
          timeInForce: 'gtc', status: 'filled', tradingAccountId: ownerId,
          trackedPositionId: f.position.id, rawRequestJson: {},
        })),
      });
      await measure('baseline', 0, true);
      await seed(100, f.accountId);
      await measure('single-account', 100, true);
      await seed(900, f.accountId);
      await measure('single-account', 1000, true);
      await seed(250, peer.account.id);
      await measure('contradictory-two-account', 1250, false);
      const virgin = await f.owner.query(`SELECT public.b2_virgin_account($1) AS first, public.b2_virgin_account($2) AS second`,
        [f.accountId, peer.account.id]);
      expect(virgin.rows).toEqual([{ first: false, second: false }]);
    } finally {
      await db.orderIntent.deleteMany({ where: { source: 'b2-graph-audit', trackedPositionId: f.position.id } });
      await f.owner.end();
    }
  }, 120_000);

  it('projects the real PostgreSQL credential replacement and verification services under L5', async () => {
    const { upsertTradingAccountApiKeyCredential } = await import('../../services/trading-account-credential.service.js');
    const { verifyTradingAccountCredential } = await import('../../services/trading-account-credential-verification.service.js');
    const f = await fixture();
    const { id: accountId } = f.account;
    const t = new Date('2026-04-09T16:00:00.123Z');
    const fakeBroker = (accountNumber: string) => ({
      accountNumber, status: 'ACTIVE', cash: 100, buyingPower: 100, equity: 100, portfolioValue: 100,
      tradingBlocked: false, currency: 'USD',
    });
    const replace = (secret: string) => upsertTradingAccountApiKeyCredential(accountId, {
      authType: 'API_KEY', apiKey: 'disposable-test-key', apiSecret: secret,
    });
    const verify = async (identity = f.key) => {
      credentialsFixture.brokerAccount.mockResolvedValue(fakeBroker(identity));
      expect(await verifyTradingAccountCredential(accountId)).toMatchObject({ ok: true });
    };
    const persisted = () => db.tradingAccountCredential.findUniqueOrThrow({ where: { tradingAccountId: accountId } });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t);
    let episode: Awaited<ReturnType<typeof closureFixture>> | undefined;
    try {
      await replace('fixture-secret-A');
      await verify();
      const credential = await persisted();
      episode = await closureFixture({ ...f, credential });
      const { position } = episode;
      const digest = async () => (await db.$queryRaw<Array<{ digest: Uint8Array }>>`
        SELECT public.b2_local_digest(e."accountId", ${position.id}::integer, e."securityId",
          ${position.openedAt}::timestamptz AT TIME ZONE 'UTC', e.id) AS digest
        FROM public."PaperAssuranceEligibilityEpoch" e WHERE e."accountId" = ${accountId}`)[0]!.digest;

      const original = await digest();
      expect(original).toHaveLength(32);
      await verify();
      expect((await persisted()).verifiedAt).toEqual(t);
      expect(await digest()).toEqual(original);
      vi.setSystemTime(t.getTime() + 1);
      await verify();
      expect((await persisted()).verifiedAt).toEqual(new Date(t.getTime() + 1));
      expect(await digest()).not.toEqual(original);

      vi.setSystemTime(t);
      await verify();
      expect(await digest()).toEqual(original);
      await verify('TemporaryFixtureIdentity');
      expect(await digest()).not.toEqual(original);
      const generationCount = () => db.brokerEvidenceGeneration.count({ where: { accountId } });
      const rawBefore = await generationCount();
      await acquireBrokerEvidence(db, { async readPage() {
        return [{ id: randomUUID(), activity_type: 'FILL', order_id: 'identity-change-probe', side: 'buy',
          symbol: position.symbol, qty: '1', transaction_time: '2026-01-01T12:00:00Z' }];
      } }, { accountId, query: { ...episode.query, orderId: 'identity-change-probe' }, maxPages: 1 });
      await verify();
      expect(await digest()).toEqual(original);
      expect(await generationCount()).toBeGreaterThan(rawBefore);

      for (const secret of ['fixture-secret-B', 'fixture-secret-B', 'fixture-secret-A']) {
        const before = await persisted();
        const replacement = await replace(secret);
        expect(replacement).toMatchObject({ id: credential.id, keyFingerprint: credential.keyFingerprint,
          status: 'NEEDS_VERIFICATION', verifiedAt: null });
        expect(replacement?.apiSecretCiphertext === before.apiSecretCiphertext).toBe(false);
        await verify(secret === 'fixture-secret-A' ? f.key : 'TemporaryFixtureIdentity');
        expect(await digest()).not.toEqual(original);
      }

      let arrived!: () => void;
      let release!: () => void;
      const paused = new Promise<void>(resolve => { arrived = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      credentialsFixture.brokerAccount.mockImplementationOnce(async () => {
        arrived();
        await resume;
        return fakeBroker(f.key);
      });
      const pending = verifyTradingAccountCredential(accountId)
        .then(() => ({ changed: false }), (error: unknown) => ({ changed: String(error).includes('Credential changed') }));
      await paused;
      try {
        vi.setSystemTime(t.getTime() + 10);
        await replace('fixture-racing-secret');
        expect((await persisted()).status).toBe('NEEDS_VERIFICATION');
      } finally {
        release();
      }
      expect(await pending).toEqual({ changed: true });
      expect((await persisted()).status).toBe('NEEDS_VERIFICATION');
      await verify();

      let secondArrived!: () => void;
      let releaseSecond!: () => void;
      const secondPaused = new Promise<void>(resolve => { secondArrived = resolve; });
      const secondResume = new Promise<void>(resolve => { releaseSecond = resolve; });
      credentialsFixture.brokerAccount.mockImplementationOnce(async () => {
        secondArrived();
        await secondResume;
        return fakeBroker('StaleFixtureIdentity');
      });
      const overlapping = verifyTradingAccountCredential(accountId)
        .then(() => ({ changed: false }), (error: unknown) => ({ changed: String(error).includes('Credential changed') }));
      await secondPaused;
      try {
        vi.setSystemTime(t.getTime() + 11);
        await verify();
      } finally {
        releaseSecond();
      }
      expect(await overlapping).toEqual({ changed: true });
      expect((await db.tradingAccount.findUniqueOrThrow({ where: { id: accountId } })).brokerAccountId).toBe(f.key);
    } finally {
      vi.useRealTimers();
      credentialsFixture.brokerAccount.mockReset();
      await db.tradingAccount.update({ where: { id: accountId }, data: { brokerAccountId: episode ? f.key : null } });
      await episode?.owner.end();
    }
  }, 120_000);

  it.each([
    'FAILED', 'REJECTED', 'closure', 'local', 'generation', 'invalidation', 'inert', 'expiry',
    'replacement-conflict', 'replacement-valid', 'replacement-inbound-conflict', 'replacement-multi-hop',
    'replacement-duplicate', 'replacement-missing', 'replacement-cycle', 'replacement-broker',
    'commit-after-expiry', 'late-commit-before-termination', 'late-commit-before-invalidation',
    'termination-before-proof', 'invalidation-before-proof', 'expires-during-L', 'expires-behind-contender',
    'order-writer-versus-proof', 'position-writer-versus-proof', 'lifecycle-status-quantity',
  ] as const)(
    'qualifies exact v4 fixture evidence and rechecks %s', async variant => {
      const authorization = new Client({ connectionString: disposable.url });
      await authorization.connect();
      const authorize = (enabled: boolean) => authorization.query(`CREATE OR REPLACE FUNCTION public.b2_publication_authorized()
        RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp
        AS 'SELECT ${enabled ? 'true' : 'false'}'`);
      let f: Awaited<ReturnType<typeof closureFixture>> | undefined;
      try {
        if (variant === 'expiry' || variant === 'commit-after-expiry' || variant.startsWith('late-commit-') ||
            variant === 'expires-during-L' || variant === 'expires-behind-contender') {
          await fixtureSql('policy', Prisma.sql`INSERT INTO public."PaperAssurancePolicyVersion"
            (version, "assumptionVersion", "assumptionDigest", "maxObservationAgeMs", "maxProofLifetimeMs", definition)
            SELECT next_policy.version, assumption.version, assumption.digest,
              ${variant === 'expires-behind-contender' ? 5000 : 600000}, 5000, '{}'
            FROM public."PaperAssuranceAssumptionSet" assumption
            CROSS JOIN (SELECT max(version) + 1 AS version FROM public."PaperAssurancePolicyVersion") next_policy`);
        }
        if (variant !== 'inert') await authorize(true);
        const episode = await closureFixture();
        f = episode;
        const { position, accountId } = episode;
        const clientOrderId = randomUUID();
        const intent = await db.orderIntent.create({ data: {
          source: 'fixture', symbol: position.symbol, side: 'buy', orderType: 'limit', timeInForce: 'gtc',
          status: 'filled', clientOrderId, tradingAccountId: accountId, trackedPositionId: position.id, rawRequestJson: {},
        } });
        const order = await db.brokerOrder.create({ data: {
          broker: 'alpaca', symbol: position.symbol, side: 'buy', status: 'filled', securityId: position.securityId,
          tradingAccountId: accountId, orderIntentId: intent.id, trackedPositionId: position.id,
          brokerOrderId: randomUUID(), clientOrderId, rawBrokerJson: { filled_qty: '1' },
        } });
        const claim = await db.entryExposureClaim.create({ data: {
          tradingAccountId: accountId, securityId: position.securityId, trackedPositionId: position.id,
          orderIntentId: intent.id, ownerKey: randomUUID(), status: 'POSITION_OPEN',
        } });
        const fill = { id: randomUUID(), activity_type: 'FILL', order_id: order.brokerOrderId,
          side: 'buy', symbol: position.symbol, qty: '1', cum_qty: '1', transaction_time: '2026-01-01T12:00:00Z' };
        const scan = (predecessorId?: string) => {
          let page = 0;
          return acquireBrokerEvidence(db, { async readPage() { return page++ === 0 ? [fill] : []; } },
            { accountId, query: episode.query, maxPages: 2, ...(predecessorId ? { predecessorId } : {}) });
        };
        const predecessor = await scan();
        const terminal = await scan(predecessor.attemptId);
        const input = { accountId, positionId: position.id };
        const inspected = (await inspectQuantityEvidence(db, input))!;
        const observation = await publishQuantityDiagnostic(db, {
          ...input, attemptId: terminal.attemptId, expectedGeneration: inspected.generation,
          expectedVersion: 0n, expectedSample: inspected.position.sample,
        });
        const statement = (outcome: string, expected: number) => Prisma.sql`
            INSERT INTO public."PaperAssuranceAttempt"
              ("accountId", "positionId", "securityId", "openedAt", "expectedPriorVersion", "expectedEpisodeEventVersion",
               "epochId", "epochVersion", "orderIntentId", "brokerOrderId", "exposureClaimId", "policyVersion", "policyDigest",
               "assumptionVersion", "assumptionDigest", "b1AttemptId", "b1ObservationVersion", "b1ContractVersion",
               "rawGeneration", outcome, "historicallyAdmissible", "localDigest")
            SELECT e."accountId", ${position.id}, ${position.securityId}, ${episode.query.after}::timestamptz AT TIME ZONE 'UTC',
              ${expected}, ${expected}, e.id, e.version, ${intent.id}, ${order.id}, ${claim.id}, p.version, p.digest,
              e."assumptionVersion", e."assumptionDigest", ${observation.attemptId}::uuid, ${observation.version},
              ${observation.contractVersion}, ${observation.generation}, ${outcome}, true, decode('ff','hex')
            FROM public."PaperAssuranceEligibilityEpoch" e
            JOIN public."PaperAssurancePolicyVersion" p ON p.version = (SELECT max(version) FROM public."PaperAssurancePolicyVersion")
            WHERE e."accountId" = ${accountId}
            RETURNING version, "historicallyAdmissible", "localDigest", "expiresAt"`;
        const attempt = (outcome: string, expected: number) =>
          fixtureSql(outcome === 'QUALIFIED' ? 'qualifiedAttempt' : 'attempt', statement(outcome, expected));
        if (variant === 'order-writer-versus-proof' || variant === 'position-writer-versus-proof') {
          const isOrder = variant === 'order-writer-versus-proof';
          const relation = isOrder ? 'OrderIntent' : 'TrackedPosition';
          // Exercise normal DML and its triggers while keeping the proof inputs stable.
          const mutate = () => authorization.query(
            `UPDATE public."${relation}" SET "updatedAt" = clock_timestamp() WHERE id = $1`,
            [isOrder ? intent.id : position.id],
          );
          const transition = () => isOrder
            ? authorization.query('UPDATE public."OrderIntent" SET status = $1 WHERE id = $2', ['canceled', intent.id])
            : authorization.query('UPDATE public."TrackedPosition" SET qty = $1 WHERE id = $2', [0.5, position.id]);
          const history = async () => (await authorization.query(`
            SELECT (SELECT count(*)::int FROM public."PaperAssuranceAttempt" WHERE "accountId" = $1) AS attempts,
                   (SELECT count(*)::int FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1) AS heads,
                   (SELECT count(*)::int FROM public."PaperAssuranceEpisodeEvent" WHERE "accountId" = $1) AS events
          `, [accountId])).rows;
          await authorization.query('BEGIN');
          expect(await transition()).toMatchObject({ rowCount: 1 });
          await expect(attempt('QUALIFIED', 0)).rejects.toMatchObject(lockRefusal());
          await authorization.query('ROLLBACK');
          expect(await history()).toEqual([{ attempts: 0, heads: 0, events: 0 }]);

          const plan = await beginFixtureWriters(episode.owner, ['qualifiedAttempt']);
          const write = statement('QUALIFIED', 0);
          expect((await episode.owner.query(write.text, [...write.values])).rows[0])
            .toMatchObject({ version: 1, historicallyAdmissible: true });
          await verifyFixtureRelationSnapshot(episode.owner, plan);
          await authorization.query('BEGIN');
          await expect(authorization.query(`LOCK TABLE public."${relation}" IN ROW EXCLUSIVE MODE NOWAIT`))
            .rejects.toMatchObject(lockRefusal());
          await authorization.query('ROLLBACK');
          await episode.owner.query('ROLLBACK');
          expect(await history()).toEqual([{ attempts: 0, heads: 0, events: 0 }]);
          expect(await mutate()).toMatchObject({ rowCount: 1 });
          expect((await attempt('QUALIFIED', 0))[0]).toMatchObject({ version: 1, historicallyAdmissible: true });
          return;
        }
        if (variant === 'expires-during-L') {
          await beginFixtureWriters(episode.owner, ['qualifiedAttempt']);
          try {
            // Disposable-only timing instrumentation. The stored deadline
            // always precedes the injected pause inside digest evaluation.
            await episode.owner.query(`ALTER FUNCTION public.b2_local_digest(integer,integer,integer,timestamp,uuid)
              RENAME TO b2_local_digest_time_probe_original`);
            await episode.owner.query(`CREATE FUNCTION public.b2_local_digest(integer,integer,integer,timestamp,uuid)
              RETURNS bytea LANGUAGE plpgsql STABLE SECURITY INVOKER
              SET search_path = pg_catalog, public, pg_temp AS $fixture$
              DECLARE resume_at timestamptz := clock_timestamp() + interval '5100 milliseconds';
              BEGIN
                PERFORM pg_sleep_until(resume_at);
                RETURN public.b2_local_digest_time_probe_original($1,$2,$3,$4,$5);
              END;
              $fixture$`);
            const write = statement('QUALIFIED', 0);
            await expect(episode.owner.query(write.text, [...write.values])).rejects.toThrow(/proof fence refused: EXPIRED/);
          } finally {
            await episode.owner.query('ROLLBACK');
          }
          expect((await authorization.query('SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1',
            [accountId])).rowCount).toBe(0);
          return;
        }
        if (variant === 'expires-behind-contender') {
          await episode.owner.query('BEGIN');
          try {
            await episode.owner.query('SELECT id FROM public."TradingAccount" WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [accountId]);
            await expect(attempt('QUALIFIED', 0)).rejects.toMatchObject(lockRefusal());
            for (;;) {
              const { rows: [clock] } = await episode.owner.query(`SELECT clock_timestamp() >=
                ("observedAt" AT TIME ZONE 'UTC') + interval '5 seconds' AS expired
                FROM public."PositionQuantityObservation" WHERE "positionId" = $1`, [position.id]);
              if (clock.expired) break;
            }
          } finally {
            await episode.owner.query('ROLLBACK');
          }
          await expect(attempt('QUALIFIED', 0)).rejects.toThrow(/proof fence refused: EXPIRED/);
          expect((await authorization.query('SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1',
            [accountId])).rowCount).toBe(0);
          return;
        }
        if (variant === 'FAILED') {
          // FAILED and REJECTED use the same tuple-lock branch. REJECTED also has parked and rollback coverage.
          const policyVersion = (await authorization.query(
            'SELECT max(version) AS version FROM public."PaperAssurancePolicyVersion"',
          )).rows[0].version;
          const history = async () => (await authorization.query(`
            SELECT (SELECT count(*)::int FROM public."PaperAssuranceAttempt" WHERE "accountId" = $1) AS attempts,
                   (SELECT count(*)::int FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1) AS heads,
                   (SELECT count(*)::int FROM public."PaperAssuranceEpisodeEvent" WHERE "accountId" = $1) AS events
          `, [accountId])).rows;
          for (const outcome of ['QUALIFIED', 'FAILED'] as const) {
            for (const [table, key, id] of [
              ['TradingAccount', 'id', accountId], ['Security', 'id', position.securityId],
              ['TrackedPosition', 'id', position.id], ['OrderIntent', 'id', intent.id],
              ['EntryExposureClaim', 'id', claim.id], ['BrokerOrder', 'id', order.id],
              ['PaperAssuranceEligibilityEpoch', '"accountId"', accountId],
              ['PaperAssuranceActiveEpoch', '"accountId"', accountId],
              ['PaperAssurancePolicyVersion', 'version', policyVersion],
            ] as const) {
              await episode.owner.query('BEGIN');
              try {
                expect((await episode.owner.query(
                  `SELECT 1 FROM public."${table}" WHERE ${key} = $1 FOR UPDATE NOWAIT`, [id],
                )).rowCount).toBe(1);
                await expect(attempt(outcome, 0)).rejects.toMatchObject(lockRefusal(new RegExp(
                  `^could not obtain lock on row in relation "${table}"$`,
                )));
                expect(await history()).toEqual([{ attempts: 0, heads: 0, events: 0 }]);
                await episode.owner.query('COMMIT');
              } finally {
                await episode.owner.query('ROLLBACK');
              }
              const plan = await beginFixtureWriters(episode.owner, [outcome === 'QUALIFIED' ? 'qualifiedAttempt' : 'attempt']);
              try {
                const retry = statement(outcome, 0);
                expect((await episode.owner.query(retry.text, [...retry.values])).rows[0])
                  .toMatchObject({ version: 1, historicallyAdmissible: outcome === 'QUALIFIED' });
                await verifyFixtureRelationSnapshot(episode.owner, plan);
              } finally {
                // Reuse the clean fixture for the next independent blocker.
                await episode.owner.query('ROLLBACK');
              }
            }
          }
          const exposureKey = `entry-exposure:${accountId}:${position.securityId}`;
          const b1Key = `b1-evidence:${accountId}`;
          for (const [keys, reason] of [
            [[exposureKey, b1Key], /fixture exposure lock unavailable/],
            [[b1Key], /fixture B1 generation lock unavailable/],
          ] as const) {
            await episode.owner.query('BEGIN');
            try {
              for (const key of keys) await episode.owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
              await expect(attempt('QUALIFIED', 0)).rejects.toMatchObject(lockRefusal(reason));
            } finally {
              await episode.owner.query('ROLLBACK');
            }
          }
          const head = await episode.owner.query('SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1', [accountId]);
          expect(head.rowCount).toBe(0);
        }
        await expect(attempt('QUALIFIED', 1)).rejects.toThrow(/terminal or version mismatch/);
        const publishParked = async () => {
          const planned = await beginFixtureWriters(episode.owner, ['qualifiedAttempt']);
          const write = statement('QUALIFIED', 0);
          const result = await episode.owner.query(write.text, [...write.values]);
          await verifyFixtureRelationSnapshot(episode.owner, planned);
          const { rows: [backend] } = await episode.owner.query('SELECT pg_backend_pid() AS pid');
          const parked = await authorization.query(`SELECT a.wait_event_type, pg_blocking_pids(a.pid) AS blockers,
              (SELECT count(*)::integer FROM pg_locks WHERE pid = a.pid AND locktype = 'advisory' AND granted) AS keys
            FROM pg_stat_activity a WHERE a.pid = $1 AND a.state = 'idle in transaction'`, [backend.pid]);
          expect(parked.rows).toEqual([{ wait_event_type: 'Client', blockers: [], keys: 6 }]);
          await expectAttemptAdvisorySet(authorization, backend.pid, accountId, position.securityId, true);
          await probeTuple(authorization, 'SELECT id FROM public."TradingAccount" WHERE id = $1',
            accountId, 'KEY SHARE', 'SHARE');
          await probeTuple(authorization, 'SELECT id FROM public."Security" WHERE id = $1',
            position.securityId, 'NO KEY UPDATE', 'UPDATE');
          for (const [table, id] of [
            ['TrackedPosition', position.id], ['OrderIntent', intent.id],
            ['EntryExposureClaim', claim.id], ['BrokerOrder', order.id],
          ] as const) {
            await probeTuple(authorization, `SELECT id FROM public."${table}" WHERE id = $1`,
              id, 'SHARE', 'NO KEY UPDATE');
          }
          for (const table of ['PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch'] as const) {
            await probeTuple(authorization, `SELECT 1 FROM public."${table}" WHERE "accountId" = $1`,
              accountId, 'NO KEY UPDATE', 'UPDATE');
          }
          const policyVersion = (await authorization.query(
            'SELECT max(version) AS version FROM public."PaperAssurancePolicyVersion"',
          )).rows[0].version;
          await probeTuple(authorization, 'SELECT version FROM public."PaperAssurancePolicyVersion" WHERE version = $1',
            policyVersion, 'NO KEY UPDATE', 'UPDATE');
          await episode.owner.query('COMMIT');
          return result.rows;
        };
        const termination = variant.includes('termination');
        const contend = termination || variant.includes('invalidation');
        const contenderWriter = termination ? 'terminate' : 'accountScope';
        const contenderSql = termination ? Prisma.sql`
          INSERT INTO public."PaperAssuranceEpochEvent"
            ("epochId", "accountId", "expectedPriorVersion", disposition, reason)
          SELECT id, "accountId", version, 'TERMINATED', 'fixture termination'
          FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = ${accountId}`
          : Prisma.sql`INSERT INTO public."PaperAssuranceScopeEvent"
            ("expectedPriorVersion", "accountId", kind, reason)
          VALUES (0, ${accountId}, 'INVALIDATED', 'fixture invalidation')`;
        const runContender = () => fixtureSql(contenderWriter, contenderSql);
        if (variant === 'termination-before-proof' || variant === 'invalidation-before-proof') {
          await beginFixtureWriters(episode.owner, [contenderWriter]);
          await episode.owner.query(contenderSql.text, [...contenderSql.values]);
          await expect(attempt('QUALIFIED', 0)).rejects.toMatchObject(lockRefusal());
          await episode.owner.query('COMMIT');
          await expect(attempt('QUALIFIED', 0)).rejects.toThrow(termination ? /epoch binding mismatch/ : /SCOPE_BLOCKED/);
          expect((await authorization.query('SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1',
            [accountId])).rowCount).toBe(0);
          expect(await episode.inspect()).toMatchObject({ state: 'UNQUALIFIED' });
          return;
        }
        if (variant === 'commit-after-expiry' || variant.startsWith('late-commit-')) {
          // Start with a visible head so a separate session can probe its tuple lock.
          await attempt('FAILED', 0);
          await authorization.query('BEGIN ISOLATION LEVEL READ COMMITTED');
          const planned = await beginFixtureWriters(episode.owner, ['qualifiedAttempt']);
          const write = statement('QUALIFIED', 1);
          const inserted = await episode.owner.query(write.text, [...write.values]);
          expect(inserted.rows[0]).toMatchObject({ version: 2, historicallyAdmissible: true });
          const { rows: [{ began: readerStart }] } = await authorization.query('SELECT transaction_timestamp()::text AS began');
          const clock = async () => (await episode.owner.query(`SELECT clock_timestamp() >= "expiresAt" AS expired,
            $2::timestamptz < "expiresAt" AS reader_began_before_t
            FROM public."PaperAssuranceAttempt" WHERE "accountId" = $1 AND version = 2`,
          [accountId, readerStart])).rows[0];
          expect(await clock()).toEqual({ expired: false, reader_began_before_t: true });
          await verifyFixtureRelationSnapshot(episode.owner, planned);
          for (const lock of [
            'SELECT 1 FROM public."TradingAccount" WHERE id = $1 FOR NO KEY UPDATE NOWAIT',
            'SELECT 1 FROM public."PaperAssuranceActiveEpoch" WHERE "accountId" = $1 FOR UPDATE NOWAIT',
            'SELECT 1 FROM public."PaperAssuranceEpisodeHead" WHERE "accountId" = $1 FOR UPDATE NOWAIT',
          ]) {
            await authorization.query('SAVEPOINT lock_probe');
            await expect(authorization.query(lock, [accountId])).rejects.toMatchObject(lockRefusal());
            await authorization.query('ROLLBACK TO SAVEPOINT lock_probe');
          }
          if (contend) await expect(runContender()).rejects.toMatchObject(lockRefusal());
          let parkedRead: Promise<{ rows: unknown[] }> | undefined;
          if (variant === 'commit-after-expiry') {
            await episode.owner.query('SELECT pg_advisory_xact_lock(4212, 79)');
            const { rows: [{ pid }] } = await authorization.query('SELECT pg_backend_pid() AS pid');
            await authorization.query("SET LOCAL statement_timeout = '15s'");
            const read = authorization.query(`WITH gate AS MATERIALIZED (
              SELECT $2::integer AS position_id, pg_advisory_xact_lock(4212, 79)
            ) SELECT public.b2_inspect_fixture_episode($1, gate.position_id, $3,
              $4::timestamptz AT TIME ZONE 'UTC') AS result FROM gate`,
            [accountId, position.id, position.securityId, episode.query.after]);
            parkedRead = read;
            void read.catch(() => undefined);
            for (;;) {
              const { rows: [session] } = await episode.owner.query(`SELECT
                pg_backend_pid() = ANY(pg_blocking_pids($1)) AS parked`, [pid]);
              if (session.parked) break;
              if ((await clock()).expired) throw new Error('Inspector did not park before the proof deadline');
            }
          }
          while (!(await clock()).expired) {
            await episode.owner.query('SELECT pg_sleep(0.02)');
          }
          expect((await episode.owner.query('COMMIT')).command).toBe('COMMIT');
          if (parkedRead) expect(await parkedRead).toMatchObject({
            rows: [{ result: { state: 'UNQUALIFIED' } }],
          });
          const visible = await authorization.query(`SELECT a.version, a."historicallyAdmissible",
              h."episodeEventVersion", h."attemptVersion", public.b2_publication_authorized() AS authorized
            FROM public."PaperAssuranceAttempt" a JOIN public."PaperAssuranceEpisodeHead" h
              ON (h."accountId", h."positionId", h."securityId", h."openedAt") =
                 (a."accountId", a."positionId", a."securityId", a."openedAt")
            WHERE a."accountId" = $1 ORDER BY a.version DESC LIMIT 1`, [accountId]);
          expect(visible.rows).toEqual([{ version: 2, historicallyAdmissible: true,
            episodeEventVersion: 2, attemptVersion: 2, authorized: true }]);
          expect(await episode.inspect(authorization)).toMatchObject({ state: 'STALE', reason: 'EXPIRED' });
          await authorization.query('COMMIT');
          if (variant === 'commit-after-expiry') {
            await authorize(false);
            expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'EXPIRED' });
            await authorize(true);
            expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'EXPIRED' });
          }
          if (contend) {
            await runContender();
            expect(await episode.inspect()).toMatchObject({
              state: 'STALE', reason: termination ? 'EPOCH_INVALID' : 'SCOPE_BLOCKED',
            });
          }
          return;
        }
        const qualify = async () => {
          if (variant !== 'local') return attempt('QUALIFIED', 0);
          return withFixtureWriters(episode.owner, ['qualifiedAttempt'], async () => {
            await episode.owner.query('SET LOCAL jit=on');
            const write = statement('QUALIFIED', 0);
            const { rows } = await episode.owner.query(write.text, [...write.values]);
            expect((await episode.owner.query('SHOW jit')).rows).toEqual([{ jit: 'on' }]);
            return rows;
          });
        };
        const [proof] = variant === 'FAILED' ? await publishParked() : await qualify();
        expect(proof).toMatchObject({ version: 1, historicallyAdmissible: variant !== 'inert' });
        expect(proof.localDigest).toHaveLength(32);
        const digest = async () => (await episode.owner.query(`SELECT public.b2_local_digest(e."accountId", $1,
          e."securityId", $2::timestamptz AT TIME ZONE 'UTC', e.id) AS digest
          FROM public."PaperAssuranceEligibilityEpoch" e WHERE e."accountId" = $3`,
        [position.id, episode.query.after, accountId])).rows[0].digest;
        if (variant === 'inert') {
          await authorize(true);
          expect(await episode.inspect()).toMatchObject({ state: 'UNQUALIFIED' });
          expect((await attempt('QUALIFIED', 1))[0].historicallyAdmissible).toBe(false);
          return;
        }
        expect(await episode.inspect()).toEqual({ state: 'POLICY_QUALIFIED', reason: null, closure: null, holds: [] });
        if (variant === 'FAILED' || variant === 'REJECTED') {
          await expect(attempt(variant, 1)).resolves.toEqual([
            expect.objectContaining({ version: 2, historicallyAdmissible: false, localDigest: null }),
          ]);
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'SUPERSEDED_BY_LATER_ATTEMPT' });
        } else if (variant === 'closure') {
          await episode.authorize(true);
          const evidenceId = randomUUID();
          await episode.evidence(evidenceId);
          await episode.close(evidenceId, 1);
          expect(await episode.inspect()).toMatchObject({ state: 'CLOSED' });
          await episode.authorize(false);
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'EPISODE_TERMINAL_UNVERIFIED' });
          await expect(attempt('FAILED', 2)).rejects.toThrow(/terminal or version mismatch/);
        } else if (variant.startsWith('replacement-')) {
          const peer = await fixture();
          await bind(peer);
          const peerIntent = await db.orderIntent.create({ data: {
            source: 'fixture', symbol: position.symbol, side: 'buy', orderType: 'limit', timeInForce: 'gtc',
            status: 'filled', tradingAccountId: peer.account.id, rawRequestJson: {},
          } });
          const createOrder = (foreign: boolean, broker = 'alpaca', brokerOrderId: string = randomUUID()) =>
            db.brokerOrder.create({ data: {
              broker, brokerOrderId, symbol: position.symbol, side: 'buy', status: 'filled',
              securityId: position.securityId, tradingAccountId: foreign ? peer.account.id : null,
              orderIntentId: foreign ? peerIntent.id : intent.id,
              clientOrderId: randomUUID(), rawBrokerJson: { filled_qty: '1' },
            } });
          const link = (id: number, refs: { replaces?: string; replaced_by?: string }) =>
            db.brokerOrder.update({ where: { id }, data: { rawBrokerJson: { filled_qty: '1', ...refs } } });
          if (variant === 'replacement-conflict') {
            const foreign = await createOrder(true);
            await link(order.id, { replaces: foreign.brokerOrderId });
          } else if (variant === 'replacement-inbound-conflict') {
            const foreign = await createOrder(true);
            await link(foreign.id, { replaced_by: order.brokerOrderId });
          } else if (variant === 'replacement-missing') {
            await link(order.id, { replaces: randomUUID() });
          } else {
            const prior = await createOrder(false, variant === 'replacement-broker' ? 'other-broker' : 'alpaca');
            await link(order.id, { replaces: prior.brokerOrderId });
            if (variant === 'replacement-duplicate') await createOrder(true, 'alpaca', prior.brokerOrderId);
            if (variant === 'replacement-cycle') await link(prior.id, { replaces: order.brokerOrderId });
            if (variant === 'replacement-multi-hop') {
              const foreign = await createOrder(true);
              await link(prior.id, { replaces: foreign.brokerOrderId, replaced_by: order.brokerOrderId });
            }
            if (variant === 'replacement-valid') {
              await link(prior.id, { replaced_by: order.brokerOrderId });
              const replacementDigest = await digest();
              expect(replacementDigest).toHaveLength(32);
              expect(replacementDigest).not.toEqual(proof.localDigest);
              expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'LOCAL_DIGEST_CHANGED_OR_AMBIGUOUS' });
              expect((await attempt('QUALIFIED', 1))[0].historicallyAdmissible).toBe(true);
              return;
            }
          }
          expect(await digest()).toBeNull();
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'LOCAL_DIGEST_CHANGED_OR_AMBIGUOUS' });
          await expect(attempt('QUALIFIED', 1)).rejects.toThrow(/proof fence refused: LOCAL_DIGEST_CHANGED_OR_AMBIGUOUS/);
          const history = await episode.owner.query(`SELECT version, "historicallyAdmissible"
            FROM public."PaperAssuranceAttempt" WHERE "accountId" = $1`, [accountId]);
          expect(history.rows).toEqual([{ version: 1, historicallyAdmissible: true }]);
        } else if (variant === 'lifecycle-status-quantity') {
          await db.orderIntent.update({ where: { id: intent.id }, data: { status: 'canceled' } });
          expect(await episode.inspect()).toMatchObject({ state: 'STALE' });
          await db.orderIntent.update({ where: { id: intent.id }, data: { status: intent.status } });
          expect(await episode.inspect()).toMatchObject({ state: 'POLICY_QUALIFIED' });
          await db.trackedPosition.update({ where: { id: position.id }, data: { qty: 0.5 } });
          expect(await episode.inspect()).toMatchObject({ state: 'STALE' });
          await db.trackedPosition.update({ where: { id: position.id }, data: {
            status: 'closed', qty: 0, closedAt: new Date(episode.query.until),
          } });
          expect(await episode.inspect()).toMatchObject({ state: 'STALE' });
        } else if (variant === 'local') {
          const original = await digest();
          await episode.owner.query("SET TIME ZONE 'Asia/Kathmandu'");
          await episode.owner.query('SET extra_float_digits = -2');
          expect(await digest()).toEqual(original);
          await db.tradingAccountCredential.update({ where: { id: episode.credentialId }, data: { apiKeyCiphertext: 'fixture' } });
          expect(await digest()).not.toEqual(original);
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'LOCAL_DIGEST_CHANGED_OR_AMBIGUOUS' });
          await db.tradingAccountCredential.update({ where: { id: episode.credentialId }, data: { apiKeyCiphertext: null } });
          expect(await digest()).toEqual(original);
          await episode.owner.query('BEGIN');
          const originalIdentity = (await episode.owner.query('SELECT "brokerAccountId" FROM public."TradingAccount" WHERE id = $1',
            [accountId])).rows[0].brokerAccountId;
          await episode.owner.query('UPDATE public."TradingAccount" SET "brokerAccountId" = $1 WHERE id = $2', ['fixtureRotated', accountId]);
          expect(await digest()).not.toEqual(original);
          await episode.owner.query('UPDATE public."TradingAccount" SET "brokerAccountId" = $1 WHERE id = $2', [originalIdentity, accountId]);
          expect(await digest()).toEqual(original);
          await episode.owner.query('COMMIT');
          expect((await episode.inspect()).state).toBe('POLICY_QUALIFIED');
          const localFill = await db.brokerActivity.create({ data: {
            broker: 'alpaca', mode: 'paper', activityId: randomUUID(), activityType: 'FILL',
            side: 'buy', symbol: position.symbol, qty: 1, orderId: order.brokerOrderId, tradingAccountId: accountId,
            rawBrokerJson: {},
          } });
          expect(await digest()).not.toEqual(original);
          await db.brokerActivity.update({ where: { id: localFill.id }, data: { orderId: 'unknown-order' } });
          expect(await digest()).toBeNull();
          await db.brokerActivity.delete({ where: { id: localFill.id } });
          expect(await digest()).toEqual(original);
          await episode.hold(1);
          expect((await episode.inspect()).state).toBe('HELD');
        } else if (variant === 'generation') {
          const newFill = { ...fill, id: randomUUID(), symbol: 'OTHER', order_id: 'other-order' };
          await acquireBrokerEvidence(db, { async readPage() { return [newFill]; } },
            { accountId, query: { ...episode.query, orderId: newFill.order_id }, maxPages: 1 });
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'RAW_GENERATION_CHANGED' });
        } else if (variant === 'expiry') {
          for (;;) {
            const expired = await episode.owner.query(`SELECT clock_timestamp() >= "expiresAt" AS passed
              FROM public."PaperAssuranceAttempt" WHERE "accountId" = $1`, [accountId]);
            if (expired.rows[0].passed) break;
          }
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'EXPIRED' });
        } else {
          const exactDeadline = await episode.owner.query(`SELECT public.b2_proof_failure(a, a."expiresAt") AS refusal
            FROM public."PaperAssuranceAttempt" a WHERE a."accountId" = $1`, [accountId]);
          expect(exactDeadline.rows).toEqual([{ refusal: 'EXPIRED' }]);
          await fixtureSql('accountScope', Prisma.sql`INSERT INTO public."PaperAssuranceScopeEvent"
            ("expectedPriorVersion", "accountId", kind, reason) VALUES (0, ${accountId}, 'INVALIDATED', 'fixture')`);
          expect(await episode.inspect()).toMatchObject({ state: 'STALE', reason: 'SCOPE_BLOCKED' });
        }
      } finally {
        if (f) {
          await f.owner.query('ROLLBACK');
          await f.authorize(false);
          await f.owner.end();
        }
        await authorization.query('ROLLBACK');
        await authorize(false);
        await authorization.end();
      }
    }, 120_000);

  it('keeps committed failed and rejected attempts immutable and inadmissible under future authorization', async () => {
    const f = await fixture();
    await bind(f);
    await insertEpoch(f);
    const query = { after: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z', pageSize: 1 };
    const position = await db.trackedPosition.create({ data: {
      broker: 'alpaca', symbol: f.key, securityId: f.security.id, side: 'long', tradingAccountId: f.account.id,
      openedAt: new Date(query.after), lastSyncedAt: new Date(query.until), qty: 1, avgEntryPrice: 20,
      currentPrice: 20, marketValue: 20, costBasis: 20, unrealizedPnL: 0, unrealizedPnLPct: 0, rawPositionJson: { qty: '1' },
    } });
    const intent = await db.orderIntent.create({ data: {
      source: 'fixture', symbol: f.key, side: 'buy', orderType: 'limit', timeInForce: 'gtc', status: 'filled',
      tradingAccountId: f.account.id, trackedPositionId: position.id, rawRequestJson: {},
    } });
    const order = await db.brokerOrder.create({ data: {
      broker: 'alpaca', symbol: f.key, side: 'buy', status: 'filled', securityId: f.security.id,
      tradingAccountId: f.account.id, orderIntentId: intent.id, trackedPositionId: position.id,
      brokerOrderId: randomUUID(), clientOrderId: randomUUID(), rawBrokerJson: {},
    } });
    const claim = await db.entryExposureClaim.create({ data: {
      tradingAccountId: f.account.id, securityId: f.security.id, trackedPositionId: position.id,
      orderIntentId: intent.id, ownerKey: randomUUID(), status: 'POSITION_OPEN',
    } });
    const activity = await db.brokerActivity.create({ data: {
      broker: 'alpaca', mode: 'paper', activityId: randomUUID(), activityType: 'FILL',
      side: 'buy', symbol: f.key, qty: 1, orderId: order.brokerOrderId, orderIntentId: intent.id,
      brokerOrderRecordId: order.id, trackedPositionId: position.id, tradingAccountId: f.account.id,
      rawBrokerJson: {},
    } });
    const rows = async () => (await db.$queryRaw<Array<Record<string, Uint8Array>>>`
      SELECT public.b2_order_intent_row_projection(${intent.id}::integer) AS intent,
             public.b2_broker_order_row_projection(${order.id}::integer) AS broker_order,
             public.b2_broker_activity_row_projection(${activity.id}::integer) AS activity,
             public.b2_claim_row_projection(${claim.id}::integer) AS claim`)[0]!;
    await db.brokerOrder.update({ where: { id: order.id }, data: { rawBrokerJson: { qty: '01.000', filled_qty: '1.00' } } });
    const rowBytes = await rows();
    expect(Object.values(rowBytes).every(value => value?.length > 0)).toBe(true);
    await db.brokerOrder.update({ where: { id: order.id }, data: { rawBrokerJson: { filled_qty: 1, qty: 1, display: true } } });
    expect(await rows()).toEqual(rowBytes);
    await db.brokerOrder.update({ where: { id: order.id }, data: { rawBrokerJson: { filled_qty: 1, qty: 1, replaces: 'prior-order' } } });
    expect((await rows()).broker_order).not.toEqual(rowBytes.broker_order);
    await db.brokerOrder.update({ where: { id: order.id }, data: { rawBrokerJson: { qty: 'NaN' } } });
    await expect(rows()).rejects.toThrow(/Malformed B2 provider decimal/);
    await db.brokerOrder.update({ where: { id: order.id }, data: { rawBrokerJson: { qty: 1, filled_qty: 1 } } });
    await db.brokerActivity.update({ where: { id: activity.id }, data: { qty: 2 } });
    expect((await rows()).activity).not.toEqual(rowBytes.activity);
    const episode = { accountId: f.account.id, positionId: position.id };
    const positionBytes = async () => (await db.$queryRaw<Array<{ projection: Uint8Array }>>`
      SELECT public.b2_position_projection(${f.account.id}::integer, ${position.id}::integer) AS projection`)[0]?.projection;
    const initialPosition = await positionBytes();
    await db.trackedPosition.update({ where: { id: position.id }, data: { currentPrice: 21, lastSyncedAt: new Date(query.after) } });
    expect(await positionBytes()).toEqual(initialPosition);
    await db.trackedPosition.update({ where: { id: position.id }, data: { qty: 2 } });
    expect(await positionBytes()).not.toEqual(initialPosition);
    await db.trackedPosition.update({ where: { id: position.id }, data: { qty: 1, lastSyncedAt: new Date(query.until) } });
    expect(await positionBytes()).toEqual(initialPosition);
    const traversal = await acquireBrokerEvidence(db, { async readPage() { return []; } }, {
      accountId: f.account.id, query, maxPages: 1,
    });
    const inspected = (await inspectQuantityEvidence(db, episode))!;
    const observation = await publishQuantityDiagnostic(db, {
      ...episode, attemptId: traversal.attemptId, expectedGeneration: inspected.generation,
      expectedVersion: 0n, expectedSample: inspected.position.sample,
    });
    const attemptStatement = (expected: number, outcome: string, claimId = claim.id) => Prisma.sql`
        INSERT INTO public."PaperAssuranceAttempt"
          ("accountId", "positionId", "securityId", "openedAt", version, "expectedPriorVersion", "expectedEpisodeEventVersion", "epochId", "epochVersion",
           "orderIntentId", "brokerOrderId", "exposureClaimId", "policyVersion", "policyDigest", "assumptionVersion",
           "assumptionDigest", "b1AttemptId", "b1ObservationVersion", "b1ContractVersion", "rawGeneration",
           "localDigest", outcome, "historicallyAdmissible")
        SELECT e."accountId", ${position.id}, ${f.security.id}, ${position.openedAt}::timestamptz AT TIME ZONE 'UTC',
           99, ${expected}, ${expected}, e.id, e.version, ${intent.id}, ${order.id}, ${claimId}, p.version, p.digest,
           e."assumptionVersion", e."assumptionDigest", ${observation.attemptId}::uuid, ${observation.version},
           ${observation.contractVersion}, ${observation.generation}, decode('ff', 'hex'), ${outcome}, true
        FROM public."PaperAssuranceEligibilityEpoch" e CROSS JOIN public."PaperAssurancePolicyVersion" p
        WHERE e."accountId" = ${f.account.id} AND p.version = 1
        RETURNING version, "historicallyAdmissible", "localDigest"`;
    const insert = (expected: number, outcome: string, claimId = claim.id) =>
      fixtureSql(outcome === 'QUALIFIED' ? 'qualifiedAttempt' : 'attempt', attemptStatement(expected, outcome, claimId));
    const probeAttempt = async (expected: number, outcome: 'FAILED' | 'REJECTED') => {
      const writer = new Client({ connectionString: disposable.url });
      const probe = new Client({ connectionString: disposable.url });
      await Promise.all([writer.connect(), probe.connect()]);
      try {
        const plan = await beginFixtureWriters(writer, ['attempt']);
        const statement = attemptStatement(expected, outcome);
        expect((await writer.query(statement.text, [...statement.values])).rows)
          .toEqual([{ version: expected + 1, historicallyAdmissible: false, localDigest: null }]);
        await verifyFixtureRelationSnapshot(writer, plan);
        const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        expect((await probe.query(`
          SELECT wait_event_type, pg_blocking_pids(pid) AS blockers,
            (SELECT count(*)::int FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted) AS keys
          FROM pg_stat_activity WHERE pid = $1`, [pid])).rows)
          .toEqual([{ wait_event_type: 'Client', blockers: [], keys: 3 }]);
        await expectAttemptAdvisorySet(probe, pid, f.account.id, f.security.id, false);
        for (const [relation, id] of [
          ['TrackedPosition', position.id], ['OrderIntent', intent.id],
          ['EntryExposureClaim', claim.id], ['BrokerOrder', order.id],
        ] as const) {
          await probe.query('BEGIN');
          const target = `SELECT id FROM public."${relation}" WHERE id = $1`;
          await expect(probe.query(target + ' FOR SHARE NOWAIT', [id])).resolves.toMatchObject({ rowCount: 1 });
          await expect(probe.query(target + ' FOR NO KEY UPDATE NOWAIT', [id])).rejects.toMatchObject(lockRefusal());
          await probe.query('ROLLBACK');
        }
        await writer.query('ROLLBACK');
        expect((await probe.query(`SELECT version FROM public."PaperAssuranceAttempt"
          WHERE "positionId" = $1 ORDER BY version`, [position.id])).rows)
          .toEqual(expected ? [{ version: 1 }] : []);
        expect((await probe.query(`SELECT "episodeEventVersion", "attemptVersion" FROM public."PaperAssuranceEpisodeHead"
          WHERE "positionId" = $1`, [position.id])).rows)
          .toEqual(expected ? [{ episodeEventVersion: expected, attemptVersion: expected }] : []);
      } finally {
        await Promise.all([writer.query('ROLLBACK'), probe.query('ROLLBACK')]);
        await Promise.all([writer.end(), probe.end()]);
      }
      await expect(insert(expected, outcome))
        .resolves.toEqual([{ version: expected + 1, historicallyAdmissible: false, localDigest: null }]);
    };
    await probeAttempt(0, 'FAILED');
    await expect(insert(1, 'QUALIFIED')).rejects.toThrow(/proof fence refused/);
    await expect(insert(1, 'REJECTED', -1)).rejects.toThrow(/claim binding mismatch/);
    await expect(insert(0, 'REJECTED')).rejects.toThrow(/version mismatch/);
    await probeAttempt(1, 'REJECTED');

    const holdEpisode = (openedAt: Date) => fixtureSql('episodeScope', Prisma.sql`
      INSERT INTO public."PaperAssuranceScopeEvent"
        ("expectedPriorVersion", "expectedEpisodeEventVersion", "accountId", "positionId", "securityId", "openedAt", kind, reason)
      VALUES (0, 2, ${f.account.id}, ${position.id}, ${f.security.id}, ${openedAt}::timestamptz AT TIME ZONE 'UTC',
        'HOLD', 'fixture episode held')
      RETURNING version`);
    await expect(holdEpisode(new Date(position.openedAt.getTime() + 1))).rejects.toThrow(/episode binding mismatch/);
    await expect(holdEpisode(position.openedAt)).resolves.toEqual([{ version: 1 }]);

    const owner = new Client({ connectionString: disposable.url });
    await owner.connect();
    try {
      await beginFixtureWriters(owner, ['terminate']);
      await owner.query(`INSERT INTO public."PaperAssuranceEpochEvent"
        ("epochId", "accountId", "expectedPriorVersion", disposition, reason)
        SELECT id, "accountId", 1, 'TERMINATED', 'concurrent fixture termination'
        FROM public."PaperAssuranceEligibilityEpoch" WHERE "accountId" = $1`, [f.account.id]);
      await expect(insert(2, 'FAILED')).rejects.toMatchObject(lockRefusal(/B2 fixture identity lock unavailable/));
      await owner.query('ROLLBACK');
      await expect(owner.query('UPDATE public."PaperAssuranceAttempt" SET "historicallyAdmissible" = true'))
        .rejects.toThrow(/immutable/);
      await expect(owner.query('DELETE FROM public."PaperAssuranceAttempt"')).rejects.toThrow(/immutable/);
      await owner.query('BEGIN');
      await owner.query(`CREATE OR REPLACE FUNCTION public.b2_publication_authorized()
        RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp
        AS 'SELECT true'`);
      const latest = await owner.query(`SELECT version, outcome, "historicallyAdmissible",
        public.b2_publication_authorized() AS authorized FROM public."PaperAssuranceAttempt"
        WHERE "positionId" = $1 ORDER BY version DESC LIMIT 1`, [position.id]);
      expect(latest.rows).toEqual([{ version: 2, outcome: 'REJECTED', historicallyAdmissible: false, authorized: true }]);
    } finally {
      await owner.query('ROLLBACK');
      await owner.end();
    }
    expect(await db.entryExposureClaim.findUnique({ where: { id: claim.id } })).toMatchObject({ status: 'POSITION_OPEN', releasedAt: null });
  });
});
