import type { ObjectId } from 'mongodb';
import type { EventType, NightEvent } from '../validators/event.schemas.js';

/**
 * MongoDB document models for Night Watch (M3).
 *
 * Every field is verified against the official Problem Statement (PS) or the
 * Rule Language (RL) companion; citations sit next to the field they justify.
 *
 * Conventions:
 * - Type aliases (not interfaces) so the documents satisfy the driver's
 *   `Document` constraint without an index signature.
 * - `_id` is typed as MongoDB ObjectId; insert inputs omit it (the driver
 *   generates it).
 * - `created_at` / `updated_at` are real BSON Dates, stamped by repositories.
 * - Money is whole Taka integers (PS §7.4: "Positive whole Taka"), stored as
 *   `number` — BSON has no decimal type and the spec forbids fractions.
 * - Wire timestamps (YYYY-MM-DDTHH:MM:SS+06:00 strings) are stored as BSON
 *   Date instants for range queries; the original validated string stays in
 *   `payload` (M2 output).
 */

/** SESSION_START event, derived from the M2 union — no field list is copied. */
export type SessionStartEvent = Extract<NightEvent, { type: 'SESSION_START' }>;

/** The ruleset block exactly as it arrives on the wire (PS §7.7, RL §1.1). */
export type SessionRuleset = SessionStartEvent['config']['rules'];

/** One row of config.accounts (PS §7.7): {account_id, customer_id, balance}. */
export type AccountSeed = SessionStartEvent['config']['accounts'][number];

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

/**
 * Session configuration kept on the session document (PS §7.7).
 * `accounts` is deliberately absent: every A- account becomes its own document
 * in the `accounts` collection (unique per session, see AccountDocument).
 */
export type SessionConfigDocument = {
  night_start: Date;
  night_end: Date;
  hold_capacity_per_hour: number; // integer (PS §7.7)
  gap_timeout_ms: number; // integer milliseconds (PS §7.7)
};

/**
 * One night of play (PS §6: "Every night has its own new session_id, and
 * nights are fully isolated").
 */
export type SessionDocument = {
  _id?: ObjectId;
  session_id: string; // unique night identity (PS §6)
  config: SessionConfigDocument;
  rules: SessionRuleset; // ruleset in force from SESSION_START (PS §7.7);
  // replaced wholesale by RULES_UPDATE (PS §7.3) in a later milestone
  ended_at: Date | null; // set when SESSION_END (seq = N) is processed (PS §6)
  created_at: Date;
  updated_at: Date;
};

export type SessionCreateInput = {
  session_id: string;
  config: SessionConfigDocument;
  rules: SessionRuleset;
};

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

/**
 * One A- account of the night (PS §7.7, §10.1, §10.5).
 * Unique per (session_id, account_id) — one night can never touch another
 * night's balance.
 */
export type AccountDocument = {
  _id?: ObjectId;
  session_id: string;
  account_id: string; // A-… (PS §7.6/§7.7)
  customer_id: string; // C-… (PS §7.7)
  opening_balance: number; // integer Taka from config.accounts (PS §7.7)
  balance: number; // available balance, integer Taka (PS §10.1)
  frozen: boolean; // PS §10.5: frozen for the rest of the night, no undo
  created_at: Date;
  updated_at: Date;
};

export type AccountInsert = {
  account_id: string;
  customer_id: string;
  opening_balance: number;
};

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

/**
 * A stored response exactly as PS §8.1 defines it — kept under its seq so a
 * duplicate delivery replays the original answer (PS §6: "Answer a duplicate
 * with exactly the response you gave that seq the first time").
 */
export type StoredResponse = {
  decision: 'APPROVE' | 'HOLD' | 'DECLINE' | 'ACK';
  reason_codes: string[]; // order matters (PS §8.2)
  matched_rules: string[]; // rule ids in evaluation order (PS §8.2)
  actions: Array<{ type: 'FREEZE'; account_id: string }>; // [] or one FREEZE (PS §8.2)
  balance_after?: number | null; // money events only (PS §8.2)
  facts?: Record<string, number | boolean | string | null>; // PS §8.2
  explanation?: string; // money events (PS §8.2)
};

/**
 * The exact body of an error answer (PS §8.4): `{"error": "<CODE>"}`.
 * M4 must cache a 422 COMPILATION_FAILED byte-for-byte (RL §1.8: "a
 * duplicate of it gets the same 422"), and StoredResponse cannot express it.
 */
export type EventErrorBody = { error: string };

/** Anything that can be an event's exact cached HTTP body (PS §8.1/§8.4). */
export type EventAnswerBody = StoredResponse | EventErrorBody;

/**
 * One delivered event of a night. Unique per (session_id, seq) — PS §6:
 * seq = 1…N, each seq appears once as a record (duplicates of the same
 * payload are answered from the stored response, never stored twice).
 *
 * `response === null` means the event has not been answered yet; that single
 * field is the official processing state (there is no other status in §8).
 *
 * M4 additions (additive; M3's `response` API is unchanged):
 * - `response_status` caches the exact HTTP status that goes with
 *   `response`, so a duplicate replays status and body identically
 *   (PS §6, §8.4: "Status and code are both graded").
 */
export type EventDocument = {
  _id?: ObjectId;
  session_id: string;
  seq: number;
  type: EventType;
  ts: Date; // instant of the wire ts, for time-window queries (RL §facts)
  payload: NightEvent; // M2-validated output, unknown properties stripped
  response: EventAnswerBody | null;
  response_status: number | null; // HTTP status cached with `response` (M4)
  created_at: Date;
  updated_at: Date;
};

