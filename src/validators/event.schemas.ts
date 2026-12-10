import { z } from 'zod';

/**
 * Official event contracts — Problem Statement §7 (Request Schema).
 *
 * The authoritative event type list is the §7.3 table: exactly 15 types.
 * (An earlier architecture summary claimed 14; the PDF table and the
 * candidate list both contain the same 15 names, all genuine event types.)
 *
 * Unknown properties are stripped, never rejected: "Fields that are not
 * listed in this document may appear on any event. Ignore them." (§7.2).
 * Plain z.object() is therefore used everywhere — never .strict().
 */

/** The 15 official event types (Problem Statement §7.3, alphabetical order). */
export const EVENT_TYPES = [
  'ANALYST_VERDICT',
  'BENEFICIARY_ADD',
  'BILL_PAY',
  'CARD_TXN',
  'DEVICE_CHANGE',
  'LOGIN',
  'MFS_CASHOUT',
  'PASSWORD_RESET',
  'REMITTANCE_IN',
  'RULES_UPDATE',
  'SALARY_CREDIT',
  'SESSION_END',
  'SESSION_START',
  'SIM_SWAP',
  'TRANSFER',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

const TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= (leap ? 29 : 28);
  }
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

/**
 * Timestamp exactly as the desk sends it (§7.2): YYYY-MM-DDTHH:MM:SS+06:00 —
 * whole seconds, Bangladesh time (UTC+06:00), no fractional part, no other
 * offset. Also rejects impossible calendar values (month 13, Feb 30, hour 25…)
 * as INVALID_FIELD ("a malformed timestamp", §8.4).
 *
 * No ordering is checked here: ts vs seq ordering belongs to the future
 * event-ordering engine, and received_at has no order at all (§7.2).
 */
export const timestampSchema = z
  .string()
  .regex(TIMESTAMP_PATTERN, 'timestamp must be YYYY-MM-DDTHH:MM:SS+06:00')
  .refine((value) => {
    const match = TIMESTAMP_PATTERN.exec(value);
    if (match === null) return false;
    const [, year, month, day, hour, minute, second] = match;
    if (+hour > 23 || +minute > 59 || +second > 59) return false;
    return isRealCalendarDate(+year, +month, +day);
  }, 'timestamp must be a real whole second in +06:00');

/** Date or null (§7.6, counterparty.first_seen): YYYY-MM-DD. */
export const dateSchema = z
  .string()
  .regex(DATE_PATTERN, 'date must be YYYY-MM-DD')
  .refine((value) => {
    const match = DATE_PATTERN.exec(value);
    if (match === null) return false;
    const [, year, month, day] = match;
    return isRealCalendarDate(+year, +month, +day);
  }, 'date must be a real calendar day');

/** amount: "Positive whole Taka" (§7.4). */
export const amountSchema = z.number().int().positive();

// ---------------------------------------------------------------------------
// Blocks (§7.5 customer, §7.6 counterparty / beneficiary / merchant)
// ---------------------------------------------------------------------------

export const segmentSchema = z.enum([
  'STUDENT',
  'SALARIED',
  'BUSINESS',
  'ELDERLY',
  'EXPAT_FAMILY',
  'GENERAL',
]);

export const ageBandSchema = z.enum(['18-25', '26-35', '36-45', '46-59', '60+']);

export const customerSchema = z.object({
  id: z.string(),
  segment: segmentSchema,
  age_band: ageBandSchema,
  account_age_days: z.number().int().min(0),
  last_active_days: z.number().int().min(0),
  avg_monthly_out: z.number().int().min(0), // "Can be 0" (§7.5)
  home_geo: z.string(),
});

export const counterpartySchema = z.object({
  account_id: z.string(),
  bank: z.string(),
  name: z.string(),
  // Key required, value date or null (§7.6).
  first_seen: dateSchema.nullable(),
});

