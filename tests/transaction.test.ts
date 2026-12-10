import { afterEach, describe, expect, it } from 'vitest';
import { runInTransaction, supportsTransactions, withTransaction } from '../src/db/transaction.js';
import { FakeDb, createFakeMongoClient, createFakeSession, seedMongoCache } from './helpers/fake-mongo.js';

describe('transaction support (M3 §6)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('commits: runs the work on a started session and returns its result', async () => {
    const { client, session } = createFakeMongoClient(new FakeDb());

    const result = await runInTransaction(client as never, async (transactionSession) => {
      expect(transactionSession).toBe(session);
      return 42;
    });

    expect(result).toBe(42);
    expect(session.transactionRuns).toBe(1);
    expect(session.ended).toBe(true); // session always returned to the pool
  });

  it('rolls back: a throwing work callback propagates and still ends the session', async () => {
    const { client, session } = createFakeMongoClient(new FakeDb());
    const failure = new Error('write conflict');

    await expect(
      runInTransaction(client as never, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(session.ended).toBe(true);
  });

  it('withTransaction uses the shared connection pool from config/mongodb.ts', async () => {
    const { client, session } = createFakeMongoClient(new FakeDb());
    cleanups.push(seedMongoCache(client));

    const seen = await withTransaction(async (transactionSession) => {
      expect(transactionSession).toBe(session);
      return 'committed';
    });

    expect(seen).toBe('committed');
    expect(session.transactionRuns).toBe(1);
    expect(session.ended).toBe(true);
  });

  it('never falls back to non-atomic writes when the topology refuses transactions', async () => {
    const standalone = Object.assign(
      new Error('Transaction numbers are only allowed on a replica set'),
      { code: 20 },
    );
    const { client, session } = createFakeMongoClient(new FakeDb(), createFakeSession({
      withTransaction: async () => {
        throw standalone;
      },
    }));
    cleanups.push(seedMongoCache(client));

    // The error surfaces untouched: callers must fix the topology, not accept
    // a silently non-atomic sequence of writes.
    await expect(withTransaction(async () => 'never')).rejects.toBe(standalone);
    expect(session.ended).toBe(true);
  });

  it('supportsTransactions detects replica sets, mongos and standalone servers', async () => {
    const replicaSet = new FakeDb();
    replicaSet.scriptHello({ setName: 'rs0', ismaster: true });
    expect(await supportsTransactions(replicaSet as never)).toBe(true);

    const sharded = new FakeDb();
    sharded.scriptHello({ msg: 'isdbgrid', ismaster: true });
    expect(await supportsTransactions(sharded as never)).toBe(true);

    const standalone = new FakeDb();
    standalone.scriptHello({ ismaster: true, setName: undefined });
    expect(await supportsTransactions(standalone as never)).toBe(false);

    const unreachable = new FakeDb();
    unreachable.scriptHello(new Error('no connection'));
    expect(await supportsTransactions(unreachable as never)).toBe(false);
  });
});
