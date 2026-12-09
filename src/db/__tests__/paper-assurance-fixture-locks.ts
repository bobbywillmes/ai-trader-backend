import type { Client } from 'pg';

const legacyBarrier = [
  'BrokerActivity', 'BrokerOrder', 'EntryExposureClaim', 'EntryExposureClaimEvent',
  'ExternalSignalBrokerDispatchConsumption', 'ExternalSignalBrokerSendPermission', 'ExternalSignalBrokerSendResolution',
  'MarketPolicyBrokerDispatchConsumption', 'MarketPolicyBrokerDispatchDecision',
  'OrderIntent', 'OrderIntentBrokerPostOpportunity', 'PositionExitState',
  'Security', 'Subscription', 'TrackedPosition', 'TradingAccount', 'TradingAccountCredential', 'TradingAccountSubscription',
] as const;

const proofBarrier = [
  'ExternalSignalBrokerWorkerClaim',
  'ExternalSignalDispatchFence',
  'ExternalSignalEntryExecutionObligation',
  'ExternalSignalTradeCycleAccount',
  'MarketPolicyBrokerUnenforcedDispatch',
  'OrderIntentBrokerOpportunityEvent',
  'OrderIntentMarketPolicyEnforcementObligation',
] as const;

const sharedWrites = ['PaperAssuranceEpisodeHead', 'PaperAssuranceEpisodeEvent'] as const;

type Plan = {
  barrier?: boolean;
  extraBarrier?: readonly string[];
  policy?: boolean;
  alsoLockPolicy?: boolean;
  reads?: readonly string[];
  rowLocks?: readonly string[];
  writes: readonly string[];
};

const plans = {
  assumption: { policy: true, writes: ['PaperAssuranceAssumptionSet'] },
  policy: { policy: true, writes: ['PaperAssurancePolicyVersion'], rowLocks: ['PaperAssuranceAssumptionSet'] },
  identity: { barrier: true, writes: ['PaperAssuranceFixtureIdentity'] },
  epoch: {
    barrier: true,
    writes: ['PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch'],
    rowLocks: ['PaperAssuranceFixtureIdentity', 'PaperAssuranceAssumptionSet'],
    reads: ['PaperAssuranceEpochEvent'],
  },
  terminate: {
    writes: ['PaperAssuranceEpochEvent', 'PaperAssuranceActiveEpoch'],
    rowLocks: ['PaperAssuranceEligibilityEpoch'],
  },
  accountScope: { writes: ['PaperAssuranceScopeEvent'], rowLocks: ['TradingAccount'] },
  epochScope: {
    writes: ['PaperAssuranceScopeEvent'],
    rowLocks: ['TradingAccount', 'PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch'],
  },
  episodeScope: {
    writes: ['PaperAssuranceScopeEvent', ...sharedWrites],
    rowLocks: ['TradingAccount', 'Security', 'TrackedPosition'],
  },
  attempt: {
    writes: ['PaperAssuranceAttempt', ...sharedWrites],
    rowLocks: [
      'PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch', 'PaperAssurancePolicyVersion',
      'TradingAccount', 'Security', 'TrackedPosition', 'OrderIntent', 'EntryExposureClaim', 'BrokerOrder',
    ],
    reads: [
      'PositionQuantityObservation', 'PositionQuantityDiagnostic', 'BrokerEvidenceAttempt',
      'PaperAssuranceFixtureIdentity', 'BrokerEvidenceGeneration',
    ],
  },
  evidence: {
    barrier: true,
    writes: ['PaperAssuranceFixtureClosureEvidence'],
    rowLocks: ['PaperAssuranceEligibilityEpoch'],
  },
  qualifiedAttempt: {
    barrier: true,
    alsoLockPolicy: true,
    extraBarrier: proofBarrier,
    writes: ['PaperAssuranceAttempt', ...sharedWrites],
    rowLocks: ['PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch', 'PaperAssurancePolicyVersion'],
    reads: [
      'PositionQuantityObservation', 'PositionQuantityDiagnostic', 'BrokerEvidenceAttempt', 'BrokerEvidenceGeneration',
      'BrokerEvidencePage', 'BrokerEvidenceTerminal', 'BrokerEvidenceFact',
      'PaperAssuranceFixtureIdentity', 'PaperAssuranceAssumptionSet', 'PaperAssuranceScopeEvent', 'PaperAssuranceEpochEvent',
    ],
  },
  inspect: {
    writes: [],
    reads: [
      'PaperAssuranceEpisodeHead', 'PaperAssuranceEpisodeEvent', 'PaperAssuranceFixtureClosureTerminal',
      'PaperAssuranceFixtureClosureEvidence', 'PaperAssuranceEligibilityEpoch', 'TrackedPosition',
      'PaperAssuranceScopeEvent', 'PositionQuantityDiagnostic', 'PositionQuantityObservation',
      'PaperAssuranceAttempt', 'PaperAssuranceFixtureIdentity', ...legacyBarrier,
      'PaperAssuranceActiveEpoch', 'PaperAssuranceEpochEvent', 'PaperAssurancePolicyVersion', 'PaperAssuranceAssumptionSet',
      'BrokerEvidenceAttempt', 'BrokerEvidenceGeneration', 'BrokerEvidencePage', 'BrokerEvidenceTerminal', 'BrokerEvidenceFact',
      ...proofBarrier,
    ],
  },
  terminal: {
    barrier: true,
    writes: ['PaperAssuranceFixtureClosureTerminal', ...sharedWrites],
    rowLocks: ['PaperAssuranceEligibilityEpoch', 'PaperAssuranceActiveEpoch', 'PaperAssuranceFixtureClosureEvidence'],
    reads: ['PaperAssuranceFixtureIdentity'],
  },
} satisfies Record<string, Plan>;

