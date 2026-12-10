import { afterEach, describe, expect, it } from 'vitest';
import { getDb } from '../src/config/mongodb.js';
import { COLLECTIONS } from '../src/db/collections.js';
import { ALL_INDEX_SPECS, INDEX_SPECS, ensureIndexes } from '../src/db/indexes.js';
import { initializeDatabase, resetDatabaseInitialization } from '../src/db/initialize.js';
import { getRepositories, resetRepositories } from '../src/repositories/index.js';
import { FakeDb, createFakeMongoClient, seedMongoCache } from './helpers/fake-mongo.js';

// ---------------------------------------------------------------------------
// Index definitions (M3 §2)
// ---------------------------------------------------------------------------

describe('index definitions', () => {
  it('covers exactly the collections of the night (7 M3 + processing_states from M4)', () => {
    expect(Object.keys(INDEX_SPECS).sort()).toEqual(
      [
        COLLECTIONS.accounts,
        COLLECTIONS.counterparties,
        COLLECTIONS.events,
        COLLECTIONS.holds,
        COLLECTIONS.holdUsage,
        COLLECTIONS.ledgerEntries,
        COLLECTIONS.processingStates,
        COLLECTIONS.sessions,
      ].sort(),
    );
  });

  it('enforces every required compound unique identity', () => {
    const uniques = Object.fromEntries(
      Object.entries(INDEX_SPECS).map(([collection, specs]) => [
        collection,
        specs.filter((spec) => spec.unique).map((spec) => Object.keys(spec.key).join(',')),
      ]),
    );

    expect(uniques[COLLECTIONS.sessions]).toEqual(['session_id']);
    expect(uniques[COLLECTIONS.accounts]).toEqual(['session_id,account_id']);
    expect(uniques[COLLECTIONS.events]).toContain('session_id,seq');
    expect(uniques[COLLECTIONS.holds]).toEqual(['session_id,ref_seq']);
    expect(uniques[COLLECTIONS.counterparties]).toEqual(['session_id,payee_account_id']);
    expect(uniques[COLLECTIONS.holdUsage]).toEqual(['session_id,hour_key']);
    expect(uniques[COLLECTIONS.ledgerEntries]).toEqual(['session_id,seq,account_id,kind']);
  });

  it('creates no speculative index: only the verified events (session_id, ts) is secondary', () => {
    const secondary = ALL_INDEX_SPECS.filter(({ spec }) => !spec.unique);
    expect(secondary).toHaveLength(1);
    expect(secondary[0]?.collection).toBe(COLLECTIONS.events);
    expect(Object.keys(secondary[0]?.spec.key ?? {})).toEqual(['session_id', 'ts']);
    // Every spec documents its official justification.
    expect(ALL_INDEX_SPECS.every(({ spec }) => spec.rationale.length > 0)).toBe(true);
    expect(ALL_INDEX_SPECS.every(({ spec }) => spec.name.length > 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Idempotent initialization (M3 §7)
// ---------------------------------------------------------------------------

describe('database initialization', () => {
  const cleanups: Array<() => void> = [];

  function useFakeDatabase(): FakeDb {
    const fakeDb = new FakeDb();
    const { client } = createFakeMongoClient(fakeDb);
    cleanups.push(seedMongoCache(client));
    return fakeDb;
  }

  afterEach(() => {
    resetDatabaseInitialization();
    resetRepositories();
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('ensureIndexes creates every index once with name and unique flag', async () => {
    const fakeDb = new FakeDb();
    await ensureIndexes(fakeDb as never);

    const totalCreated = Object.values(COLLECTIONS).reduce(
      (count, name) => count + fakeDb.collection(name).callsTo('createIndex').length,
      0,
    );
    expect(totalCreated).toBe(ALL_INDEX_SPECS.length);

    for (const { collection, spec } of ALL_INDEX_SPECS) {
      const call = fakeDb.collection(collection).callsTo('createIndex').find((entry) => {
        const options = entry.args[1] as { name?: string };
        return options?.name === spec.name;
      });
      expect(call, `${collection}/${spec.name} must be created`).toBeDefined();
      expect(call?.args[0]).toEqual(spec.key);
      expect(call?.args[1]).toMatchObject({ unique: spec.unique, name: spec.name });
    }
  });

  it('runs index creation once per process — never per request', async () => {
    const fakeDb = useFakeDatabase();

    await initializeDatabase();
    await initializeDatabase();
    await initializeDatabase();

    const total = Object.values(COLLECTIONS).reduce(
      (count, name) => count + fakeDb.collection(name).callsTo('createIndex').length,
      0,
    );
    expect(total).toBe(ALL_INDEX_SPECS.length); // second and third calls were memoized
  });

  it('retries after a failed initialization instead of caching the failure', async () => {
    const fakeDb = useFakeDatabase();
    const failure = new Error('index build interrupted');
    fakeDb.collection(COLLECTIONS.sessions).script('createIndex', failure);

    await expect(initializeDatabase()).rejects.toBe(failure);
    await initializeDatabase(); // memo was cleared — this attempt succeeds

    const sessionIndexes = fakeDb.collection(COLLECTIONS.sessions).callsTo('createIndex');
    expect(sessionIndexes).toHaveLength(2); // failed once, then retried
  });

  it('getRepositories builds once, after indexes exist, on the shared pool', async () => {
    const fakeDb = useFakeDatabase();

    const first = await getRepositories();
    const second = await getRepositories();

    expect(second).toBe(first); // memoized — no rebuild per caller
    expect(Object.keys(first).sort()).toEqual(
      [
        'accounts',
        'counterparties',
        'events',
        'holdUsage',
        'holds',
        'ledgerEntries',
        'sessions',
      ].sort(),
    );
    // Indexes were ensured before the registry was handed out.
    const totalIndexes = Object.values(COLLECTIONS).reduce(
      (count, name) => count + fakeDb.collection(name).callsTo('createIndex').length,
      0,
    );
    expect(totalIndexes).toBe(ALL_INDEX_SPECS.length);
  });

  it('shares the connection from config/mongodb.ts (getDb returns the seeded pool)', async () => {
    const fakeDb = useFakeDatabase();
    const db = await getDb();
    expect(db).toBe(fakeDb);
  });
});
