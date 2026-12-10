import type { Collection } from 'mongodb';
import { describe, expect, it } from 'vitest';
import type { ProcessingStateDocument } from '../src/db/documents.js';
import { ProcessingStateRepository } from '../src/ordering/processing-state.repository.js';
import { FakeCollection, createFakeSession, expectSessionScoped } from './helpers/fake-mongo.js';

/**
 * M4 §5 — the persistent lease and cursor primitives against scripted
 * driver doubles: verifies the exact atomic guards MongoDB receives
 * ($or/$lt lease acquisition, owner-guarded release, CAS cursor advance).
 * End-to-end cross-worker behaviour needs a replica set and is NOT claimed
 * by this file (see the M4 report).
 */

const SESSION = 'S-M4-01';

function asCollection(fake: FakeCollection): Collection<ProcessingStateDocument> {
  return fake as unknown as Collection<ProcessingStateDocument>;
}

function repoWith(fake: FakeCollection): ProcessingStateRepository {
  return new ProcessingStateRepository(asCollection(fake));
}

describe('ProcessingStateRepository', () => {
  it('getOrCreate creates the cursor document (next_seq = 1) without a caller _id', async () => {
    const fake = new FakeCollection();
    fake.script('findOne', null); // not there yet
    const repo = repoWith(fake);

    const state = await repo.getOrCreate(SESSION);

    const document = fake.lastCallTo('insertOne')?.args[0] as Record<string, unknown>;
    expect(document['_id']).toBeUndefined();
    expect(document).toMatchObject({
      session_id: SESSION,
      next_seq: 1,
      gap_started_at: null,
      lease_owner: null,
      lease_expires_at: null,
    });
    expect(state.next_seq).toBe(1);
  });

  it('getOrCreate tolerates a concurrent creator (unique session_id index)', async () => {
    const fake = new FakeCollection();
    fake.script('findOne', null, { _id: 'winner', session_id: SESSION, next_seq: 1 }); // insert lost, then read the winner
    fake.script('insertOne', { code: 11000, codeName: 'DuplicateKey', keyPattern: { session_id: 1 } });
    const repo = repoWith(fake);

    const state = await repo.getOrCreate(SESSION);

    expect(state._id).toBe('winner');
    expect(fake.callsTo('insertOne')).toHaveLength(1);
  });

  it('tryAcquireLease succeeds only when free, expired, or already mine', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = repoWith(fake);
    const tx = createFakeSession();

    const acquired = await repo.tryAcquireLease(SESSION, 'worker-a', 2000, { session: tx });

    expect(acquired).toBe(true);
    const call = fake.lastCallTo('updateOne');
    expectSessionScoped(call, SESSION);
    const filter = call?.args[0] as { $or: Array<Record<string, unknown>> };
    expect(filter.$or).toHaveLength(3);
    expect(filter.$or[0]).toEqual({ lease_expires_at: null }); // free
    expect(filter.$or[1]).toEqual({ lease_expires_at: { $lt: expect.any(Date) } }); // expired
    expect(filter.$or[2]).toEqual({ lease_owner: 'worker-a' }); // re-entrant
    const update = call?.args[1] as { $set: Record<string, unknown> };
    expect(update.$set['lease_owner']).toBe('worker-a');
    expect(update.$set['lease_expires_at']).toBeInstanceOf(Date);
    expect((call?.args[2] as { session?: unknown }).session).toBe(tx); // joins transactions like M3 repos

    // matchedCount 0 = someone else holds a live lease.
    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    expect(await repo.tryAcquireLease(SESSION, 'worker-b', 2000)).toBe(false);
  });

  it('renewLease and releaseLease are guarded by the owning lease owner', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = repoWith(fake);

    expect(await repo.renewLease(SESSION, 'worker-a', 2000)).toBe(true);
    expect((fake.lastCallTo('updateOne')?.args[0] as Record<string, unknown>)['lease_owner']).toBe('worker-a');

    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    expect(await repo.releaseLease(SESSION, 'worker-a')).toBe(true);
    const release = fake.lastCallTo('updateOne');
    expect(release?.args[0]).toMatchObject({ session_id: SESSION, lease_owner: 'worker-a' });
    expect((release?.args[1] as { $set: Record<string, unknown> }).$set).toMatchObject({
      lease_owner: null,
      lease_expires_at: null,
    });

    // A late release from a worker whose lease was stolen matches nothing.
    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    expect(await repo.releaseLease(SESSION, 'stale-worker')).toBe(false);
  });

  it('markGapStarted starts the clock once, on the current cursor seq', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = repoWith(fake);

    expect(await repo.markGapStarted(SESSION, 4)).toBe(true);
    const call = fake.lastCallTo('updateOne');
    expect(call?.args[0]).toMatchObject({ session_id: SESSION, next_seq: 4, gap_started_at: null });
    expect((call?.args[1] as { $set: Record<string, unknown> }).$set['gap_started_at']).toBeInstanceOf(Date);

    // First notice wins: a second starter matches nothing (clock not reset).
    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    expect(await repo.markGapStarted(SESSION, 4)).toBe(false);
  });

  it('advanceCursor is a compare-and-swap on the expected seq', async () => {
    const fake = new FakeCollection();
    fake.script('updateOne', { matchedCount: 1, modifiedCount: 1, upsertedId: null });
    const repo = repoWith(fake);

    expect(await repo.advanceCursor(SESSION, 4, 5)).toBe(true);
    const call = fake.lastCallTo('updateOne');
    expect(call?.args[0]).toMatchObject({ session_id: SESSION, next_seq: 4 });
    expect((call?.args[1] as { $set: Record<string, unknown> }).$set).toMatchObject({
      next_seq: 5,
      gap_started_at: null,
    });

    // The cursor already moved elsewhere → CAS fails, no silent skip.
    fake.script('updateOne', { matchedCount: 0, modifiedCount: 0, upsertedId: null });
    expect(await repo.advanceCursor(SESSION, 4, 5)).toBe(false);
  });
});
