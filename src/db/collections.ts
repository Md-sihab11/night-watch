import type { Collection, Db } from 'mongodb';
import type {
  AccountDocument,
  CounterpartyDocument,
  EventDocument,
  HoldDocument,
  HoldUsageDocument,
  LedgerEntryDocument,
  ProcessingStateDocument,
  SessionDocument,
} from './documents.js';

/** Physical collection names (PS-derived; see indexes.ts for their keys). */
export const COLLECTIONS = {
  sessions: 'sessions',
  accounts: 'accounts',
  events: 'events',
  holds: 'holds',
  counterparties: 'counterparties',
  holdUsage: 'hold_usage',
  ledgerEntries: 'ledger_entries',
  processingStates: 'processing_states', // M4: session cursor + lease
} as const;

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

/** Strongly typed handle for every collection of the night. */
export type Collections = {
  sessions: Collection<SessionDocument>;
  accounts: Collection<AccountDocument>;
  events: Collection<EventDocument>;
  holds: Collection<HoldDocument>;
  counterparties: Collection<CounterpartyDocument>;
  holdUsage: Collection<HoldUsageDocument>;
  ledgerEntries: Collection<LedgerEntryDocument>;
  processingStates: Collection<ProcessingStateDocument>;
};

/**
 * Typed collection access. `db.collection()` never creates a collection by
 * itself — collections appear on first write, indexes via ensureIndexes().
 */
export function getCollections(db: Db): Collections {
  return {
    sessions: db.collection<SessionDocument>(COLLECTIONS.sessions),
    accounts: db.collection<AccountDocument>(COLLECTIONS.accounts),
    events: db.collection<EventDocument>(COLLECTIONS.events),
    holds: db.collection<HoldDocument>(COLLECTIONS.holds),
    counterparties: db.collection<CounterpartyDocument>(COLLECTIONS.counterparties),
    holdUsage: db.collection<HoldUsageDocument>(COLLECTIONS.holdUsage),
    ledgerEntries: db.collection<LedgerEntryDocument>(COLLECTIONS.ledgerEntries),
    processingStates: db.collection<ProcessingStateDocument>(COLLECTIONS.processingStates),
  };
}
