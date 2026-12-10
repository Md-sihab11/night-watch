import type { Db } from 'mongodb';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COLLECTIONS } from '../../src/db/collections.js';
import { DuplicateKeyError } from '../../src/db/errors.js';
import { ALL_INDEX_SPECS, ensureIndexes } from '../../src/db/indexes.js';
import { runInTransaction, supportsTransactions } from '../../src/db/transaction.js';
import { AccountRepository } from '../../src/repositories/account.repository.js';
import { CounterpartyRepository } from '../../src/repositories/counterparty.repository.js';
import { EventRepository } from '../../src/repositories/event.repository.js';
import { HoldRepository } from '../../src/repositories/hold.repository.js';
import { HoldUsageRepository } from '../../src/repositories/hold-usage.repository.js';
import { LedgerRepository } from '../../src/repositories/ledger.repository.js';
import { SessionRepository } from '../../src/repositories/session.repository.js';
import { initializeSession } from '../../src/repositories/session-init.js';
import type { NightEvent } from '../../src/validators/event.schemas.js';

/**
 * Optional live-database integration tests (M3 §8).
 *
 * These run only when MONGODB_TEST_URI points at a disposable database —
 * a local replica set (`mongod --replSet rs0`) or a MongoDB Atlas test
 * cluster. Without the variable the whole suite is skipped (visible in the
 * test output); it never requires a production database.
 *
 *   MONGODB_TEST_URI="mongodb://127.0.0.1:27017" npm run test:integration
 *   MONGODB_TEST_URI="mongodb+srv://…" MONGODB_TEST_DB_NAME=night_watch_test npm test
 *
 * Safety: the target database is dropped before and after the run, and
 * well-known development/production names are refused outright.
 */

const TEST_URI = process.env['MONGODB_TEST_URI'];
const TEST_DB = process.env['MONGODB_TEST_DB_NAME'] ?? 'night_watch_test';
const FORBIDDEN_DB_NAMES = new Set(['night_watch', 'admin', 'local', 'config', 'test']);

const SESSION = 'S-IT-01';
const OTHER_SESSION = 'S-IT-02';

const NIGHT_EVENT: NightEvent = {
  session_id: SESSION,
  seq: 7,
  type: 'SESSION_END',
  ts: '2026-12-10T23:30:00+06:00',
  received_at: '2026-12-10T23:30:00+06:00',
};

const SESSION_CONFIG = {
  night_start: '2026-12-10T22:30:00+06:00',
  night_end: '2026-12-11T04:00:00+06:00',
  hold_capacity_per_hour: 5,
  gap_timeout_ms: 1500,
  accounts: [
    { account_id: 'A-113', customer_id: 'C-113', balance: 80000 },
    { account_id: 'A-114', customer_id: 'C-114', balance: 0 },
  ],
  rules: {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [{ id: 'R-ATO-02', priority: 10, enabled: true, text: 'Decline it as an account takeover.' }],
  },
} as const;

const describeLive = describe.skipIf(TEST_URI === undefined || TEST_URI === '');

