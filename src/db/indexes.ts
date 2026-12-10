import type { CreateIndexesOptions, Db, IndexSpecification } from 'mongodb';
import { COLLECTIONS, type CollectionName } from './collections.js';

/**
 * Index definitions — every one of them tied to an official query.
 *
 * Rules followed (M3 brief):
 * - Unique compound indexes enforce the natural identities of the night.
 * - Historical-query indexes exist only where the official feature
 *   requirements were verified; nothing speculative.
 * - createIndex() with identical key+options is a server-side no-op, so
 *   initialization is idempotent; it runs once per process (see
 *   initialize.ts), never per request.
 */

export type IndexSpec = {
  readonly name: string;
  readonly key: Readonly<Record<string, 1 | -1>>;
  readonly unique: boolean;
  /** Why this index exists — official citation, used in review and tests. */
  readonly rationale: string;
};

export const INDEX_SPECS: Readonly<Record<CollectionName, readonly IndexSpec[]>> = {
  [COLLECTIONS.sessions]: [
    {
      name: 'uniq_sessions_session_id',
      key: { session_id: 1 },
      unique: true,
      rationale: 'PS §6: every night has its own session_id — one document per night',
    },
  ],
  [COLLECTIONS.accounts]: [
    {
      name: 'uniq_accounts_session_account',
      key: { session_id: 1, account_id: 1 },
      unique: true,
      rationale: 'PS §7.7: config.accounts are unique A- accounts of the night; scoped per session',
    },
  ],
  [COLLECTIONS.events]: [
    {
      name: 'uniq_events_session_seq',
      key: { session_id: 1, seq: 1 },
      unique: true,
      rationale: 'PS §6: seq = 1…N, unique within a night; also answers duplicate deliveries',
    },
    {
      name: 'events_session_ts',
      key: { session_id: 1, ts: 1 },
      unique: false,
      rationale:
        'RL §facts: time-window features (f.out_count_10m, f.failed_logins_45m, ' +
        'f.mins_since_sim_swap…) scan one night by ts — verified feature requirement',
    },
  ],
  [COLLECTIONS.holds]: [
    {
      name: 'uniq_holds_session_ref_seq',
      key: { session_id: 1, ref_seq: 1 },
      unique: true,
      rationale: 'PS §10.4: an ANALYST_VERDICT names its earlier event by ref_seq — one hold per verdict target',
    },
  ],
  [COLLECTIONS.counterparties]: [
    {
      name: 'uniq_counterparties_session_payee',
      key: { session_id: 1, payee_account_id: 1 },
      unique: true,
      rationale: 'PS §10.4: confirmed_fraud is a per-payee, per-night flag',
    },
  ],
  [COLLECTIONS.holdUsage]: [
    {
      name: 'uniq_hold_usage_session_hour',
      key: { session_id: 1, hour_key: 1 },
      unique: true,
      rationale: 'PS §10.3: capacity is counted per Dhaka-clock hour, per night',
    },
  ],
  [COLLECTIONS.ledgerEntries]: [
    {
      name: 'uniq_ledger_session_seq_account_kind',
      key: { session_id: 1, seq: 1, account_id: 1, kind: 1 },
      unique: true,
      rationale:
        'PS §10.1/§10.2 step 7: one movement per account per event ' +
        '(INTERNAL transfer debits sender and credits receiver under the same seq)',
    },
  ],
  [COLLECTIONS.processingStates]: [
    {
      name: 'uniq_processing_states_session_id',
      key: { session_id: 1 },
      unique: true,
      rationale:
        'M4: exactly one sequence cursor and one processing lease per night — ' +
        'the unique index is what makes getOrCreate and lease acquisition race-free',
    },
  ],
};

/** Flattened list of every index the night database creates. */
export const ALL_INDEX_SPECS: ReadonlyArray<{
  collection: CollectionName;
  spec: IndexSpec;
}> = Object.entries(INDEX_SPECS).flatMap(([collection, specs]) =>
  specs.map((spec) => ({ collection: collection as CollectionName, spec })),
);

/**
 * Creates every index in INDEX_SPECS. Idempotent: MongoDB treats an identical
 * createIndex as a no-op, so repeated calls (or a restart) are safe.
 */
export async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all(
    ALL_INDEX_SPECS.map(async ({ collection, spec }) => {
      const key = spec.key as IndexSpecification;
      const options: CreateIndexesOptions = { name: spec.name, unique: spec.unique };
      await db.collection(collection).createIndex(key, options);
    }),
  );
}