export type FixtureWriter = keyof typeof plans;

const modes = ['ACCESS SHARE', 'ROW SHARE', 'ROW EXCLUSIVE'] as const;
const catalogModes = ['AccessShareLock', 'RowShareLock', 'RowExclusiveLock', 'ShareUpdateExclusiveLock', 'ShareRowExclusiveLock'];
const table = (name: string) => `ONLY public."${name}"`;

// Only fixed fixture relation names enter these SQL statements. The callback
// must use the same transaction and issue only DML covered by the selected plans.
async function preflightFixtureWriters(client: Client, writers: readonly FixtureWriter[]) {
  const selected: Plan[] = writers.map(writer => plans[writer]);
  const barrier = selected.some(plan => plan.barrier);
  const expected = new Map<string, string[]>();
  if (barrier) {
    await client.query(`LOCK TABLE ${legacyBarrier.map(table).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    for (const name of legacyBarrier) expected.set(name, ['ShareRowExclusiveLock']);
    const additional = [...new Set(selected.flatMap(plan => plan.extraBarrier ?? []))].sort();
    if (additional.length) {
      await client.query(`LOCK TABLE ${additional.map(table).join(', ')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
      for (const name of additional) expected.set(name, ['ShareRowExclusiveLock']);
    }
  }
  for (const key of [1, 2]) {
    if (!selected.some(plan => key === 1 ? plan.policy || plan.alsoLockPolicy : !plan.policy)) continue;
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(4212, $1) AS locked', [key]);
    if (!rows[0]?.locked) {
      throw Object.assign(new Error(key === 2 ? 'B2 fixture identity lock unavailable' : 'B2 policy definition lock unavailable'),
        { code: '55P03' });
    }
  }

  const relationModes = new Map<string, number>();
  for (const plan of selected) {
    for (const [mode, names] of [plan.reads ?? [], plan.rowLocks ?? [], plan.writes].entries()) {
      for (const name of names) relationModes.set(name, Math.max(mode, relationModes.get(name) ?? 0));
    }
  }
  for (const name of [...relationModes.keys()].sort()) {
    if (expected.has(name)) continue;
    const mode = relationModes.get(name)!;
    // REINDEX can hold an exclusive index lock alongside a heap SHARE
    // lock. Fence maintenance while leaving ordinary B1 reads/DML compatible.
    await client.query(`LOCK TABLE ${table(name)} IN SHARE UPDATE EXCLUSIVE MODE NOWAIT`);
    await client.query(`LOCK TABLE ${table(name)} IN ${modes[mode]} MODE NOWAIT`);
    expected.set(name, ['ShareUpdateExclusiveLock', catalogModes[mode]!]);
  }
  return expected;
}

export async function verifyFixtureRelationSnapshot(client: Client, expected: Map<string, string[]>) {
  const { rows } = await client.query<{
    name: string; parent: string; is_index: boolean; mode: string; granted: boolean;
  }>(`SELECT c.relname AS name, coalesce(heap.relname, c.relname) AS parent,
            i.indexrelid IS NOT NULL AS is_index, l.mode, l.granted
      FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      LEFT JOIN pg_index i ON i.indexrelid = c.oid
      LEFT JOIN pg_class heap ON heap.oid = i.indrelid
      WHERE l.pid = pg_backend_pid() AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
  for (const row of rows) {
    const held = expected.get(row.parent);
    const logicalMode = held?.find(mode => mode !== 'ShareUpdateExclusiveLock' && mode !== 'ShareRowExclusiveLock');
    const limit = logicalMode ? catalogModes.indexOf(logicalMode) : catalogModes.indexOf('RowShareLock');
    const actual = catalogModes.indexOf(row.mode);
    if (!row.granted || !held || actual < 0 || (actual > limit && !held.includes(row.mode))) {
      throw new Error(`Unaccounted B2 fixture lock ${row.name} (${row.mode})`);
    }
    if (row.is_index && actual > catalogModes.indexOf('RowExclusiveLock')) {
      throw new Error(`Unexpected B2 fixture index lock ${row.name} (${row.mode})`);
    }
  }
  for (const [name, modes] of expected) {
    for (const mode of modes) {
      if (!rows.some(row => row.name === name && row.mode === mode && row.granted)) {
        throw new Error(`Missing preflight lock ${name} (${mode})`);
      }
    }
  }
}

export async function beginFixtureWriters(client: Client, writers: readonly FixtureWriter[]) {
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await client.query("SET LOCAL lock_timeout = '2s'");
    const locks = await preflightFixtureWriters(client, writers);
    await verifyFixtureRelationSnapshot(client, locks);
    return locks;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function withFixtureWriters<T>(
  client: Client, writers: readonly FixtureWriter[], write: () => Promise<T>,
): Promise<T> {
  const locks = await beginFixtureWriters(client, writers);
  try {
    const result = await write();
    await verifyFixtureRelationSnapshot(client, locks);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