describeLive('live MongoDB integration (MONGODB_TEST_URI)', () => {
  let client: MongoClient;
  let db: Db;
  let replicaSet = false;

  beforeAll(async () => {
    if (TEST_URI === undefined) throw new Error('MONGODB_TEST_URI is not set');
    if (FORBIDDEN_DB_NAMES.has(TEST_DB)) {
      throw new Error(
        `Refusing to run integration tests against "${TEST_DB}" — use MONGODB_TEST_DB_NAME=night_watch_test`,
      );
    }
    client = new MongoClient(TEST_URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(TEST_DB);
    await db.dropDatabase();
    await ensureIndexes(db);
    replicaSet = await supportsTransactions(db);
  }, 20_000);

  afterAll(async () => {
    if (db !== undefined) await db.dropDatabase();
    if (client !== undefined) await client.close();
  }, 20_000);

  it('creates every declared index with its unique flag', async () => {
    for (const { collection, spec } of ALL_INDEX_SPECS) {
      const indexes = await db.collection(collection).indexes();
      const match = indexes.find((index) => index.name === spec.name);
      expect(match, `${collection}/${spec.name}`).toBeDefined();
      expect(Boolean(match?.unique)).toBe(spec.unique);
    }
  });

  describe('sessions', () => {
    it('enforces one document per session_id and round-trips it', async () => {
      const sessions = new SessionRepository(db.collection(COLLECTIONS.sessions));
      const rules = SESSION_CONFIG.rules as never;

      const created = await sessions.create({
        session_id: SESSION,
        config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 5, gap_timeout_ms: 1500 },
        rules,
      });
      expect(created.session_id).toBe(SESSION);
      await expect(
        sessions.create({
          session_id: SESSION,
          config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 5, gap_timeout_ms: 1500 },
          rules,
        }),
      ).rejects.toBeInstanceOf(DuplicateKeyError);

      const found = await sessions.findBySessionId(SESSION);
      expect(found?.session_id).toBe(SESSION);
      expect(await sessions.exists(SESSION)).toBe(true);
      expect(await sessions.exists(OTHER_SESSION)).toBe(false);
    });

    it('applies markEnded exactly once via its null guard', async () => {
      const sessions = new SessionRepository(db.collection(COLLECTIONS.sessions));
      expect(await sessions.markEnded(SESSION, new Date(1000))).toBe(true);
      expect(await sessions.markEnded(SESSION, new Date(2000))).toBe(false);
      const found = await sessions.findBySessionId(SESSION);
      expect(found?.ended_at).toEqual(new Date(1000));
    });
  });

  describe('accounts and session isolation', () => {
    it('round-trips accounts and never leaks them into another session', async () => {
      const accounts = new AccountRepository(db.collection(COLLECTIONS.accounts));
      await accounts.insertInitialAccounts(
        SESSION,
        SESSION_CONFIG.accounts.map((account) => ({
          account_id: account.account_id,
          customer_id: account.customer_id,
          opening_balance: account.balance,
        })),
      );
      await expect(
        accounts.insertInitialAccounts(SESSION, [{ account_id: 'A-113', customer_id: 'C-113', opening_balance: 1 }]),
      ).rejects.toBeInstanceOf(DuplicateKeyError);

      const found = await accounts.findByAccountId(SESSION, 'A-113');
      expect(found?.balance).toBe(80000);
      expect(found?.frozen).toBe(false);

      // Same account id, different night: nothing to see.
      expect(await accounts.findByAccountId(OTHER_SESSION, 'A-113')).toBeNull();
      expect(await accounts.exists(OTHER_SESSION, 'A-113')).toBe(false);
      expect(await accounts.findAllBySession(OTHER_SESSION)).toHaveLength(0);
      expect(await accounts.findAllBySession(SESSION)).toHaveLength(2);
    });

    it('updates balances atomically with guards that fail closed', async () => {
      const accounts = new AccountRepository(db.collection(COLLECTIONS.accounts));

      const debited = await accounts.adjustBalance(SESSION, 'A-113', -30000);
      expect(debited?.balance).toBe(50000);

      // Guard holds: balance below the required amount → no change.
      const guarded = await accounts.conditionalUpdate(
        SESSION,
        'A-113',
        { balance: { $gte: 100000 } },
        { $inc: { balance: -100000 } },
      );
      expect(guarded).toBeNull();
      const unchanged = await accounts.findByAccountId(SESSION, 'A-113');
      expect(unchanged?.balance).toBe(50000);

      // Guard passes: exactly one decrement applied.
      const allowed = await accounts.conditionalUpdate(
        SESSION,
        'A-113',
        { balance: { $gte: 40000 } },
        { $inc: { balance: -10000 } },
      );
      expect(allowed?.balance).toBe(40000);

      expect(await accounts.setFrozen(SESSION, 'A-113')).toBe(true);
      expect(await accounts.setFrozen(SESSION, 'A-113')).toBe(false); // idempotent
      expect((await accounts.findByAccountId(SESSION, 'A-113'))?.frozen).toBe(true);

      // Isolation: another night cannot move this night's money.
      expect(await accounts.adjustBalance(OTHER_SESSION, 'A-113', -1)).toBeNull();
    });
  });

  describe('events', () => {
    it('stores by (session_id, seq), rejects duplicates, stores responses once', async () => {
      const events = new EventRepository(db.collection(COLLECTIONS.events));

      const stored = await events.insert(NIGHT_EVENT);
      expect(stored.seq).toBe(7);
      await expect(events.insert(NIGHT_EVENT)).rejects.toBeInstanceOf(DuplicateKeyError);

      expect(await events.findBySeq(SESSION, 7)).not.toBeNull();
      expect(await events.findBySeq(OTHER_SESSION, 7)).toBeNull();
      expect(await events.exists(OTHER_SESSION, 7)).toBe(false);

      const response = { decision: 'ACK' as const, reason_codes: ['NONE'], matched_rules: [], actions: [] };
      const first = await events.recordResponse(SESSION, 7, response);
      expect(first?.response).toEqual(response);

      const replay = await events.recordResponse(SESSION, 7, { ...response, decision: 'HOLD' });
      expect(replay).toBeNull(); // exactly-once: the stored answer never changes
      expect((await events.findBySeq(SESSION, 7))?.response).toEqual(response);

      // Another night's same seq does not exist yet.
      expect(await events.recordResponse(OTHER_SESSION, 7, response)).toBeNull();
    });
  });

  describe('holds', () => {
    it('keeps one OPEN hold per ref_seq and resolves it exactly once', async () => {
      const holds = new HoldRepository(db.collection(COLLECTIONS.holds));

      const hold = await holds.insert({ session_id: SESSION, ref_seq: 6, account_id: 'A-113', amount: 15000 });
      expect(hold.status).toBe('OPEN');
      await expect(
        holds.insert({ session_id: SESSION, ref_seq: 6, account_id: 'A-113', amount: 15000 }),
      ).rejects.toBeInstanceOf(DuplicateKeyError);

      expect(await holds.findOpen(SESSION, 6)).not.toBeNull();
      expect(await holds.findByRefSeq(OTHER_SESSION, 6)).toBeNull();

      const resolved = await holds.compareAndResolve(SESSION, 6, 'CAPTURED', 9, new Date(1000));
      expect(resolved?.status).toBe('CAPTURED');
      expect(resolved?.resolved_by_seq).toBe(9);

      const repeated = await holds.compareAndResolve(SESSION, 6, 'RELEASED', 10, new Date(2000));
      expect(repeated).toBeNull(); // a repeated verdict changes nothing (PS §10.4)
      expect((await holds.findByRefSeq(SESSION, 6))?.resolved_by_seq).toBe(9);
    });
  });

  describe('counterparties', () => {
    it('marks confirmed_fraud idempotently, per session', async () => {
      const counterparties = new CounterpartyRepository(db.collection(COLLECTIONS.counterparties));

      expect(await counterparties.isConfirmedFraud(SESSION, 'X-771')).toBe(false);
      expect(await counterparties.markConfirmedFraud(SESSION, 'X-771')).toBe(true);
      expect(await counterparties.markConfirmedFraud(SESSION, 'X-771')).toBe(true); // repeated verdict

      const record = await counterparties.findByPayee(SESSION, 'X-771');
      expect(record?.confirmed_fraud).toBe(true);

      // Another night has its own payee state.
      expect(await counterparties.isConfirmedFraud(OTHER_SESSION, 'X-771')).toBe(false);
      expect(await counterparties.findByPayee(OTHER_SESSION, 'X-771')).toBeNull();
    });
  });

  describe('hold_usage', () => {
    it('consumes hourly capacity up to the limit and isolates nights', async () => {
      const usage = new HoldUsageRepository(db.collection(COLLECTIONS.holdUsage));
      const hour = '2026-12-10T23';

      expect(await usage.tryConsumeCapacity(SESSION, hour, 2)).toBe(true);
      expect(await usage.tryConsumeCapacity(SESSION, hour, 2)).toBe(true);
      expect(await usage.tryConsumeCapacity(SESSION, hour, 2)).toBe(false); // hour is full
      expect(await usage.tryConsumeCapacity(SESSION, hour, 0)).toBe(false);

      const record = await usage.getUsage(SESSION, hour);
      expect(record?.used).toBe(2);

      // Independent night: its own counter starts from zero.
      expect(await usage.tryConsumeCapacity(OTHER_SESSION, hour, 2)).toBe(true);
      expect((await usage.getUsage(OTHER_SESSION, hour))?.used).toBe(1);
      expect((await usage.getUsage(SESSION, hour))?.used).toBe(2);
    });
  });

  describe('ledger_entries', () => {
    it('records each movement once and reads history in event order', async () => {
      const ledger = new LedgerRepository(db.collection(COLLECTIONS.ledgerEntries));

      const debit = {
        session_id: SESSION,
        seq: 6,
        account_id: 'A-113',
        kind: 'DEBIT' as const,
        amount: 15000,
        balance_after: 65000,
      };
      await ledger.insert(debit);
      await expect(ledger.insert(debit)).rejects.toBeInstanceOf(DuplicateKeyError);

      await ledger.insertMany([
        { session_id: SESSION, seq: 8, account_id: 'A-113', kind: 'DEBIT', amount: 5000, balance_after: 60000 },
        { session_id: SESSION, seq: 8, account_id: 'A-200', kind: 'CREDIT', amount: 5000, balance_after: 5000 },
      ]);

      expect(await ledger.findBySeq(SESSION, 6)).toHaveLength(1);
      expect(await ledger.findBySeq(SESSION, 8)).toHaveLength(2);
      expect(await ledger.findBySeq(OTHER_SESSION, 6)).toHaveLength(0);

      const history = await ledger.findByAccount(SESSION, 'A-113');
      expect(history.map((entry) => entry.seq)).toEqual([6, 8]);
      expect(await ledger.existsForSeq(SESSION, 8)).toBe(true);
      expect(await ledger.existsForSeq(OTHER_SESSION, 8)).toBe(false);
    });
  });

  describe('SESSION_START initialization', () => {
    it('creates the night and its accounts atomically', async () => {
      const result = await initializeSession(
        { session_id: OTHER_SESSION, config: SESSION_CONFIG as never },
        { client, dbName: TEST_DB },
      );

      expect(result.session.session_id).toBe(OTHER_SESSION);
      expect(result.session.config.night_start).toEqual(new Date('2026-12-10T22:30:00+06:00'));
      expect(result.accounts).toHaveLength(2);
      expect(result.accounts.map((account) => account.account_id).sort()).toEqual(['A-113', 'A-114']);
      expect(result.accounts.every((account) => account.opening_balance === account.balance)).toBe(true);
    });
  });

  describe.runIf(replicaSet)('transactions (replica set detected)', () => {
    it('commits multi-document work', async () => {
      const outcome = await runInTransaction(client, async (session) => {
        const sessions = new SessionRepository(db.collection(COLLECTIONS.sessions));
        await sessions.create(
          {
            session_id: 'S-TX-COMMIT',
            config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 1, gap_timeout_ms: 1 },
            rules: SESSION_CONFIG.rules as never,
          },
          { session },
        );
        return 'committed';
      });
      expect(outcome).toBe('committed');
      expect(await db.collection(COLLECTIONS.sessions).findOne({ session_id: 'S-TX-COMMIT' })).not.toBeNull();
    });

    it('rolls back every write when the work callback throws', async () => {
      await expect(
        runInTransaction(client, async (session) => {
          const sessions = new SessionRepository(db.collection(COLLECTIONS.sessions));
          await sessions.create(
            {
              session_id: 'S-TX-ROLLBACK',
              config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 1, gap_timeout_ms: 1 },
              rules: SESSION_CONFIG.rules as never,
            },
            { session },
          );
          throw new Error('abort on purpose');
        }),
      ).rejects.toThrow('abort on purpose');

      expect(await db.collection(COLLECTIONS.sessions).findOne({ session_id: 'S-TX-ROLLBACK' })).toBeNull();
    });

    it('aborts a duplicate SESSION_START without leaving its accounts behind', async () => {
      await expect(
        initializeSession({ session_id: OTHER_SESSION, config: SESSION_CONFIG as never }, { client, dbName: TEST_DB }),
      ).rejects.toBeInstanceOf(DuplicateKeyError);

      const leaked = await db
        .collection(COLLECTIONS.accounts)
        .countDocuments({ session_id: OTHER_SESSION, account_id: 'A-999' });
      expect(leaked).toBe(0);
      // The original night is untouched.
      expect(await db.collection(COLLECTIONS.accounts).countDocuments({ session_id: OTHER_SESSION })).toBe(2);
    });
  });

  describe.runIf(!replicaSet)('standalone topology', () => {
    it('reports that transactions are unavailable (suite ran without them)', async () => {
      expect(await supportsTransactions(db)).toBe(false);
    });
  });
});
