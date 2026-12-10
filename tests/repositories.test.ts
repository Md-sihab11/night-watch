import type { Collection } from 'mongodb';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AccountDocument,
  CounterpartyDocument,
  EventDocument,
  HoldDocument,
  HoldUsageDocument,
  LedgerEntryDocument,
  SessionDocument,
  SessionStartEvent,
} from '../src/db/documents.js';
import { DuplicateKeyError } from '../src/db/errors.js';
import { AccountRepository } from '../src/repositories/account.repository.js';
import { CounterpartyRepository } from '../src/repositories/counterparty.repository.js';
import { EventRepository } from '../src/repositories/event.repository.js';
import { HoldRepository } from '../src/repositories/hold.repository.js';
import { HoldUsageRepository, dhakaHourKey } from '../src/repositories/hold-usage.repository.js';
import { LedgerRepository } from '../src/repositories/ledger.repository.js';
import { SessionRepository } from '../src/repositories/session.repository.js';
import { initializeSession } from '../src/repositories/session-init.js';
import type { NightEvent } from '../src/validators/event.schemas.js';
import {
  FakeCollection,
  FakeDb,
  createFakeMongoClient,
  createFakeSession,
  expectSessionScoped,
} from './helpers/fake-mongo.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SESSION = 'S-014';
const OTHER_SESSION = 'S-015';
const DUP_ERROR = { code: 11000, codeName: 'DuplicateKey', keyPattern: { session_id: 1, seq: 1 } };

function asCollection<T>(fake: FakeCollection): Collection<T> {
  return fake as unknown as Collection<T>;
}

const NIGHT_EVENT: NightEvent = {
  session_id: SESSION,
  seq: 7,
  type: 'SESSION_END',
  ts: '2026-12-10T23:30:00+06:00',
  received_at: '2026-12-10T23:30:00+06:00',
};

const SESSION_CONFIG: SessionStartEvent['config'] = {
  night_start: '2026-12-10T22:30:00+06:00',
  night_end: '2026-12-11T04:00:00+06:00',
  hold_capacity_per_hour: 5,
  gap_timeout_ms: 1500,
  accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance: 80000 }],
  rules: {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: [{ id: 'R-ATO-02', priority: 10, enabled: true, text: 'Decline it as an account takeover.' }],
  },
};

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