export const beneficiarySchema = z.object({
  account_id: z.string(),
  bank: z.string(),
  name: z.string(),
});

export const merchantSchema = z.object({
  id: z.string(),
  category: z.string(),
  country: z.string(),
});

// ---------------------------------------------------------------------------
// Session configuration (§7.7) and ruleset (Rule Language §1.1)
// ---------------------------------------------------------------------------

export const railSchema = z.enum(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
export const entryModeSchema = z.enum(['ONLINE', 'POS']);
export const verdictSchema = z.enum(['FRAUD', 'LEGIT']);
export const ruleDecisionSchema = z.enum(['APPROVE', 'HOLD', 'DECLINE']);
export const ruleReasonSchema = z.enum([
  'ACCOUNT_TAKEOVER',
  'MULE_ACTIVITY',
  'SOCIAL_ENGINEERING_SCAM',
  'CARD_TESTING',
  'DORMANT_REACTIVATION',
  'NONE',
]);

/**
 * Ruleset exactly as it arrives on the wire (Rule Language §1.1 "What you
 * receive"): version, default {decision, reason}, and per rule only
 * id, priority, enabled, text. Condition/outcome/stop exist only in the
 * compiled form and never arrive as JSON.
 */
export const rulesetSchema = z.object({
  version: z.string(),
  default: z.object({
    decision: ruleDecisionSchema,
    reason: ruleReasonSchema,
  }),
  rules: z.array(
    z.object({
      id: z.string(),
      priority: z.number().int(),
      enabled: z.boolean(),
      text: z.string(),
    }),
  ),
});

export const accountSchema = z.object({
  account_id: z.string(),
  customer_id: z.string(),
  balance: z.number().int(),
});

export const sessionConfigSchema = z.object({
  night_start: timestampSchema,
  night_end: timestampSchema,
  hold_capacity_per_hour: z.number().int().min(0),
  gap_timeout_ms: z.number().int().min(0),
  accounts: z.array(accountSchema),
  rules: rulesetSchema,
});

// ---------------------------------------------------------------------------
// Common envelope (§7.2)
// ---------------------------------------------------------------------------

/**
 * The envelope every event carries. `type` is validated here only as a
 * string; identifying it against EVENT_TYPES (and selecting the event
 * schema) is the job of the validation layer.
 */
export const envelopeSchema = z.object({
  session_id: z.string(),
  seq: z.number().int().min(1), // seq = 1 … N (§7.2)
  type: z.string(),
  ts: timestampSchema,
  received_at: timestampSchema,
});

/** Envelope minus `type`, which each event schema pins to a literal. */
const envelopeBase = envelopeSchema.omit({ type: true });

// ---------------------------------------------------------------------------
// Event-specific schemas (§7.3)
// ---------------------------------------------------------------------------

export const analystVerdictSchema = envelopeBase.extend({
  type: z.literal('ANALYST_VERDICT'),
  ref_seq: z.number().int().min(1), // a seq of an earlier event (§7.4)
  verdict: verdictSchema,
});

export const beneficiaryAddSchema = envelopeBase.extend({
  type: z.literal('BENEFICIARY_ADD'),
  customer: customerSchema,
  beneficiary: beneficiarySchema,
});

export const billPaySchema = envelopeBase.extend({
  type: z.literal('BILL_PAY'),
  customer: customerSchema,
  account_id: z.string(),
  amount: amountSchema,
  biller_category: z.string(),
});

export const cardTxnSchema = envelopeBase.extend({
  type: z.literal('CARD_TXN'),
  customer: customerSchema,
  account_id: z.string(),
  amount: amountSchema,
  card_id: z.string(),
  merchant: merchantSchema,
  entry_mode: entryModeSchema,
});

export const deviceChangeSchema = envelopeBase.extend({
  type: z.literal('DEVICE_CHANGE'),
  customer: customerSchema,
  old_device_id: z.string(),
  new_device_id: z.string(),
});

export const loginSchema = envelopeBase.extend({
  type: z.literal('LOGIN'),
  customer: customerSchema,
  device_id: z.string(),
  geo: z.string(),
  success: z.boolean(),
});

export const mfsCashoutSchema = envelopeBase.extend({
  type: z.literal('MFS_CASHOUT'),
  customer: customerSchema,
  account_id: z.string(),
  amount: amountSchema,
  agent_id: z.string(),
  geo: z.string(),
  memo: z.string().nullish(), // optional: absent or null (§7.3, §7.4)
});

export const passwordResetSchema = envelopeBase.extend({
  type: z.literal('PASSWORD_RESET'),
  customer: customerSchema,
  device_id: z.string(),
  method: z.string(), // open string, e.g. SMS_OTP or CALL_CENTER (§7.4)
});

export const remittanceInSchema = envelopeBase.extend({
  type: z.literal('REMITTANCE_IN'),
  customer: customerSchema,
  account_id: z.string(),
  amount: amountSchema,
  source_country: z.string(),
});

export const rulesUpdateSchema = envelopeBase.extend({
  type: z.literal('RULES_UPDATE'),
  rules: rulesetSchema,
});

export const salaryCreditSchema = envelopeBase.extend({
  type: z.literal('SALARY_CREDIT'),
  customer: customerSchema,
  account_id: z.string(),
  amount: amountSchema,
  source: z.string(),
});

export const sessionEndSchema = envelopeBase.extend({
  type: z.literal('SESSION_END'),
});

export const sessionStartSchema = envelopeBase.extend({
  type: z.literal('SESSION_START'),
  config: sessionConfigSchema,
});

export const simSwapSchema = envelopeBase.extend({
  type: z.literal('SIM_SWAP'),
  customer: customerSchema,
});

export const transferSchema = envelopeBase.extend({
  type: z.literal('TRANSFER'),
  customer: customerSchema,
  account_id: z.string(),
  amount: amountSchema,
  rail: railSchema,
  device_id: z.string(),
  geo: z.string(),
  counterparty: counterpartySchema,
  memo: z.string().nullish(), // optional: absent or null (§7.3, §7.4)
});

// ---------------------------------------------------------------------------
// Registry and discriminated union
// ---------------------------------------------------------------------------

/** One schema per official event type; the compiler flags any gap or extra. */
export const eventSchemas = {
  ANALYST_VERDICT: analystVerdictSchema,
  BENEFICIARY_ADD: beneficiaryAddSchema,
  BILL_PAY: billPaySchema,
  CARD_TXN: cardTxnSchema,
  DEVICE_CHANGE: deviceChangeSchema,
  LOGIN: loginSchema,
  MFS_CASHOUT: mfsCashoutSchema,
  PASSWORD_RESET: passwordResetSchema,
  REMITTANCE_IN: remittanceInSchema,
  RULES_UPDATE: rulesUpdateSchema,
  SALARY_CREDIT: salaryCreditSchema,
  SESSION_END: sessionEndSchema,
  SESSION_START: sessionStartSchema,
  SIM_SWAP: simSwapSchema,
  TRANSFER: transferSchema,
} as const satisfies Record<EventType, z.ZodType>;

/** Discriminated union on `type` — the canonical event contract. */
export const eventSchema = z.discriminatedUnion('type', [
  analystVerdictSchema,
  beneficiaryAddSchema,
  billPaySchema,
  cardTxnSchema,
  deviceChangeSchema,
  loginSchema,
  mfsCashoutSchema,
  passwordResetSchema,
  remittanceInSchema,
  rulesUpdateSchema,
  salaryCreditSchema,
  sessionEndSchema,
  sessionStartSchema,
  simSwapSchema,
  transferSchema,
]);

/** Any official event, narrowed on the `type` discriminant. */
export type NightEvent = z.infer<typeof eventSchema>;
