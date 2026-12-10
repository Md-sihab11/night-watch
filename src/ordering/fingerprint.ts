import { createHash } from 'node:crypto';
import type { NightEvent } from '../validators/event.schemas.js';

/**
 * Duplicate identity (M4 §2, organizer clarification).
 *
 * A duplicate is the same session_id + seq + event payload; `received_at` is
 * the ONLY field that may differ between two copies of one event (PS §7.2:
 * received_at is delayed by the network and "has no order" — it is not part
 * of what the event IS). Therefore:
 *
 * 1. the fingerprint is taken over the M2-validated, normalized event
 *    (unknown properties already stripped by M2 — the same normalization
 *    applies to both copies, so both canonicalize identically);
 * 2. `received_at` is excluded;
 * 3. every other recognized field is preserved;
 * 4. canonical JSON sorts object keys recursively, so the result never
 *    depends on JSON property order — raw JSON string comparison is never
 *    used;
 * 5. the digest is SHA-256 (hex).
 */

/** Envelope field excluded from duplicate identity (organizer clarification). */
const EXCLUDED_FIELDS: ReadonlySet<string> = new Set(['received_at']);

/**
 * Deterministic JSON: object keys sorted (code-point order), array order
 * preserved (arrays are part of the payload's meaning), primitives via
 * JSON.stringify semantics. `undefined` in an object is omitted, matching
 * JSON.stringify.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${parts.join(',')}}`;
}

/**
 * SHA-256 fingerprint of one event's identity: canonical JSON with
 * `received_at` removed at the TOP level only (it is an envelope field,
 * PS §7.2 — it never appears inside nested blocks).
 */
export function fingerprintEvent(event: NightEvent): string {
  const identity: Record<string, unknown> = { ...(event as unknown as Record<string, unknown>) };
  for (const field of EXCLUDED_FIELDS) delete identity[field];
  return createHash('sha256').update(canonicalJson(identity), 'utf8').digest('hex');
}