describe('SessionRepository', () => {
  it('creates a session with Dates, ended_at null and no caller-supplied _id', async () => {
    const fake = new FakeCollection();
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));

    const created = await repo.create({
      session_id: SESSION,
      config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 5, gap_timeout_ms: 1500 },
      rules: SESSION_CONFIG.rules,
    });

    const document = fake.lastCallTo('insertOne')?.args[0] as Record<string, unknown>;
    expect(document['_id']).toBeUndefined();
    expect(document['session_id']).toBe(SESSION);
    expect(document['ended_at']).toBeNull();
    expect(document['created_at']).toBeInstanceOf(Date);
    expect(document['updated_at']).toBeInstanceOf(Date);
    expect(created['_id']).toBe('generated-S-014');
  });

  it('translates duplicate session keys into DuplicateKeyError', async () => {
    const fake = new FakeCollection();
    fake.script('insertOne', { ...DUP_ERROR, message: 'E11000' });
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));

    await expect(
      repo.create({ session_id: SESSION, config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 5, gap_timeout_ms: 1500 }, rules: SESSION_CONFIG.rules }),
    ).rejects.toBeInstanceOf(DuplicateKeyError);
  });

  it('rethrows non-duplicate errors untouched', async () => {
    const fake = new FakeCollection();
    const failure = new Error('connection lost');
    fake.script('insertOne', failure);
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));

    await expect(
      repo.create({ session_id: SESSION, config: { night_start: new Date(0), night_end: new Date(1), hold_capacity_per_hour: 5, gap_timeout_ms: 1500 }, rules: SESSION_CONFIG.rules }),
    ).rejects.toBe(failure);
  });

  it('scopes findBySessionId and exists to one session and forwards the tx session', async () => {
    const fake = new FakeCollection();
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));
    const tx = createFakeSession();

    await repo.findBySessionId(SESSION, { session: tx });
    await repo.exists(SESSION);

    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);
    const txCall = fake.callsTo('findOne')[0];
    expect((txCall.args[1] as { session?: unknown }).session).toBe(tx);
    expect((fake.lastCallTo('findOne')?.args[1] as { projection?: unknown }).projection).toEqual({ _id: 1 });
    // A different night never widens the filter.
    await repo.findBySessionId(OTHER_SESSION);
    expectSessionScoped(fake.lastCallTo('findOne'), OTHER_SESSION);
  });

  it('markEnded only flips ended_at while it is still null (atomic guard)', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));

    const ok = await repo.markEnded(SESSION, new Date(42));

    expect(ok).toBe(true);
    const call = fake.lastCallTo('updateOne');
    expectSessionScoped(call, SESSION);
    expect((call?.args[0] as Record<string, unknown>)['ended_at']).toBeNull();
    const update = call?.args[1] as { $set: Record<string, unknown> };
    expect(update.$set['ended_at']).toEqual(new Date(42));
  });

  it('updateRules replaces the ruleset in one $set', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));

    const rules = { ...SESSION_CONFIG.rules, version: 'R-2' };
    const ok = await repo.updateRules(SESSION, rules);

    expect(ok).toBe(true);
    const call = fake.lastCallTo('updateOne');
    expectSessionScoped(call, SESSION);
    expect((call?.args[1] as { $set: Record<string, unknown> }).$set['rules']).toEqual(rules);
  });

  it('conditionalUpdate merges the guard with session scoping and stamps updated_at', async () => {
    const fake = new FakeCollection();
    fake.script('findOneAndUpdate', { _id: 'x', session_id: SESSION, ended_at: new Date(9) });
    const repo = new SessionRepository(asCollection<SessionDocument>(fake));

    const updated = await repo.conditionalUpdate(SESSION, { ended_at: null }, { $set: { ended_at: new Date(9) } });

    const call = fake.lastCallTo('findOneAndUpdate');
    const filter = call?.args[0] as Record<string, unknown>;
    expect(filter).toMatchObject({ session_id: SESSION, ended_at: null });
    const update = call?.args[1] as { $set: Record<string, unknown> };
    expect(update.$set['updated_at']).toBeInstanceOf(Date);
    expect(updated?.session_id).toBe(SESSION);
    expect((call?.args[2] as { returnDocument?: string }).returnDocument).toBe('after');
  });
});

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

