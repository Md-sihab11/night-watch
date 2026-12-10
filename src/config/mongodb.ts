import { MongoClient, type Db } from 'mongodb';
import { logger } from '../logger.js';
import { env } from './env.js';

interface MongoCache {
  client: MongoClient | null;
  pending: Promise<MongoClient> | null;
}

/**
 * The cache lives on globalThis so a single MongoClient (and its connection
 * pool) survives module re-evaluation in development and warm invocations in
 * serverless environments (Vercel). One client is shared process-wide; a new
 * client is never created per request.
 */
const globalScope = globalThis as typeof globalThis & {
  __nightWatchMongoCache?: MongoCache;
};
const cache: MongoCache = (globalScope.__nightWatchMongoCache ??= {
  client: null,
  pending: null,
});

export class MongoConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MongoConnectionError';
  }
}

/** Strips the connection string (and any credentials) from an error message. */
function sanitize(message: string): string {
  let result = message.replaceAll(env.MONGODB_URI, '[redacted-uri]');
  result = result.replace(/\/\/[^@\s/]+@/g, '//[redacted]@');
  return result;
}

async function connect(): Promise<MongoClient> {
  const client = new MongoClient(env.MONGODB_URI, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await client.connect();
  } catch (error) {
    const detail = sanitize(
      error instanceof Error ? error.message : String(error),
    );
    await client.close().catch(() => undefined);
    throw new MongoConnectionError(`Could not connect to MongoDB: ${detail}`);
  }
  logger.info('MongoDB connection established');
  return client;
}

/** Returns the shared MongoClient, connecting lazily on first use. */
export function getMongoClient(): Promise<MongoClient> {
  if (cache.client) {
    return Promise.resolve(cache.client);
  }
  if (cache.pending === null) {
    cache.pending = connect()
      .then((client) => {
        cache.client = client;
        cache.pending = null;
        return client;
      })
      .catch((error: unknown) => {
        cache.pending = null; // allow a retry on the next call
        throw error;
      });
  }
  return cache.pending;
}

/** Reusable database access function; shares the single connection pool. */
export async function getDb(): Promise<Db> {
  const client = await getMongoClient();
  return client.db(env.MONGODB_DB_NAME);
}

/** Safely closes the shared connection (graceful shutdown / local teardown). */
export async function closeMongo(): Promise<void> {
  const pending = cache.pending;
  const client = cache.client;
  cache.client = null;
  cache.pending = null;

  if (pending !== null) {
    try {
      const connected = await pending;
      await connected.close();
    } catch {
      // The connection attempt itself failed; nothing to close.
    }
    return;
  }
  if (client !== null) {
    await client.close();
  }
}
