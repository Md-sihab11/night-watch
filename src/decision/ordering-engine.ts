import { getDb } from '../config/mongodb.js';
import { getRepositories } from '../repositories/index.js';
import { getCollections } from '../db/collections.js';
import { supportsTransactions } from '../db/transaction.js';
import { ProcessingStateRepository } from '../ordering/processing-state.repository.js';
import { MongoOrderingStore } from '../ordering/store.js';
import { createOrderingEngine, type OrderingEngine } from '../ordering/engine.js';
import { HistoryRepository } from '../history/history.repository.js';
import { createAccountPreflight, createDecisionProcessor } from './processor.js';

let enginePromise: Promise<OrderingEngine> | null = null;

/** Reuses the production pipeline on warm instances without local state ownership. */
export function createProductionOrderingEngine(): Promise<OrderingEngine> {
  if (enginePromise === null) {
    enginePromise = buildProductionOrderingEngine().catch((error: unknown) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

async function buildProductionOrderingEngine(): Promise<OrderingEngine> {
  const repositories = await getRepositories();
  const db = await getDb();
  if (!(await supportsTransactions(db))) {
    throw new Error('MongoDB must be a replica set or mongos; transactions are required');
  }
  const collections = getCollections(db);
  const store = new MongoOrderingStore(
    repositories.sessions,
    repositories.events,
    new ProcessingStateRepository(collections.processingStates),
  );
  const processor = createDecisionProcessor({
    repositories,
    history: new HistoryRepository(collections.events),
  });

  return createOrderingEngine({
    store,
    processor,
    preflight: createAccountPreflight(repositories),
  });
}