describe('AccountRepository', () => {
  it('seeds initial accounts with opening balance and frozen = false (PS §7.7/§10.5)', async () => {
    const fake = new FakeCollection();
    const repo = new AccountRepository(asCollection<AccountDocument>(fake));

    await repo.insertInitialAccounts(SESSION, [
      { account_id: 'A-113', customer_id: 'C-113', opening_balance: 80000 },
      { account_id: 'A-114', customer_id: 'C-114', opening_balance: 0 },
    ]);

    const documents = fake.lastCallTo('insertMany')?.args[0] as Array<Record<string, unknown>>;
    expect(documents).toHaveLength(2);
    expect(documents[0]).toMatchObject({
      session_id: SESSION,
      account_id: 'A-113',
      customer_id: 'C-113',
      opening_balance: 80000,
      balance: 80000,
      frozen: false,
    });
    expect(documents[1]).toMatchObject({ account_id: 'A-114', balance: 0 });
    expect(documents[0]?.['created_at']).toBeInstanceOf(Date);
  });

  it('reports a repeated account seed as DuplicateKeyError', async () => {
    const fake = new FakeCollection();
    fake.script('insertMany', { ...DUP_ERROR, keyPattern: { session_id: 1, account_id: 1 } });
    const repo = new AccountRepository(asCollection<AccountDocument>(fake));

    await expect(
      repo.insertInitialAccounts(SESSION, [{ account_id: 'A-113', customer_id: 'C-113', opening_balance: 80000 }]),
    ).rejects.toBeInstanceOf(DuplicateKeyError);
  });

  it('never lets one session read another session\'s account', async () => {
    const fake = new FakeCollection();
    const repo = new AccountRepository(asCollection<AccountDocument>(fake));

    await repo.findByAccountId(SESSION, 'A-113');
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);
    expect((fake.lastCallTo('findOne')?.args[0] as Record<string, unknown>)['account_id']).toBe('A-113');

    await repo.findByAccountId(OTHER_SESSION, 'A-113');
    expectSessionScoped(fake.lastCallTo('findOne'), OTHER_SESSION);

    await repo.exists(OTHER_SESSION, 'A-113');
    expectSessionScoped(fake.lastCallTo('findOne'), OTHER_SESSION);

    await repo.findAllBySession(OTHER_SESSION);
    expectSessionScoped(fake.lastCallTo('find'), OTHER_SESSION);
  });

  it('adjustBalance moves money with one atomic $inc (never a read-modify-write)', async () => {
    const fake = new FakeCollection();
    fake.script('findOneAndUpdate', { _id: 'x', session_id: SESSION, account_id: 'A-113', balance: 79000 });
    const repo = new AccountRepository(asCollection<AccountDocument>(fake));

    const updated = await repo.adjustBalance(SESSION, 'A-113', -1000);

    const call = fake.lastCallTo('findOneAndUpdate');
    expectSessionScoped(call, SESSION);
    const update = call?.args[1] as Record<string, unknown>;
    expect(update['$inc']).toEqual({ balance: -1000 });
    expect(update['$set']).toBeDefined();
    expect((update['$set'] as Record<string, unknown>)['balance']).toBeUndefined(); // balance only via $inc
    expect(updated?.balance).toBe(79000);
  });

  it('conditionalUpdate keeps the caller\'s guard inside the scoped filter', async () => {
    const fake = new FakeCollection();
    const repo = new AccountRepository(asCollection<AccountDocument>(fake));

    await repo.conditionalUpdate(SESSION, 'A-113', { balance: { $gte: 500 }, frozen: false }, { $inc: { balance: -500 } });

    const call = fake.lastCallTo('findOneAndUpdate');
    expect(call?.args[0]).toMatchObject({
      session_id: SESSION,
      account_id: 'A-113',
      balance: { $gte: 500 },
      frozen: false,
    });
    expect((call?.args[1] as Record<string, unknown>)['$inc']).toEqual({ balance: -500 });

    fake.script('findOneAndUpdate', null);
    const failed = await repo.conditionalUpdate(SESSION, 'A-113', { balance: { $gte: 500 } }, { $inc: { balance: -500 } });
    expect(failed).toBeNull(); // guard failed or account missing — caller must not proceed
  });

  it('setFrozen is idempotent: only an unfrozen account flips', async () => {
    const fake = new FakeCollection();
    const repo = new AccountRepository(asCollection<AccountDocument>(fake));

    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    expect(await repo.setFrozen(SESSION, 'A-113')).toBe(true);
    expectSessionScoped(fake.lastCallTo('updateOne'), SESSION);
    expect((fake.lastCallTo('updateOne')?.args[0] as Record<string, unknown>)['frozen']).toBe(false);

    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    expect(await repo.setFrozen(SESSION, 'A-113')).toBe(false); // already frozen — no error
  });
});

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