// ---------------------------------------------------------------------------
// processing_states (M4 — persistent sequence cursor and processing lease)
// ---------------------------------------------------------------------------

/**
 * Per-night ordering state owned by the M4 engine. One document per session
 * (unique `session_id`), the single source of truth for:
 *
 * - `next_seq` — the session cursor: the next sequence that must be answered
 *   (PS §6: seq = 1…N processed in order). Advanced only by the lease owner
 *   and only after the answer at the old cursor is durable.
 * - `gap_started_at` — server-side receive time at which the cursor first
 *   found its seq missing (PS §6.2: gap_timeout_ms = 1500 ms in every night).
 *   Never taken from the event's `received_at` (PS §7.2).
 * - `lease_owner` / `lease_expires_at` — the one active processing owner per
 *   session (M4 §5), acquired atomically, expiring on its own so a crashed
 *   worker's lease recovers without human intervention.
 */
export type ProcessingStateDocument = {
  _id?: ObjectId;
  session_id: string; // unique: one cursor per night
  next_seq: number; // cursor, starts at 1 (PS §6)
  gap_started_at: Date | null; // when the cursor first saw a hole (server clock)
  lease_owner: string | null; // current lease holder, null when free
  lease_expires_at: Date | null; // absolute expiry, null when free
  created_at: Date;
  updated_at: Date;
};

// ---------------------------------------------------------------------------
// holds (PS §10.3, §10.4)
// ---------------------------------------------------------------------------

/** OPEN → CAPTURED (LEGIT) or OPEN → RELEASED (FRAUD) — PS §10.4 wording. */
export type HoldStatus = 'OPEN' | 'CAPTURED' | 'RELEASED';

/**
 * A reserved amount on a money-out event that a final HOLD created (PS §10.1:
 * "HOLD reserves it, which lowers the available balance until an analyst
 * decides"). Unique per (session_id, ref_seq): an ANALYST_VERDICT names its
 * earlier event by ref_seq (PS §10.4).
 */
export type HoldDocument = {
  _id?: ObjectId;
  session_id: string;
  ref_seq: number; // seq of the held event (PS §10.4)
  account_id: string; // sender account the amount is reserved on
  amount: number; // reserved whole Taka (PS §10.1)
  status: HoldStatus;
  opened_at: Date;
  resolved_at: Date | null;
  resolved_by_seq: number | null; // seq of the ANALYST_VERDICT that resolved it
  created_at: Date;
  updated_at: Date;
};

export type HoldInsert = {
  session_id: string;
  ref_seq: number;
  account_id: string;
  amount: number;
};

// ---------------------------------------------------------------------------
// counterparties (PS §10.4)
// ---------------------------------------------------------------------------

/**
 * Fraud status of a payee within one night. Unique per
 * (session_id, payee_account_id): PS §10.4 — a FRAUD verdict makes
 * `counterparty.confirmed_fraud` true "for every transfer to that payee"
 * from then on, and a repeated verdict changes nothing more (it never
 * reverts to false within the night).
 */
export type CounterpartyDocument = {
  _id?: ObjectId;
  session_id: string;
  payee_account_id: string; // counterparty.account_id (PS §7.6)
  confirmed_fraud: boolean;
  created_at: Date;
  updated_at: Date;
};

// ---------------------------------------------------------------------------
// hold_usage (PS §10.3)
// ---------------------------------------------------------------------------

/**
 * Final HOLDs consumed in one Dhaka-clock hour of one night.
 * Unique per (session_id, hour_key).
 *
 * hour_key is the hour bucket of the held event's ts in Bangladesh time
 * (UTC+06:00, no DST), formatted "YYYY-MM-DDTHH" — PS §10.3: capacity counts
 * "in each hour, by the Dhaka clock, in which the held events happened" and
 * "never comes back during that hour".
 */
export type HoldUsageDocument = {
  _id?: ObjectId;
  session_id: string;
  hour_key: string; // "YYYY-MM-DDTHH"
  used: number; // final HOLDs used in that hour so far
  created_at: Date;
  updated_at: Date;
};

// ---------------------------------------------------------------------------
// ledger_entries (PS §2, §10.1, §10.2 step 7, §8.2)
// ---------------------------------------------------------------------------

/** The two money movements PS §10.1 defines: money out (DEBIT), money in (CREDIT). */
export type LedgerEntryKind = 'DEBIT' | 'CREDIT';

/**
 * Append-only history of every balance movement of the night (PS §2: "keep
 * the bank's state for that night: balances, holds, freezes, and the history
 * of everything that has happened"). Unique per
 * (session_id, seq, account_id, kind): one movement of one kind per account
 * per event (an INTERNAL transfer debits the sender and credits the receiver
 * — PS §10.1).
 */
export type LedgerEntryDocument = {
  _id?: ObjectId;
  session_id: string;
  seq: number; // seq of the event that caused the movement
  account_id: string;
  kind: LedgerEntryKind;
  amount: number; // positive whole Taka (PS §7.4)
  balance_after: number; // available balance of account_id after this event (PS §8.2)
  created_at: Date; // immutable history: no updated_at
};

export type LedgerEntryInsert = Omit<LedgerEntryDocument, '_id' | 'created_at'>;
