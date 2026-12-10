import { ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import type {
  AccountDocument,
  EventDocument,
  LedgerEntryDocument,
  SessionDocument,
  SessionRuleset,
} from '../../src/db/documents.js';
import {
  createAccountPreflight,
  createDecisionProcessor,
  type DecisionProcessorRepositories,
} from '../../src/decision/processor.js';
import type { HistoryRepository } from '../../src/history/history.repository.js';
import type { NightEvent } from '../../src/validators/event.schemas.js';

const transfer: Extract<NightEvent, { type: 'TRANSFER' }> = {
  session_id: 'S-processor',
  seq: 2,
  type: 'TRANSFER',
  ts: '2026-12-10T23:30:00+06:00',
  received_at: '2026-12-10T23:30:00+06:00',
  customer: {
    id: 'C-1',
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 100,
    last_active_days: 1,
    avg_monthly_out: 20_000,
    home_geo: 'Dhaka',
  },
  account_id: 'A-1',
  amount: 1_000,
  rail: 'NPSB',
  device_id: 'D-1',
  geo: 'Dhaka',
  counterparty: {
    account_id: 'X-1',
    bank: 'Bank',
    name: 'Payee',
    first_seen: null,
  },
};

function rules(text: string): SessionRuleset {
  return {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [{ id: 'R-1', priority: 1, enabled: true, text }],
  };
}

function setup(
  ruleset: SessionRuleset,
  options: { capacity?: number; capacityAvailable?: boolean } = {},
) {
  const timestamp = new Date('2026-12-10T17:30:00Z');
  const session: SessionDocument = {
    _id: new ObjectId(),
    session_id: transfer.session_id,
    config: {
      night_start: timestamp,
      night_end: new Date(timestamp.getTime() + 6 * 60 * 60 * 1000),
      hold_capacity_per_hour: options.capacity ?? 2,
      gap_timeout_ms: 1500,
    },
    rules: ruleset,
    ended_at: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
  const account: AccountDocument = {
    _id: new ObjectId(),
    session_id: transfer.session_id,
    account_id: 'A-1',
    customer_id: 'C-1',
    opening_balance: 10_000,
    balance: 10_000,
    frozen: false,
    created_at: timestamp,
    updated_at: timestamp,
  };
  let balance = account.balance;
  let storedEvent: EventDocument | null = null;
  const responseWrites: EventDocument[] = [];
  const holdCapacity = vi.fn(
    async (_sessionId: string, _hourKey: string, capacity: number) =>
      capacity > 0 && (options.capacityAvailable ?? true),
  );
  const holdInsert = vi.fn(async () => ({
    _id: new ObjectId(),
    session_id: transfer.session_id,
    ref_seq: transfer.seq,
    account_id: transfer.account_id,
    amount: transfer.amount,
    status: 'OPEN' as const,
    opened_at: timestamp,
    resolved_at: null,
    resolved_by_seq: null,
    created_at: timestamp,
    updated_at: timestamp,
  }));
  const ledgerInsert = vi.fn(async (input: Omit<LedgerEntryDocument, '_id' | 'created_at'>) => ({
    _id: new ObjectId(),
    ...input,
    created_at: timestamp,
  }));
  const repositories: DecisionProcessorRepositories = {
    sessions: {
      findBySessionId: async () => session,
      updateRules: async () => true,
      markEnded: async () => true,
    },
    accounts: {
      exists: async (_sessionId, accountId) => accountId === account.account_id,
      findByAccountId: async () => ({ ...account, balance }),
      adjustBalance: async (_sessionId, _accountId, delta) => {
        balance += delta;
        return { ...account, balance };
      },
      conditionalUpdate: async (_sessionId, _accountId, _condition, update) => {
        balance += update.$inc?.balance ?? 0;
        return { ...account, balance };
      },
      setFrozen: async () => true,
    },
    events: {
      findBySeq: async () => storedEvent,
      recordAnswer: async (_sessionId, seq, status, response) => {
        const document: EventDocument = {
          _id: new ObjectId(),
          session_id: transfer.session_id,
          seq,
          type: transfer.type,
          ts: new Date(transfer.ts),
          payload: transfer,
          response,
          response_status: status,
          created_at: timestamp,
          updated_at: timestamp,
        };
        storedEvent = document;
        responseWrites.push(document);
        return document;
      },
    },
    holds: {
      insert: holdInsert,
      findOpen: async () => null,
      compareAndResolve: async () => null,
    },
    counterparties: { markConfirmedFraud: async () => true },
    holdUsage: { tryConsumeCapacity: holdCapacity },
    ledgerEntries: { insert: ledgerInsert },
  };
  const history = {
    findProcessedBefore: async () => [],
  } satisfies Pick<HistoryRepository, 'findProcessedBefore'>;
  const transaction = vi.fn(async <T>(
    work: (options: Record<string, never>) => Promise<T>,
  ) => work({}));
  const processor = createDecisionProcessor({
    repositories,
    history,
    transaction,
  });

  return {
    processor,
    session,
    repositories,
    holdCapacity,
    holdInsert,
    ledgerInsert,
    responseWrites,
    get balance() {
      return balance;
    },
    transaction,
  };
}

describe('M8 decision processor', () => {
  it('converts an over-capacity HOLD to APPROVE while retaining the matched rule', async () => {
    const harness = setup(
      rules('If the amount is at least 1 Taka, hold it for the analysts as an account takeover, and keep checking the rest.'),
      { capacity: 0 },
    );

    const result = await harness.processor(transfer, { session: harness.session });

    expect(result).toEqual({
      status: 200,
      body: expect.objectContaining({
        decision: 'APPROVE',
        reason_codes: ['HOLD_CAPACITY_EXCEEDED'],
        matched_rules: ['R-1'],
        balance_after: 9_000,
      }),
    });
    expect(harness.holdCapacity).toHaveBeenCalledWith(
      transfer.session_id,
      '2026-12-10T23',
      0,
      {},
    );
    expect(harness.holdInsert).not.toHaveBeenCalled();
    expect(harness.balance).toBe(9_000);
    expect(harness.responseWrites).toHaveLength(1);
    expect(harness.transaction).toHaveBeenCalledOnce();
  });

  it('reserves the available balance and creates a hold for a capacity-approved HOLD', async () => {
    const harness = setup(
      rules('If the amount is at least 1 Taka, hold it for the analysts as an account takeover, and keep checking the rest.'),
    );

    const result = await harness.processor(transfer, { session: harness.session });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      decision: 'HOLD',
      reason_codes: ['ACCOUNT_TAKEOVER'],
      matched_rules: ['R-1'],
      balance_after: 9_000,
    });
    expect(harness.holdInsert).toHaveBeenCalledOnce();
    expect(harness.balance).toBe(9_000);

    const duplicate = await harness.processor(transfer, { session: harness.session });
    expect(duplicate).toEqual(result);
    expect(harness.balance).toBe(9_000);
    expect(harness.holdInsert).toHaveBeenCalledOnce();
    expect(harness.ledgerInsert).toHaveBeenCalledOnce();
    expect(harness.responseWrites).toHaveLength(1);
  });

  it('rejects unknown sender and INTERNAL recipient accounts before persistence', async () => {
    const repositories = {
      accounts: {
        exists: async (_sessionId: string, accountId: string) => accountId === 'A-1',
      },
    };
    const preflight = createAccountPreflight(repositories);

    const session = setup(rules('Approve everything not otherwise matched.')).session;
    await expect(preflight(transfer, { session })).resolves.toBeNull();
    await expect(
      preflight(
        { ...transfer, account_id: 'A-unknown' },
        { session },
      ),
    ).resolves.toEqual({ status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
    await expect(
      preflight(
        {
          ...transfer,
          rail: 'INTERNAL',
          counterparty: { ...transfer.counterparty, account_id: 'A-unknown' },
        },
        { session },
      ),
    ).resolves.toEqual({ status: 400, body: { error: 'UNKNOWN_ACCOUNT' } });
  });
});
