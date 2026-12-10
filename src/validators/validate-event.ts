import { z } from 'zod';
import { EVENT_TYPES, eventSchemas, type EventType, type NightEvent } from './event.schemas.js';

/**
 * Validation layer — Problem Statement §7 (Request Schema) and §8.4 (Errors).
 *
 * classify() maps Zod issues onto the official error codes only:
 *   MALFORMED_JSON | MISSING_FIELD | INVALID_FIELD | UNKNOWN_TYPE
 *
 * UNKNOWN_SESSION / UNKNOWN_ACCOUNT exist in §8.4 but are deliberately NOT
 * produced here: deciding whether a session or account exists requires the
 * session registry / account store, which are out of scope for M2.
 *
 * This module is Express-independent on purpose: it validates a parsed JSON
 * value, so it can be unit-tested directly and reused by any transport.
 */

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type ValidationErrorCode = 'MALFORMED_JSON' | 'MISSING_FIELD' | 'INVALID_FIELD' | 'UNKNOWN_TYPE';

export interface ValidationSuccess {
  ok: true;
  /** Parsed event with unknown properties stripped (§7.2). */
  event: NightEvent;
}

export interface ValidationFailure {
  ok: false;
  code: ValidationErrorCode;
}

export type ValidationResult = ValidationSuccess | ValidationFailure;

// ---------------------------------------------------------------------------
// Type identification and schema selection
// ---------------------------------------------------------------------------

/** True when `value` is one of the 15 official event types (§7.3). */
export function isEventType(value: unknown): value is EventType {
  return typeof value === 'string' && (EVENT_TYPES as readonly string[]).includes(value);
}

/** The schema for an official event type; undefined for anything else. */
export function getEventSchema(type: string): z.ZodType<NightEvent> | undefined {
  return isEventType(type) ? eventSchemas[type] : undefined;
}

// ---------------------------------------------------------------------------
// Error classification (§8.4)
// ---------------------------------------------------------------------------

/**
 * Walks the input along an issue path to decide whether the failing value is
 * absent (MISSING_FIELD) or present but wrong (INVALID_FIELD).
 *
 * - a missing ancestor key (or an undefined value)  -> absent
 * - null / non-object where an object was expected  -> present, wrong shape
 * - a present value of the wrong type               -> present, wrong
 */
function isMissingAtPath(input: unknown, path: PropertyKey[]): boolean {
  let current: unknown = input;
  for (const key of path) {
    if (current === undefined) return true;
    if (current === null || typeof current !== 'object') return false; // present but wrong shape
    if (!Object.hasOwn(current as object, key)) return true;
    current = (current as Record<PropertyKey, unknown>)[key];
  }
  return current === undefined;
}

/**
 * Maps Zod issues to an official code. The first issue decides, which keeps
 * the mapping deterministic (the API returns exactly one code, §8.4).
 */
export function classify(issues: readonly z.core.$ZodIssue[], input: unknown): ValidationErrorCode {
  const first = issues[0];
  if (first === undefined) return 'INVALID_FIELD'; // no issues -> not reachable via safeParse failure
  return isMissingAtPath(input, [...first.path]) ? 'MISSING_FIELD' : 'INVALID_FIELD';
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Validates one parsed JSON value against the official event contract.
 *
 * Order of checks (each maps to §8.4):
 *   1. body missing entirely            -> MISSING_FIELD
 *   2. body not a JSON object           -> INVALID_FIELD
 *   3. `type` missing                   -> MISSING_FIELD
 *   4. `type` not a string              -> INVALID_FIELD
 *   5. `type` not one of the 15 (§7.3)  -> UNKNOWN_TYPE
 *   6. schema violations                -> MISSING_FIELD / INVALID_FIELD
 *
 * On success the returned event has unknown properties stripped at every
 * level (§7.2: "Fields that are not listed ... Ignore them.") — plain
 * z.object() everywhere, never .strict().
 */
export function validateEvent(input: unknown): ValidationResult {
  if (input === undefined) return { ok: false, code: 'MISSING_FIELD' };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_FIELD' };
  }

  if (!Object.hasOwn(input, 'type')) return { ok: false, code: 'MISSING_FIELD' };

  const type: unknown = (input as Record<string, unknown>).type;
  if (typeof type !== 'string') return { ok: false, code: 'INVALID_FIELD' };
  if (!isEventType(type)) return { ok: false, code: 'UNKNOWN_TYPE' };

  const schema = getEventSchema(type);
  /* c8 ignore next 3 -- registry/type union guarantee a schema exists */
  if (schema === undefined) return { ok: false, code: 'UNKNOWN_TYPE' };

  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, event: parsed.data };
  return { ok: false, code: classify(parsed.error.issues, input) };
}

/**
 * The exact §8.4 error body: `{"error": "<CODE>"}` — no Zod internals leak.
 */
export function validationErrorBody(failure: ValidationFailure): { error: ValidationErrorCode } {
  return { error: failure.code };
}
