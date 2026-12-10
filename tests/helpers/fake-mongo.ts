import { expect } from 'vitest';

/**
 * Scriptable test doubles for the MongoDB driver surface the repositories
 * use. These are verification fakes: every call is recorded so tests can
 * assert the exact filters (session scoping!), updates (atomic operators)
 * and options (transaction session) the repositories send. No test ever
 * needs a live database (M3 §8).
 */

export type FakeCall = {
  method: string;
  args: unknown[];
};

type MethodResult = unknown;

const DEFAULT_RESULTS: Record<string, (args: unknown[]) => MethodResult> = {
  insertOne: (args) => {
    const [document] = args as [Record<string, unknown>];
    return { acknowledged: true, insertedId: `generated-${String(document['session_id'] ?? 'x')}` };
  },
  insertMany: (args) => {
    const [documents] = args as [ReadonlyArray<unknown>[]];
    return { acknowledged: true, insertedCount: documents.length, insertedIds: {} };
  },
  findOne: () => null,
  updateOne: () => ({ acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedId: null }),
  findOneAndUpdate: () => null,
  createIndex: () => ({ ok: 1 }),
  countDocuments: () => 0,
};

export class FakeCursor<T> {
  private readonly items: T[];

  constructor(
    items: T[],
    private readonly record: (method: string, args: unknown[]) => void,
  ) {
    this.items = items;
  }

  sort(spec: unknown): this {
    this.record('cursor.sort', [spec]);
    return this;
  }

  limit(value: unknown): this {
    this.record('cursor.limit', [value]);
    return this;
  }

  async toArray(): Promise<T[]> {
    this.record('cursor.toArray', []);
    return [...this.items];
  }
}

export class FakeCollection<T = unknown> {
  readonly calls: FakeCall[] = [];
  private readonly queues = new Map<string, MethodResult[]>();
  private readonly findQueues: unknown[][] = [];

  /** Queue results (or Errors to throw) for a method, consumed in order. */
  script(method: string, ...results: MethodResult[]): this {
    const queue = this.queues.get(method) ?? [];
    queue.push(...results);
    this.queues.set(method, queue);
    return this;
  }

  /** Queue whole result sets for successive find().toArray() calls. */
  scriptFind(...batches: unknown[][]): this {
    this.findQueues.push(...batches);
    return this;
  }

  callsTo(method: string): FakeCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  lastCallTo(method: string): FakeCall | undefined {
    const matches = this.callsTo(method);
    return matches[matches.length - 1];
  }

  private next(method: string, args: unknown[]): MethodResult {
    this.calls.push({ method, args });
    const queue = this.queues.get(method);
    if (queue !== undefined && queue.length > 0) {
      const value = queue.shift();
      // Scripted failures: an Error, or a driver-style error object
      // ({ code: 11000, … }) — neither is ever a valid driver result.
      if (value instanceof Error) throw value;
      if (typeof value === 'object' && value !== null && ('code' in value || 'codeName' in value)) {
        throw value;
      }
      return value;
    }
    return DEFAULT_RESULTS[method]?.(args);
  }

  async insertOne(document: unknown, options?: unknown): Promise<unknown> {
    return this.next('insertOne', [document, options]);
  }

  async insertMany(documents: unknown, options?: unknown): Promise<unknown> {
    return this.next('insertMany', [documents, options]);
  }

  async findOne(filter: unknown, options?: unknown): Promise<unknown> {
    return this.next('findOne', [filter, options]);
  }

  async updateOne(filter: unknown, update: unknown, options?: unknown): Promise<unknown> {
    return this.next('updateOne', [filter, update, options]);
  }

  async findOneAndUpdate(filter: unknown, update: unknown, options?: unknown): Promise<unknown> {
    return this.next('findOneAndUpdate', [filter, update, options]);
  }

  async createIndex(key: unknown, options?: unknown): Promise<unknown> {
    return this.next('createIndex', [key, options]);
  }

  async countDocuments(filter: unknown, options?: unknown): Promise<unknown> {
    return this.next('countDocuments', [filter, options]);
  }

  find(filter: unknown, options?: unknown): FakeCursor<unknown> {
    this.calls.push({ method: 'find', args: [filter, options] });
    const items = this.findQueues.shift() ?? [];
    return new FakeCursor(items, (method, args) => {
      this.calls.push({ method, args });
    });
  }
}

export class FakeDb {
  private readonly registry = new Map<string, FakeCollection>();
  readonly adminCommands: unknown[] = [];

  collection(name: string): FakeCollection {
    let collection = this.registry.get(name);
    if (collection === undefined) {
      collection = new FakeCollection();
      this.registry.set(name, collection);
    }
    return collection;
  }

  /** Scripted `hello` replies for supportsTransactions(). */
  scriptHello(...replies: unknown[]): void {
    this.adminCommands.push(...replies);
  }

  admin(): { command: (command: unknown) => Promise<unknown> } {
    return {
      command: async () => {
        const reply = this.adminCommands.shift();
        if (reply instanceof Error) throw reply;
        return reply ?? {};
      },
    };
  }
}

export type FakeSession = {
  readonly id: string;
  transactionRuns: number;
  ended: boolean;
  withTransaction: (fn: (session: FakeSession) => Promise<unknown>) => Promise<unknown>;
  endSession: () => Promise<void>;
};

export function createFakeSession(behavior?: {
  withTransaction?: (fn: (session: FakeSession) => Promise<unknown>) => Promise<unknown>;
}): FakeSession {
  const session: FakeSession = {
    id: 'fake-session',
    transactionRuns: 0,
    ended: false,
    withTransaction:
      behavior?.withTransaction ??
      (async (fn) => {
        session.transactionRuns += 1;
        return fn(session);
      }),
    endSession: async () => {
      session.ended = true;
    },
  };
  return session;
}

export function createFakeMongoClient(
  db: FakeDb,
  session: FakeSession = createFakeSession(),
): { client: unknown; session: FakeSession } {
  const client = {
    db: () => db,
    startSession: () => session,
    close: async () => undefined,
  };
  return { client, session };
}

/**
 * Seeds the shared connection cache from config/mongodb.ts for unit tests.
 *
 * The module captures its cache object at import time, so this mutates that
 * existing object in place (replacing it would have no effect) and returns a
 * restore function for the previous client.
 */
export function seedMongoCache(client: unknown): () => void {
  const scope = globalThis as Record<string, unknown>;
  const key = '__nightWatchMongoCache';
  const existing = scope[key];
  if (existing === null || typeof existing !== 'object') {
    scope[key] = { client: null, pending: null };
  }
  const cache = scope[key] as { client: unknown; pending: unknown };
  const previousClient = cache.client;
  const previousPending = cache.pending;
  cache.client = client;
  cache.pending = null;
  return () => {
    cache.client = previousClient;
    cache.pending = previousPending;
  };
}

/** Asserts that a recorded call's filter is scoped to exactly one session. */
export function expectSessionScoped(call: FakeCall | undefined, sessionId: string): void {
  expect(call, 'expected the call to have happened').toBeDefined();
  const filter = call?.args[0] as Record<string, unknown> | undefined;
  expect(filter?.['session_id']).toBe(sessionId);
}