describe('EventRepository', () => {
  it('stores a validated event with a parsed ts and response = null', async () => {
    const fake = new FakeCollection();
    const repo = new EventRepository(asCollection<EventDocument>(fake));

    await repo.insert(NIGHT_EVENT);

    const document = fake.lastCallTo('insertOne')?.args[0] as Record<string, unknown>;
    expect(document).toMatchObject({ session_id: SESSION, seq: 7, type: 'SESSION_END', response: null });
    expect(document['ts']).toBeInstanceOf(Date);
    expect((document['ts'] as Date).toISOString()).toBe('2026-12-10T17:30:00.000Z');
    expect(document['payload']).toEqual(NIGHT_EVENT);
    expect(document['created_at']).toBeInstanceOf(Date);
  });

  it('translates a repeated seq into DuplicateKeyError (PS §6 identity)', async () => {
    const fake = new FakeCollection();
    fake.script('insertOne', DUP_ERROR);
    const repo = new EventRepository(asCollection<EventDocument>(fake));

    await expect(repo.insert(NIGHT_EVENT)).rejects.toBeInstanceOf(DuplicateKeyError);
  });

  it('scopes seq lookups to the session', async () => {
    const fake = new FakeCollection();
    const repo = new EventRepository(asCollection<EventDocument>(fake));

    await repo.findBySeq(SESSION, 7);
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);
    expect((fake.lastCallTo('findOne')?.args[0] as Record<string, unknown>)['seq']).toBe(7);

    await repo.exists(OTHER_SESSION, 7);
    expectSessionScoped(fake.lastCallTo('findOne'), OTHER_SESSION);
  });

  it('recordResponse is guarded by response: null so it stores exactly once', async () => {
    const fake = new FakeCollection();
    const repo = new EventRepository(asCollection<EventDocument>(fake));

    const response = {
      decision: 'ACK' as const,
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
    };
    fake.script('findOneAndUpdate', { _id: 'x', session_id: SESSION, seq: 7, response });
    const stored = await repo.recordResponse(SESSION, 7, response);

    const call = fake.lastCallTo('findOneAndUpdate');
    expect(call?.args[0]).toMatchObject({ session_id: SESSION, seq: 7, response: null });
    expect((call?.args[1] as { $set: Record<string, unknown> }).$set['response']).toEqual(response);
    expect(stored?.response).toEqual(response);

    fake.script('findOneAndUpdate', null);
    const again = await repo.recordResponse(SESSION, 7, response);
    expect(again).toBeNull(); // already answered — caller replays the stored response
  });
});

// ---------------------------------------------------------------------------
// holds
// ---------------------------------------------------------------------------

describe('HoldRepository', () => {
  it('opens a hold as OPEN with no resolution', async () => {
    const fake = new FakeCollection();
    const repo = new HoldRepository(asCollection<HoldDocument>(fake));

    await repo.insert({ session_id: SESSION, ref_seq: 6, account_id: 'A-113', amount: 15000 });

    const document = fake.lastCallTo('insertOne')?.args[0] as Record<string, unknown>;
    expect(document).toMatchObject({
      session_id: SESSION,
      ref_seq: 6,
      account_id: 'A-113',
      amount: 15000,
      status: 'OPEN',
      resolved_at: null,
      resolved_by_seq: null,
    });
    expect(document['opened_at']).toBeInstanceOf(Date);
  });

  it('translates a repeated ref_seq into DuplicateKeyError', async () => {
    const fake = new FakeCollection();
    fake.script('insertOne', { ...DUP_ERROR, keyPattern: { session_id: 1, ref_seq: 1 } });
    const repo = new HoldRepository(asCollection<HoldDocument>(fake));

    await expect(repo.insert({ session_id: SESSION, ref_seq: 6, account_id: 'A-113', amount: 1 })).rejects.toBeInstanceOf(
      DuplicateKeyError,
    );
  });

  it('scopes holds by session and only finds OPEN ones for resolution', async () => {
    const fake = new FakeCollection();
    const repo = new HoldRepository(asCollection<HoldDocument>(fake));

    await repo.findByRefSeq(SESSION, 6);
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);

    await repo.findOpen(OTHER_SESSION, 6);
    const openCall = fake.lastCallTo('findOne');
    expectSessionScoped(openCall, OTHER_SESSION);
    expect((openCall?.args[0] as Record<string, unknown>)['status']).toBe('OPEN');

    await repo.exists(SESSION, 6);
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);
  });

  it('compareAndResolve only flips an OPEN hold — exactly-once (PS §10.4)', async () => {
    const fake = new FakeCollection();
    const repo = new HoldRepository(asCollection<HoldDocument>(fake));

    fake.script('findOneAndUpdate', { _id: 'h', session_id: SESSION, ref_seq: 6, status: 'CAPTURED' });
    const resolved = await repo.compareAndResolve(SESSION, 6, 'CAPTURED', 9, new Date(1000));

    const call = fake.lastCallTo('findOneAndUpdate');
    expect(call?.args[0]).toMatchObject({ session_id: SESSION, ref_seq: 6, status: 'OPEN' });
    const update = call?.args[1] as { $set: Record<string, unknown> };
    expect(update.$set).toMatchObject({ status: 'CAPTURED', resolved_by_seq: 9, resolved_at: new Date(1000) });
    expect(resolved?.status).toBe('CAPTURED');

    fake.script('findOneAndUpdate', null);
    const repeated = await repo.compareAndResolve(SESSION, 6, 'RELEASED', 10, new Date(2000));
    expect(repeated).toBeNull(); // already resolved — a repeated verdict changes nothing
  });
});

