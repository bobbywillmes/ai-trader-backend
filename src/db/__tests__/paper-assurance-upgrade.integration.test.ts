import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { acquireBrokerEvidence, inspectQuantityEvidence, publishQuantityDiagnostic } from '../../services/broker-evidence-observation.service.js';
import { compareWithManifest, readSecurityCatalog } from '../../services/database-security-readiness.service.js';
import { createDisposablePostgresDatabase } from './disposable-postgres.js';

const enabled = process.env.RUN_DATABASE_INTEGRITY_TESTS === '1' && process.env.DATABASE_URL;

async function migrateCommittedBaseline(url: string) {
  const gitRepository = ['-c', `safe.directory=${resolve('.').replaceAll('\\', '/')}`];
  const migrations = execFileSync('git', [...gitRepository, 'ls-tree', '-r', '--name-only',
    'a9994ce28b3d05ffc5f6cad15f71eb4fa689aab3', '--', 'prisma/migrations'], { encoding: 'utf8' })
    .trim().split(/\r?\n/).filter(path => path.endsWith('/migration.sql'));
  expect(migrations).toHaveLength(116);
  expect(migrations.at(-1)).toContain('20261204150000_broker_evidence_opening_fill_coverage');

  const scratch = await mkdtemp(join(tmpdir(), 'ai-trader-b2-baseline-'));
  try {
    const migrationPath = join(scratch, 'migrations');
    await mkdir(migrationPath);
    for (const path of migrations) {
      const name = path.split('/')[2]!;
      await mkdir(join(migrationPath, name));
      const source = execFileSync('git', [...gitRepository, 'show', `a9994ce28b3d05ffc5f6cad15f71eb4fa689aab3:${path}`]);
      await writeFile(join(migrationPath, name, 'migration.sql'), source);
    }
    await cp('prisma/migrations/migration_lock.toml', join(migrationPath, 'migration_lock.toml'));
    const config = join(scratch, 'prisma.config.mjs');
    await writeFile(config, `export default {schema: ${JSON.stringify(resolve('prisma/schema.prisma'))},
      migrations: {path: ${JSON.stringify(migrationPath)}}, datasource: {url: process.env.DATABASE_URL}};
`);
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy', '--config', config],
      { env: { ...process.env, DATABASE_URL: url }, timeout: 120_000 });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

(enabled ? describe : describe.skip)('seeded B2 upgrade from migration 116', () => {
  it('preserves mixed legacy and B1 rows, keeps production predicates false and initializes empty B2 history', async () => {
    const disposable = await createDisposablePostgresDatabase(process.env.DATABASE_URL!, 'b2_upgrade');
    const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: disposable.url }) });
    const owner = new Client({ connectionString: disposable.url });
    const role = 'b2_upgrade_' + randomUUID().replaceAll('-', '');
    let createdRole = false;
    try {
      await disposable.verify();
      await migrateCommittedBaseline(disposable.url);
      await owner.connect();
      expect((await owner.query('SELECT count(*)::int AS count FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL'))
        .rows[0].count).toBe(116);
      const query = { after: '2026-01-01T00:00:00Z', until: '2026-01-02T00:00:00Z', pageSize: 1 };
      for (const environment of ['PAPER', 'LIVE'] as const) {
        const user = await db.user.create({ data: { email: `${environment}@example.invalid` } });
        const account = await db.tradingAccount.create({ data: {
          accountHolderUserId: user.id, displayName: environment, brokerAccountId: `seed${environment}`, environment,
        } });
        await db.tradingAccountCredential.create({ data: {
          tradingAccountId: account.id, status: 'ACTIVE', keyFingerprint: `seed${environment}`,
          verifiedAt: new Date(query.until),
        } });
        for (const status of ['open', 'closed']) {
          const symbol = environment + status;
          const security = await db.security.create({ data: { symbol, name: symbol, assetType: 'STOCK' } });
          const position = await db.trackedPosition.create({ data: {
            broker: 'alpaca', tradingAccountId: account.id, securityId: security.id, symbol, side: 'long', status,
            openedAt: new Date(query.after), lastSyncedAt: new Date(query.until),
            closedAt: status === 'closed' ? new Date(query.until) : null, qty: status === 'open' ? 1 : 0,
            avgEntryPrice: 20, currentPrice: 20, marketValue: 20, costBasis: 20, unrealizedPnL: 0, unrealizedPnLPct: 0,
            rawPositionJson: { qty: status === 'open' ? '1' : '0' },
          } });
          const intent = await db.orderIntent.create({ data: {
            source: 'upgrade-fixture', symbol, side: 'buy', orderType: 'limit', timeInForce: 'gtc', status: 'filled',
            trackedPositionId: position.id, tradingAccountId: account.id, rawRequestJson: {},
          } });
          const order = await db.brokerOrder.create({ data: {
            orderIntentId: intent.id, trackedPositionId: position.id, tradingAccountId: account.id, securityId: security.id,
            broker: 'alpaca', brokerOrderId: randomUUID(), clientOrderId: randomUUID(), symbol, side: 'buy', status: 'filled',
            rawBrokerJson: { qty: '1.00' },
          } });
          await db.brokerActivity.create({ data: {
            broker: 'alpaca', mode: environment.toLowerCase(), activityId: randomUUID(), activityType: 'FILL',
            tradingAccountId: account.id, orderIntentId: intent.id, brokerOrderRecordId: order.id,
            trackedPositionId: position.id, orderId: order.brokerOrderId, symbol, side: 'buy', qty: 1, rawBrokerJson: {},
          } });
          if (status === 'open') {
            await db.entryExposureClaim.create({ data: {
              tradingAccountId: account.id, securityId: security.id, ownerKey: randomUUID(),
              orderIntentId: intent.id, trackedPositionId: position.id, status: 'POSITION_OPEN',
            } });
            if (environment === 'PAPER') {
              const fill = { id: randomUUID(), activity_type: 'FILL', order_id: order.brokerOrderId,
                side: 'buy', symbol, qty: '1', cum_qty: '1', transaction_time: '2026-01-01T12:00:00Z' };
              let page = 0;
              const scan = await acquireBrokerEvidence(db, { async readPage() { return page++ === 0 ? [fill] : []; } },
                { accountId: account.id, query, maxPages: 2 });
              const episode = { accountId: account.id, positionId: position.id };
              const inspected = (await inspectQuantityEvidence(db, episode))!;
              await publishQuantityDiagnostic(db, { ...episode, attemptId: scan.attemptId, expectedVersion: 0n,
                expectedGeneration: inspected.generation, expectedSample: inspected.position.sample });
            }
          }
        }
      }
      await owner.query(`CREATE ROLE "${role}" NOLOGIN`);
      createdRole = true;
      await owner.query(`GRANT SELECT ON public."TrackedPosition", public."BrokerEvidenceAttempt" TO "${role}"`);
      const legacyTables = ['TradingAccount', 'TradingAccountCredential', 'TrackedPosition', 'OrderIntent',
        'BrokerOrder', 'BrokerActivity', 'EntryExposureClaim', 'BrokerEvidenceAttempt', 'BrokerEvidencePage',
        'BrokerEvidenceTerminal', 'BrokerEvidenceFact', 'BrokerEvidencePageFact', 'BrokerEvidenceGeneration', 'PositionQuantityDiagnostic', 'PositionQuantityObservation'];
      const snapshot = async () => {
        const rows = [];
        for (const table of legacyTables) {
          const result = await owner.query(`SELECT to_jsonb(row) AS record FROM public."${table}" row ORDER BY to_jsonb(row)::text`);
          rows.push(result.rows);
        }
        return rows;
      };
      const before = await snapshot();
      expect(before.every(rows => rows.length > 0)).toBe(true);
      await disposable.migrate();
      expect(await snapshot()).toEqual(before);
      for (const table of ['PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch', 'PaperAssuranceAttempt',
        'PaperAssuranceEpisodeHead', 'PaperAssuranceEpisodeEvent', 'PaperAssuranceFixtureClosureEvidence',
        'PaperAssuranceFixtureClosureTerminal']) {
        expect((await owner.query(`SELECT 1 FROM public."${table}"`)).rowCount).toBe(0);
      }
      expect((await owner.query(`SELECT public.b2_publication_authorized() AS publication,
        public.b2_fixture_closure_authorized() AS closure,
        has_table_privilege($1, 'public."TrackedPosition"', 'SELECT') AS legacy,
        has_table_privilege($1, 'public."BrokerEvidenceAttempt"', 'SELECT') AS b1,
        has_table_privilege($1, 'public."PaperAssuranceAttempt"', 'SELECT') AS b2`, [role])).rows[0])
        .toEqual({ publication: false, closure: false, legacy: true, b1: true, b2: false });
      await owner.query('BEGIN');
      try {
        await owner.query('CREATE ROLE ai_trader_migrator; CREATE ROLE ai_trader_app');
        await owner.query(await readFile('docs/database/least-privilege-grants.sql', 'utf8'));
        const effective = await owner.query(`SELECT
          has_table_privilege('ai_trader_app', 'public."TrackedPosition"', 'SELECT') AS legacy,
          has_table_privilege('ai_trader_app', 'public."BrokerEvidenceAttempt"', 'INSERT') AS b1,
          has_table_privilege('ai_trader_app', 'public."PaperAssuranceAttempt"', 'SELECT,INSERT') AS b2,
          has_function_privilege('ai_trader_app', 'public.b2_fixture_closure_authorized()', 'EXECUTE') AS closure`);
        expect(effective.rows[0]).toEqual({ legacy: true, b1: true, b2: false, closure: false });
      } finally {
        await owner.query('ROLLBACK');
      }
      const catalog = await readSecurityCatalog(async (sql, params) => (await owner.query(sql, params)).rows as never);
      expect(Object.fromEntries(Object.entries(compareWithManifest(catalog)).filter(([, rows]) => rows.length))).toEqual({});
      execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'diff', '--from-config-datasource',
        '--to-schema', 'prisma/schema.prisma', '--exit-code'], { env: { ...process.env, DATABASE_URL: disposable.url }, timeout: 120_000 });
    } finally {
      if (createdRole) await owner.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
      await owner.end();
      await db.$disconnect();
      await disposable.drop();
    }
  }, 240_000);
});
