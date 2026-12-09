import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrokerCredentialStatus,
  TradingAccountStatus,
} from '@prisma/client';

const mocks = vi.hoisted(() => ({
  tradingAccountFindUnique: vi.fn(),
  tradingAccountCredentialUpdate: vi.fn(),
  tradingAccountUpdate: vi.fn(),
  tradingAccountCredentialUpdateMany: vi.fn(),
  systemEventCreate: vi.fn(),
  transaction: vi.fn(),
  getNormalizedAccount: vi.fn(),
  getTradingAccountForAdmin: vi.fn(),
  invalidateLiveWriteApprovals: vi.fn(),
  disarmLiveEntries: vi.fn(),
}));

vi.mock('../db/prisma.js', () => ({
  prisma: {
    tradingAccount: {
      findUnique: mocks.tradingAccountFindUnique,
      update: mocks.tradingAccountUpdate,
    },
    tradingAccountCredential: {
      update: mocks.tradingAccountCredentialUpdate,
      updateMany: mocks.tradingAccountCredentialUpdateMany,
    },
    systemEvent: {
      create: mocks.systemEventCreate,
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock('./account.service.js', () => ({
  getNormalizedAccount: mocks.getNormalizedAccount,
}));

vi.mock('./trading-account.service.js', () => ({
  getTradingAccountForAdmin: mocks.getTradingAccountForAdmin,
}));
vi.mock('./live-write-approval.service.js', () => ({
  invalidateLiveWriteApprovals: mocks.invalidateLiveWriteApprovals,
}));
vi.mock('./live-entry-arming.service.js', () => ({
  disarmLiveEntries: mocks.disarmLiveEntries,
}));

import { verifyTradingAccountCredential } from './trading-account-credential-verification.service.js';

describe('trading account credential verification service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tradingAccountFindUnique.mockResolvedValue({
      id: 1,
      status: TradingAccountStatus.NEEDS_CREDENTIALS,
      tradingEnabled: false,
      killSwitchEnabled: true,
      credential: {
        id: 10,
        status: BrokerCredentialStatus.NEEDS_VERIFICATION,
        keyFingerprint: 'sha256:fingerprint',
        revokedAt: null,
        updatedAt: new Date('2026-07-24T00:00:00.000Z'),
      },
    });
    mocks.getNormalizedAccount.mockResolvedValue({
      broker: 'alpaca',
      mode: 'paper',
      status: 'ACTIVE',
      currency: 'USD',
      accountNumber: 'PA123456789',
      cash: 1000,
      buyingPower: 2000,
      equity: 3000,
      portfolioValue: 3000,
      lastEquity: 2900,
      longMarketValue: null,
      shortMarketValue: null,
      dayPnL: 100,
      dayPnLPct: 0.034,
      tradingBlocked: false,
    });
    mocks.getTradingAccountForAdmin.mockResolvedValue({ id: 1 });
    mocks.systemEventCreate.mockResolvedValue({ id: 100 });
    mocks.transaction.mockImplementation(
      (operation: (tx: unknown) => Promise<unknown>) =>
        operation({
          tradingAccount: {
            findUnique: mocks.tradingAccountFindUnique,
            update: mocks.tradingAccountUpdate,
          },
          tradingAccountCredential: {
            update: mocks.tradingAccountCredentialUpdate,
          },
          systemEvent: {
            create: mocks.systemEventCreate,
          },
        })
    );
  });

  it('marks credentials active and syncs broker account metadata on success', async () => {
    await expect(verifyTradingAccountCredential(1, 7)).resolves.toEqual({
      ok: true,
      account: { id: 1 },
    });

    expect(mocks.getNormalizedAccount).toHaveBeenCalledWith(
      1,
      'manual_admin_action',
      {
        credentialStatuses: [
          BrokerCredentialStatus.NEEDS_VERIFICATION,
          BrokerCredentialStatus.INVALID,
          BrokerCredentialStatus.ACTIVE,
        ],
      }
    );
    expect(mocks.tradingAccountCredentialUpdate).toHaveBeenCalledWith({
      where: { id: 10 },
      data: expect.objectContaining({
        status: BrokerCredentialStatus.ACTIVE,
        lastFailedAt: null,
        revokedAt: null,
      }),
    });
    expect(mocks.tradingAccountUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({
        status: TradingAccountStatus.PAUSED,
        tradingEnabled: false,
        killSwitchEnabled: true,
        brokerAccountId: 'PA123456789',
        brokerAccountNumberMasked: '****6789',
        brokerAccountStatus: 'ACTIVE',
        lastCash: 1000,
        lastBuyingPower: 2000,
        lastEquity: 3000,
        lastPortfolioValue: 3000,
        tradingBlocked: false,
        baseCurrency: 'USD',
      }),
    });
    expect(mocks.systemEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'trading_account.credential_verified',
        actorUserId: 7,
        tradingAccountId: 1,
      }),
    });
  });

  it('preserves ACTIVE entry-disarmed posture on successful Live re-verification', async () => {
    mocks.tradingAccountFindUnique.mockResolvedValue({
      id: 1,
      status: TradingAccountStatus.ACTIVE,
      tradingEnabled: false,
      killSwitchEnabled: true,
      credential: {
        id: 10,
        status: BrokerCredentialStatus.ACTIVE,
        keyFingerprint: 'sha256:fingerprint',
        revokedAt: null,
        updatedAt: new Date('2026-07-24T00:00:00.000Z'),
      },
    });

    await verifyTradingAccountCredential(1, 7);

    expect(mocks.disarmLiveEntries).not.toHaveBeenCalled();
    expect(mocks.tradingAccountUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({
        status: TradingAccountStatus.ACTIVE,
        tradingEnabled: false,
        killSwitchEnabled: true,
      }),
    });
    expect(mocks.invalidateLiveWriteApprovals).toHaveBeenCalled();
  });

  it('writes the same verification instant twice at T and a distinct instant at T+1 ms', async () => {
    const verifiedAt = new Date('2026-12-04T00:00:00.000Z');
    mocks.tradingAccountFindUnique.mockResolvedValue({
      id: 1,
      status: TradingAccountStatus.PAUSED,
      tradingEnabled: false,
      killSwitchEnabled: true,
      credential: {
        id: 10,
        status: BrokerCredentialStatus.ACTIVE,
        keyFingerprint: 'sha256:fingerprint',
        revokedAt: null,
        updatedAt: verifiedAt,
        verifiedAt,
      },
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(verifiedAt);
    try {
      await expect(verifyTradingAccountCredential(1, 7)).resolves.toMatchObject({ ok: true });
      await expect(verifyTradingAccountCredential(1, 7)).resolves.toMatchObject({ ok: true });
      const sameInstantWrite = {
        where: { id: 10 },
        data: { status: BrokerCredentialStatus.ACTIVE, verifiedAt, lastFailedAt: null, revokedAt: null },
      };
      expect(mocks.tradingAccountCredentialUpdate).toHaveBeenNthCalledWith(1, sameInstantWrite);
      expect(mocks.tradingAccountCredentialUpdate).toHaveBeenNthCalledWith(2, sameInstantWrite);

      const newerInstant = new Date(verifiedAt.getTime() + 1);
      vi.setSystemTime(newerInstant);
      await expect(verifyTradingAccountCredential(1, 7)).resolves.toMatchObject({ ok: true });
      expect(mocks.tradingAccountCredentialUpdate).toHaveBeenNthCalledWith(3, {
        ...sameInstantWrite,
        data: { ...sameInstantWrite.data, verifiedAt: newerInstant },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks credentials invalid and keeps trading disabled on verification failure', async () => {
    mocks.getNormalizedAccount.mockRejectedValue(new Error('401 secret rejected'));
    mocks.getTradingAccountForAdmin.mockResolvedValue({ id: 1, status: 'ERROR' });

    await expect(verifyTradingAccountCredential(1, 7)).resolves.toEqual({
      ok: false,
      message:
        'Broker credential verification failed. Check the submitted Alpaca credentials and account environment.',
      account: { id: 1, status: 'ERROR' },
    });

    expect(mocks.tradingAccountCredentialUpdate).toHaveBeenCalledWith({
      where: { id: 10 },
      data: expect.objectContaining({
        status: BrokerCredentialStatus.INVALID,
      }),
    });
    expect(mocks.tradingAccountUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: {
        status: TradingAccountStatus.ERROR,
        tradingEnabled: false,
        killSwitchEnabled: true,
      },
    });
    expect(mocks.systemEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'trading_account.credential_verification_failed',
        actorUserId: 7,
        tradingAccountId: 1,
      }),
    });
  });

  it('returns null when the trading account is missing', async () => {
    mocks.tradingAccountFindUnique.mockResolvedValue(null);

    await expect(verifyTradingAccountCredential(404)).resolves.toBeNull();
    expect(mocks.getNormalizedAccount).not.toHaveBeenCalled();
  });

  it('returns a safe failure when no credential exists', async () => {
    mocks.tradingAccountFindUnique.mockResolvedValue({
      id: 1,
      status: TradingAccountStatus.ACTIVE,
      tradingEnabled: true,
      killSwitchEnabled: false,
      credential: null,
    });
    mocks.getTradingAccountForAdmin.mockResolvedValue({ id: 1 });

    await expect(verifyTradingAccountCredential(1)).resolves.toEqual({
      ok: false,
      message: 'Trading account does not have a credential to verify.',
      account: { id: 1 },
    });
    expect(mocks.getNormalizedAccount).not.toHaveBeenCalled();
  });
});
