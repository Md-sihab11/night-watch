/**
 * Duplicate-key translation for the repository layer.
 *
 * Every natural key in Night Watch is guarded by a unique index (see
 * indexes.ts), so MongoDB's duplicate-key error (code 11000) is the single
 * source of truth for "this identity already exists". Repositories convert it
 * into DuplicateKeyError so callers can respond with the official semantics
 * (PS §6 duplicate delivery, §8.4 codes) without ever seeing driver internals.
 */

const DUPLICATE_KEY_CODE = 11000;
const DUPLICATE_KEY_CODE_NAME = 'DuplicateKey';

export class DuplicateKeyError extends Error {
  readonly code = DUPLICATE_KEY_CODE;
  /** Collection whose unique index rejected the write. */
  readonly collection: string;
  /** The offending key pattern (field names only — never field values). */
  readonly keyPattern: Readonly<Record<string, unknown>>;

  constructor(collection: string, keyPattern: Readonly<Record<string, unknown>>) {
    super(`Duplicate key in "${collection}" on {${Object.keys(keyPattern).join(', ')}}`);
    this.name = 'DuplicateKeyError';
    this.collection = collection;
    this.keyPattern = keyPattern;
  }
}

/**
 * Duck-typed check (not `instanceof`) so it also matches driver errors that
 * cross module instances and the plain objects used in unit tests.
 */
export function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; codeName?: unknown };
  return candidate.code === DUPLICATE_KEY_CODE || candidate.codeName === DUPLICATE_KEY_CODE_NAME;
}

function keyPatternOf(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null) return {};
  const keyPattern = (error as { keyPattern?: unknown }).keyPattern;
  if (typeof keyPattern !== 'object' || keyPattern === null) return {};
  return keyPattern as Record<string, unknown>;
}

/**
 * Rethrow helper for repository catch blocks: duplicate keys become
 * DuplicateKeyError, every other error propagates untouched.
 */
export function rethrowDuplicateKey(collection: string, error: unknown): never {
  if (isDuplicateKeyError(error)) {
    throw new DuplicateKeyError(collection, keyPatternOf(error));
  }
  throw error;
}