// ---------------------------------------------------------------------------
// counterparties
// ---------------------------------------------------------------------------

describe('CounterpartyRepository', () => {
  it('looks payees up strictly inside one session', async () => {
    const fake = new FakeCollection();
    const repo = new CounterpartyRepository(asCollection<CounterpartyDocument>(fake));

    await repo.findByPayee(SESSION, 'X-771');
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);
    expect((fake.lastCallTo('findOne')?.args[0] as Record<string, unknown>)['payee_account_id']).toBe('X-771');

    await repo.isConfirmedFraud(OTHER_SESSION, 'X-771');
    const fraudCall = fake.lastCallTo('findOne');
    expectSessionScoped(fraudCall, OTHER_SESSION);
    expect((fraudCall?.args[0] as Record<string, unknown>)['confirmed_fraud']).toBe(true);
  });

  it('markConfirmedFraud updates an existing payee document in one atomic call', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = new CounterpartyRepository(asCollection<CounterpartyDocument>(fake));

    const marked = await repo.markConfirmedFraud(SESSION, 'X-771');

    expect(marked).toBe(true);
    expect(fake.callsTo('updateOne')).toHaveLength(1);
    expect(fake.callsTo('insertOne')).toHaveLength(0);
    const call = fake.lastCallTo('updateOne');
    expectSessionScoped(call, SESSION);
    expect((call?.args[1] as { $set: Record<string, unknown> }).$set['confirmed_fraud']).toBe(true);
  });

  it('markConfirmedFraud inserts the first record and treats a concurrent duplicate as success', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    const repo = new CounterpartyRepository(asCollection<CounterpartyDocument>(fake));

    expect(await repo.markConfirmedFraud(SESSION, 'X-771')).toBe(true);
    const inserted = fake.lastCallTo('insertOne')?.args[0] as Record<string, unknown>;
    expect(inserted).toMatchObject({ session_id: SESSION, payee_account_id: 'X-771', confirmed_fraud: true });

    // Second scenario: another request inserted it first → duplicate key → success.
    const racing = new FakeCollection();
    racing.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    racing.script('insertOne', { code: 11000, codeName: 'DuplicateKey', keyPattern: { session_id: 1, payee_account_id: 1 } });
    const racingRepo = new CounterpartyRepository(asCollection<CounterpartyDocument>(racing));
    expect(await racingRepo.markConfirmedFraud(SESSION, 'X-771')).toBe(true);
  });

  it('markConfirmedFraud rethrows non-duplicate insert failures', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    const failure = new Error('write concern lost');
    fake.script('insertOne', failure);
    const repo = new CounterpartyRepository(asCollection<CounterpartyDocument>(fake));

    await expect(repo.markConfirmedFraud(SESSION, 'X-771')).rejects.toBe(failure);
  });
});

// ---------------------------------------------------------------------------
// hold_usage
// ---------------------------------------------------------------------------

