import { getDb } from '../config/mongodb.js';
import { getCollections } from '../db/collections.js';
import { initializeDatabase } from '../db/initialize.js';
import { AccountRepository } from './account.repository.js';
import { CounterpartyRepository } from './counterparty.repository.js';
import { EventRepository } from './event.repository.js';
import { HoldRepository } from './hold.repository.js';
import { HoldUsageRepository } from './hold-usage.repository.js';
import { LedgerRepository } from './ledger.repository.js';
import { SessionRepository } from './session.repository.js';

/**
 * Repository registry (M3 §3): one instance per collection, built once per
 * process on the shared connection pool.
 *
 * Persistence stays out of Express controllers: routes (from M4 on) call
 * getRepositories() and nothing else touches the driver.
 *
 * getRepositories() first awaits initializeDatabase() (memoized), so no
 * write ever runs before the unique indexes exist — and index creation still
 * never happens per request.
 */
export type Repositories = {
  sessions: SessionRepository;
  accounts: AccountRepository;
  events: EventRepository;
  holds: HoldRepository;
  counterparties: CounterpartyRepository;
  holdUsage: HoldUsageRepository;
  ledgerEntries: LedgerRepository;
};

let registry: Promise<Repositories> | null = null;

export function getRepositories(): Promise<Repositories> {
  if (registry === null) {
    registry = (async () => {
      await initializeDatabase();
      const collections = getCollections(await getDb());
      return {
        sessions: new SessionRepository(collections.sessions),
        accounts: new AccountRepository(collections.accounts),
        events: new EventRepository(collections.events),
        holds: new HoldRepository(collections.holds),
        counterparties: new CounterpartyRepository(collections.counterparties),
        holdUsage: new HoldUsageRepository(collections.holdUsage),
        ledgerEntries: new LedgerRepository(collections.ledgerEntries),
      };
    })().catch((error: unknown) => {
      registry = null; // allow a retry on the next call
      throw error;
    });
  }
  return registry;
}

/** Test/teardown hook: forces the next getRepositories() to rebuild. */
export function resetRepositories(): void {
  registry = null;
}
