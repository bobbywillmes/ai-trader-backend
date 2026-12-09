import 'dotenv/config';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDisposablePostgresDatabase, type DisposablePostgresDatabase } from './disposable-postgres.js';

const ATOMIC_CONSUMPTION = '20261116120000_tradingview_atomic_send_consumption_foundation';
const PERMISSION = '20261111120000_tradingview_send_permission_foundation';
const ATOMIC_WITHDRAWAL = '20261127120000_tradingview_atomic_never_sent_withdrawal';
const BROKER_EVIDENCE = '20261203120000_broker_evidence_observation';
const BROKER_EVIDENCE_INTEGRITY = '20261203130000_broker_evidence_integrity';
const enabled = process.env.RUN_DATABASE_INTEGRITY_TESTS === '1' && process.env.DATABASE_URL;

(enabled ? describe : describe.skip).each([
  { baseline: PERMISSION, migration: ATOMIC_CONSUMPTION, schemaRevision: '858afa4ae6e35d264b3ea8ac1a29fc309d7daecd', count: 111, baselineCount: 110 },
  { baseline: ATOMIC_CONSUMPTION, migration: ATOMIC_WITHDRAWAL, schemaRevision: '3fb3cb9a80ae106f777c3ea838969d07973fa547', count: 112, baselineCount: 111 },
  { baseline: ATOMIC_WITHDRAWAL, migration: BROKER_EVIDENCE, schemaRevision: 'eec0af511460a93f7ff122102c79e3fc217912df', count: 113, baselineCount: 112 },
  { baseline: ATOMIC_WITHDRAWAL, migration: BROKER_EVIDENCE_INTEGRITY, schemaRevision: '106da47bf57478614a576706839227af80757819', count: 114, baselineCount: 112 },
  { baseline: BROKER_EVIDENCE, migration: BROKER_EVIDENCE_INTEGRITY, schemaRevision: '106da47bf57478614a576706839227af80757819', count: 114, baselineCount: 113 },
])('C3C upgrade from $baselineCount to migration $count', ({ baseline, migration, schemaRevision, count, baselineCount }) => {
  let disposable: DisposablePostgresDatabase;
  let scratch: string;
  let baselineConfig: string;
  let upgradeConfig: string;
  let targetSchema: string;
  let db: Client;
  let historical: { intentId: number; claimId: number; fence: string; events: Array<{ id: number; eventType: string; evidenceJson: unknown; createdAt: Date }> };
  let oldFact: unknown;

  const prisma = (config: string, ...args: string[]) => spawnSync(process.execPath, ['node_modules/prisma/build/index.js', ...args, '--config', config], {
    env: { ...process.env, DATABASE_URL: disposable.url }, encoding: 'utf8', timeout: 180_000,
  });

  beforeAll(async () => {
    disposable = await createDisposablePostgresDatabase(process.env.DATABASE_URL!, 'c3c1b1_upgrade');
    scratch = await mkdtemp(path.join(tmpdir(), 'c3c1b1-upgrade-'));
    const names = (await readdir('prisma/migrations', { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    expect(names[count - 1]).toBe(migration);
    const baselinePath = path.join(scratch, 'baseline');
    const upgradePath = path.join(scratch, 'upgrade');
    await cp('prisma/migrations', baselinePath, { recursive: true, filter: source => {
      const name = source.replaceAll('\\', '/').match(/prisma\/migrations\/(\d+_[^/]+)/)?.[1];
      return name === undefined || name <= baseline;
    } });
    await cp('prisma/migrations', upgradePath, { recursive: true, filter: source => {
      const name = source.replaceAll('\\', '/').match(/prisma\/migrations\/(\d+_[^/]+)/)?.[1];
      return name === undefined || name <= migration;
    } });
    baselineConfig = path.join(scratch, 'baseline.config.ts');
    upgradeConfig = path.join(scratch, 'upgrade.config.ts');
    const schema = path.resolve('prisma/schema.prisma').replaceAll('\\', '/');
    targetSchema = path.join(scratch, 'historical-schema.prisma');
    const trustedRepository = process.cwd().replaceAll('\\', '/');
    await writeFile(targetSchema, execFileSync('git', [
      '-c', `safe.directory=${trustedRepository}`, 'show', `${schemaRevision}:prisma/schema.prisma`,
    ]));
    await writeFile(baselineConfig, `export default { schema: ${JSON.stringify(schema)}, migrations: { path: ${JSON.stringify(baselinePath.replaceAll('\\', '/'))} }, datasource: { url: process.env.DATABASE_URL } };\n`);
    await writeFile(upgradeConfig, `export default { schema: ${JSON.stringify(schema)}, migrations: { path: ${JSON.stringify(upgradePath.replaceAll('\\', '/'))} }, datasource: { url: process.env.DATABASE_URL } };\n`);
    const deployedBaseline = prisma(baselineConfig, 'migrate', 'deploy');
    expect(deployedBaseline.status, `${deployedBaseline.stderr}\n${deployedBaseline.stdout}`).toBe(0);
    db = new Client({ connectionString: disposable.url }); await db.connect();
    await db.query('BEGIN');
    try {
      await db.query(`SET LOCAL session_replication_role='replica'`);
      const userId = (await db.query(`INSERT INTO "User" (email,"platformRole",enabled,"createdAt","updatedAt") VALUES ('c3c-upgrade-history@test','SYSTEM_OWNER',true,now(),now()) RETURNING id`)).rows[0].id as number;
      const accountId = (await db.query(`INSERT INTO "TradingAccount" ("accountHolderUserId","displayName",environment,status,"tradingEnabled","killSwitchEnabled","tradingBlocked","createdAt","updatedAt") VALUES ($1,'C3C upgrade history','PAPER','ACTIVE',true,false,false,now(),now()) RETURNING id`, [userId])).rows[0].id as number;
      const securityId = (await db.query(`INSERT INTO "Security" (symbol,name,enabled,"assetType","createdAt","updatedAt") VALUES ('C3CHIST','C3CHIST',true,'STOCK',now(),now()) RETURNING id`)).rows[0].id as number;
      const intentId = (await db.query(`INSERT INTO "OrderIntent" (source,symbol,side,"orderType","timeInForce",status,"clientOrderId","rawRequestJson","tradingAccountId","createdAt","updatedAt") VALUES ('manual','C3CHIST','buy','market','day','submitting','c3c-upgrade-history','{}',$1,now()-interval '2 hours',now()-interval '2 hours') RETURNING id`, [accountId])).rows[0].id as number;
      const claimId = (await db.query(`INSERT INTO "EntryExposureClaim" ("tradingAccountId","securityId","orderIntentId","ownerKey",status,"createdAt","updatedAt") VALUES ($1,$2,$3,'c3c-upgrade-history','UNRESOLVED',now()-interval '2 hours',now()-interval '2 hours') RETURNING id`, [accountId, securityId, intentId])).rows[0].id as number;
      await db.query(`INSERT INTO "ExternalSignalDispatchFence" ("orderIntentId",version) VALUES ($1,9)`, [intentId]);
      await db.query(`INSERT INTO "EntryExposureClaimEvent" ("claimId","eventType","evidenceJson","createdAt") VALUES
        ($1,'ADAPTER_INVOCATION_STARTED','{"history":"expired"}',now()-interval '2 hours'),
        ($1,'HISTORICAL_DIAGNOSTIC','{"history":"valid"}',now()-interval '1 minute')`, [claimId]);
      await db.query('COMMIT');
      historical = {
        intentId, claimId, fence: '9',
        events: (await db.query(`SELECT id,"eventType","evidenceJson","createdAt" FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 ORDER BY id`, [claimId])).rows,
      };
      if (baselineCount === 113) {
        await db.query(`UPDATE "TradingAccount" SET "brokerAccountId" = 'legacy-b1' WHERE id = $1`, [accountId]);
        const fact = await db.query(`INSERT INTO "BrokerEvidenceFact"
          ("accountId", "brokerAccountId", namespace, environment, "activityId", digest, facts)
          VALUES ($1, 'legacy-b1', 'ALPACA_TRADING', 'PAPER', 'old-fill', 'historical-digest',
            '{"id":"old-fill","activity_type":"FILL","order_id":"old-order","side":"buy","symbol":"C3CHIST","qty":"10.00","transaction_time":"2026-01-01T07:00:00-05:00"}')
          RETURNING *`, [accountId]);
        oldFact = fact.rows[0];
        const attempt = await db.query(`INSERT INTO "BrokerEvidenceAttempt"
          (id, "accountId", "brokerAccountId", namespace, environment, query)
          VALUES ('c0120123-0123-4123-8123-012301230123', $1, 'legacy-b1', 'ALPACA_TRADING', 'PAPER',
            '{"endpoint":"/v2/account/activities","contract":1,"direction":"asc","after":"2026-01-01T00:00:00Z","until":"2026-01-02T00:00:00Z","pageSize":10}')
          RETURNING id`, [accountId]);
        await db.query(`INSERT INTO "BrokerEvidencePage"
          ("attemptId", sequence, next, "responseHash", "factIds", "requestedAt", "receivedAt")
          VALUES ($1, 1, 'old-fill', 'historical-raw', ARRAY[$2::bigint], now(), now())`, [attempt.rows[0].id, fact.rows[0].id]);
        await db.query(`INSERT INTO "BrokerEvidenceTerminal" ("attemptId", outcome) VALUES ($1, 'PAGE_CAP')`, [attempt.rows[0].id]);
      }
    } catch (error) { await db.query('ROLLBACK'); throw error; }
  }, 240_000);

  afterAll(async () => {
    await db?.end().catch(() => undefined);
    await disposable?.drop().catch(() => undefined);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it('starts at the immediate predecessor', async () => {
    expect((await db.query(`SELECT count(*)::int n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`)).rows[0].n).toBe(baselineCount);
    expect((await db.query(`SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1`)).rows[0].migration_name).toBe(baseline);
    expect((await db.query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_name='EntryExposureClaimEvent' AND column_name='externalSignalBrokerProtocol'`)).rows[0].n).toBe(baselineCount >= 111 ? 1 : 0);
    expect(historical.events.map(event => event.eventType)).toEqual(['ADAPTER_INVOCATION_STARTED', 'HISTORICAL_DIAGNOSTIC']);
  });

  it('applies the remaining migrations and leaves Prisma at zero drift', async () => {
    const deploy = prisma(upgradeConfig, 'migrate', 'deploy');
    expect(deploy.status, `${deploy.stderr}\n${deploy.stdout}`).toBe(0);
    expect(deploy.stdout).toContain(migration);
    expect((await db.query(`SELECT count(*)::int n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`)).rows[0].n).toBe(count);
    const drift = prisma(upgradeConfig, 'migrate', 'diff', '--from-config-datasource', '--to-schema', targetSchema, '--exit-code');
    expect(drift.status, `${drift.stderr}\n${drift.stdout}`).toBe(0);
    expect(drift.stdout).toContain('No difference detected');
    expect((await db.query(`SELECT version::text FROM "ExternalSignalDispatchFence" WHERE "orderIntentId"=$1`, [historical.intentId])).rows[0].version).toBe(historical.fence);
    expect((await db.query(`SELECT id,"eventType","evidenceJson","createdAt" FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 ORDER BY id`, [historical.claimId])).rows).toEqual(historical.events);
    expect((await db.query(`SELECT count(*)::int n FROM "EntryExposureClaimEvent" WHERE "claimId"=$1 AND "externalSignalBrokerProtocol" IS NOT NULL`, [historical.claimId])).rows[0].n).toBe(0);
    if (oldFact) {
      expect((await db.query(`SELECT f.* FROM "BrokerEvidenceFact" f JOIN "BrokerEvidencePageFact" link ON link."factId" = f.id`)).rows).toEqual([oldFact]);
      expect((await db.query(`SELECT b1_normalized_fact(facts) AS normalized FROM "BrokerEvidenceFact"`)).rows[0].normalized)
        .toMatchObject({ qty: '10', transaction_time: '2026-01-01T12:00:00Z' });
    }
  }, 240_000);
});