describe('HoldUsageRepository', () => {
  it('derives the Dhaka hour key from a wire timestamp', () => {
    expect(dhakaHourKey('2026-12-10T23:20:00+06:00')).toBe('2026-12-10T23');
    expect(dhakaHourKey('2026-12-11T00:00:00+06:00')).toBe('2026-12-11T00');
    expect(() => dhakaHourKey('not-a-timestamp')).toThrow();
    expect(() => dhakaHourKey('2026-12-10 23:20:00+06:00')).toThrow();
  });

  it('scopes usage reads to the session', async () => {
    const fake = new FakeCollection();
    const repo = new HoldUsageRepository(asCollection<HoldUsageDocument>(fake));

    await repo.getUsage(SESSION, '2026-12-10T23');
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);

    await repo.findBySession(OTHER_SESSION);
    expectSessionScoped(fake.lastCallTo('find'), OTHER_SESSION);
  });

  it('consumes capacity with one guarded $inc and never exceeds it', async () => {
    const fake = new FakeCollection();
    const repo = new HoldUsageRepository(asCollection<HoldUsageDocument>(fake));

    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    expect(await repo.tryConsumeCapacity(SESSION, '2026-12-10T23', 5)).toBe(true);

    const call = fake.lastCallTo('updateOne');
    expectSessionScoped(call, SESSION);
    expect(call?.args[0]).toMatchObject({ hour_key: '2026-12-10T23', used: { $lt: 5 } });
    expect((call?.args[1] as Record<string, unknown>)['$inc']).toEqual({ used: 1 });
    expect((call?.args[2] as { upsert?: boolean }).upsert).toBeUndefined(); // first attempt is not an upsert
  });

  it('creates the hour document on first use of the hour', async () => {
    const fake = new FakeCollection();
    const repo = new HoldUsageRepository(asCollection<HoldUsageDocument>(fake));

    fake.script('updateOne',
      { matchedCount: 0, modifiedCount: 0, upsertedId: null }, // no document yet
      { matchedCount: 1, modifiedCount: 1, upsertedId: 'new-hour' }, // upsert inserted it
    );
    expect(await repo.tryConsumeCapacity(SESSION, '2026-12-10T23', 5)).toBe(true);

    const upsertCall = fake.callsTo('updateOne')[1];
    expect((upsertCall.args[2] as { upsert?: boolean }).upsert).toBe(true);
    const update = upsertCall.args[1] as Record<string, unknown>;
    expect(update['$setOnInsert']).toBeDefined(); // created_at only on insert
  });

  it('reports a full hour as false after the upsert hits the unique index', async () => {
    const fake = new FakeCollection();
    const repo = new HoldUsageRepository(asCollection<HoldUsageDocument>(fake));

    fake.script('updateOne',
      { matchedCount: 0, modifiedCount: 0, upsertedId: null }, // guard failed: hour is full
      { code: 11000, codeName: 'DuplicateKey', keyPattern: { session_id: 1, hour_key: 1 } }, // upsert attempted insert
      { matchedCount: 0, modifiedCount: 0, upsertedId: null }, // definitive re-check
    );
    expect(await repo.tryConsumeCapacity(SESSION, '2026-12-10T23', 5)).toBe(false);
    expect(fake.callsTo('updateOne')).toHaveLength(3);
  });

  it('resolves a concurrent insert race without losing the reservation', async () => {
    const fake = new FakeCollection();
    const repo = new HoldUsageRepository(asCollection<HoldUsageDocument>(fake));

    fake.script('updateOne',
      { matchedCount: 0, modifiedCount: 0, upsertedId: null },
      { code: 11000, codeName: 'DuplicateKey', keyPattern: { session_id: 1, hour_key: 1 } },
      { matchedCount: 1, modifiedCount: 1, upsertedId: null }, // the retry found room
    );
    expect(await repo.tryConsumeCapacity(SESSION, '2026-12-10T23', 5)).toBe(true);
  });

  it('answers capacity <= 0 without touching the database', async () => {
    const fake = new FakeCollection();
    const repo = new HoldUsageRepository(asCollection<HoldUsageDocument>(fake));

    expect(await repo.tryConsumeCapacity(SESSION, '2026-12-10T23', 0)).toBe(false);
    expect(await repo.tryConsumeCapacity(SESSION, '2026-12-10T23', -3)).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// ledger_entries
// ---------------------------------------------------------------------------

describe('LedgerRepository', () => {
  const ENTRY = {
    session_id: SESSION,
    seq: 6,
    account_id: 'A-113',
    kind: 'DEBIT' as const,
    amount: 15000,
    balance_after: 65000,
  };

  it('appends an immutable entry with created_at only', async () => {
    const fake = new FakeCollection();
    const repo = new LedgerRepository(asCollection<LedgerEntryDocument>(fake));

    const stored = await repo.insert(ENTRY);

    const document = fake.lastCallTo('insertOne')?.args[0] as Record<string, unknown>;
    expect(document).toMatchObject(ENTRY);
    expect(document['created_at']).toBeInstanceOf(Date);
    expect(document['updated_at']).toBeUndefined(); // append-only history
    expect(stored['created_at']).toBeInstanceOf(Date);
  });

  it('rejects double-recording the same movement via DuplicateKeyError', async () => {
    const fake = new FakeCollection();
    fake.script('insertOne', { ...DUP_ERROR, keyPattern: { session_id: 1, seq: 1, account_id: 1, kind: 1 } });
    const repo = new LedgerRepository(asCollection<LedgerEntryDocument>(fake));

    await expect(repo.insert(ENTRY)).rejects.toBeInstanceOf(DuplicateKeyError);
  });

  it('insertMany stamps every entry and fails as a whole on duplicates', async () => {
    const fake = new FakeCollection();
    fake.script('insertMany', { ...DUP_ERROR, keyPattern: { session_id: 1, seq: 1, account_id: 1, kind: 1 } });
    const repo = new LedgerRepository(asCollection<LedgerEntryDocument>(fake));

    await expect(
      repo.insertMany([ENTRY, { ...ENTRY, account_id: 'A-200', kind: 'CREDIT' }]),
    ).rejects.toBeInstanceOf(DuplicateKeyError);

    const documents = fake.lastCallTo('insertMany')?.args[0] as Array<Record<string, unknown>>;
    expect(documents).toHaveLength(2);
    expect(documents.every((document) => document['created_at'] instanceof Date)).toBe(true);
  });

  it('scopes history queries by session, seq and account', async () => {
    const fake = new FakeCollection();
    const repo = new LedgerRepository(asCollection<LedgerEntryDocument>(fake));

    await repo.findBySeq(SESSION, 6);
    expectSessionScoped(fake.lastCallTo('find'), SESSION);

    await repo.findByAccount(OTHER_SESSION, 'A-113', 50);
    const accountCall = fake.lastCallTo('find');
    expectSessionScoped(accountCall, OTHER_SESSION);
    expect((accountCall?.args[0] as Record<string, unknown>)['account_id']).toBe('A-113');

    const sortCall = fake.lastCallTo('cursor.sort');
    expect(sortCall?.args[0]).toEqual({ seq: 1 });
    expect(fake.lastCallTo('cursor.limit')?.args[0]).toBe(50);

    await repo.existsForSeq(SESSION, 6);
    expectSessionScoped(fake.lastCallTo('findOne'), SESSION);
  });
});

// ---------------------------------------------------------------------------
// SESSION_START initialization (M3 §4)
// ---------------------------------------------------------------------------

describe('initializeSession', () => {
  const restore: Array<() => void> = [];

  afterEach(() => {
    while (restore.length > 0) restore.pop()?.();
  });

  it('creates the night and its accounts in ONE transaction, every op on the tx session', async () => {
    const fakeDb = new FakeDb();
    const { client, session } = createFakeMongoClient(fakeDb);
    fakeDb.collection('accounts').scriptFind([
      { _id: 'a1', session_id: SESSION, account_id: 'A-113', customer_id: 'C-113', opening_balance: 80000, balance: 80000, frozen: false },
    ]);

    const result = await initializeSession(
      { session_id: SESSION, config: SESSION_CONFIG },
      { client: client as never, dbName: 'night_watch_test' },
    );

    expect(session.transactionRuns).toBe(1);
    expect(session.ended).toBe(true);

    // Session document: wire timestamps became Dates, accounts excluded.
    const sessionCall = fakeDb.collection('sessions').lastCallTo('insertOne');
    const sessionDocument = sessionCall?.args[0] as Record<string, unknown>;
    expect(sessionDocument).toMatchObject({ session_id: SESSION, ended_at: null });
    const config = sessionDocument['config'] as Record<string, unknown>;
    expect(config['night_start']).toEqual(new Date('2026-12-10T22:30:00+06:00'));
    expect(config['night_end']).toEqual(new Date('2026-12-11T04:00:00+06:00'));
    expect(config['hold_capacity_per_hour']).toBe(5);
    expect(config['accounts']).toBeUndefined(); // accounts live in their own collection
    expect(sessionDocument['rules']).toEqual(SESSION_CONFIG.rules);

    // Initial accounts: one document per config.accounts row, opening balance.
    const accountsCall = fakeDb.collection('accounts').lastCallTo('insertMany');
    const seeds = accountsCall?.args[0] as Array<Record<string, unknown>>;
    expect(seeds).toHaveLength(1);
    expect(seeds[0]).toMatchObject({
      session_id: SESSION,
      account_id: 'A-113',
      customer_id: 'C-113',
      opening_balance: 80000,
      balance: 80000,
      frozen: false,
    });

    // Every driver call inside the transaction carries the same ClientSession.
    for (const name of ['sessions', 'accounts']) {
      for (const call of fakeDb.collection(name).calls) {
        if (call.method.startsWith('cursor.')) continue;
        const options = call.args[call.args.length - 1] as { session?: unknown } | undefined;
        expect(options?.session, `${name}.${call.method} must run on the transaction session`).toBe(session);
      }
    }

    expect(result.session.session_id).toBe(SESSION);
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]?.opening_balance).toBe(80000);
  });

  it('propagates a duplicate SESSION_START and still ends the session', async () => {
    const fakeDb = new FakeDb();
    const { client, session } = createFakeMongoClient(fakeDb);
    fakeDb.collection('sessions').script('insertOne', { code: 11000, codeName: 'DuplicateKey', keyPattern: { session_id: 1 } });

    await expect(
      initializeSession({ session_id: SESSION, config: SESSION_CONFIG }, { client: client as never, dbName: 'night_watch_test' }),
    ).rejects.toBeInstanceOf(DuplicateKeyError);

    expect(session.ended).toBe(true); // transaction session cleaned up
    // No accounts were written for a night that already exists.
    expect(fakeDb.collection('accounts').callsTo('insertMany')).toHaveLength(0);
  });

  it('propagates transaction failures without falling back to plain writes', async () => {
    const fakeDb = new FakeDb();
    const standalone = new Error('Transaction numbers are only allowed on a replica set');
    const failingSession = createFakeSession({
      withTransaction: async () => {
        throw standalone;
      },
    });
    const { client } = createFakeMongoClient(fakeDb, failingSession);

    await expect(
      initializeSession({ session_id: SESSION, config: SESSION_CONFIG }, { client: client as never, dbName: 'night_watch_test' }),
    ).rejects.toBe(standalone);

    expect(failingSession.ended).toBe(true);
    expect(fakeDb.collection('sessions').calls).toHaveLength(0); // nothing written outside the transaction
    expect(fakeDb.collection('accounts').calls).toHaveLength(0);
  });

  it('is usable for two nights side by side (session isolation at creation)', async () => {
    const fakeDb = new FakeDb();
    const { client } = createFakeMongoClient(fakeDb);
    fakeDb.collection('accounts').scriptFind([], []);

    const first = await initializeSession(
      { session_id: SESSION, config: SESSION_CONFIG },
      { client: client as never, dbName: 'night_watch_test' },
    );
    const second = await initializeSession(
      { session_id: OTHER_SESSION, config: SESSION_CONFIG },
      { client: client as never, dbName: 'night_watch_test' },
    );

    const sessionDocs = fakeDb.collection('sessions').callsTo('insertOne').map((call) => call.args[0] as Record<string, unknown>);
    expect(sessionDocs.map((document) => document['session_id'])).toEqual([SESSION, OTHER_SESSION]);
    expect(first.session.session_id).toBe(SESSION);
    expect(second.session.session_id).toBe(OTHER_SESSION);
  });
});
