import {
  isDocumentedEventType,
  isDocumentedRuleValue,
} from './keywords.js';
import type {
  CompiledRule,
  CompiledRuleSet,
  Condition,
  RuleDecision,
  RuleReason,
  RuleValue,
} from './types.js';

interface RuleSetInput {
  version: string;
  default: { decision: RuleDecision; reason: RuleReason };
  rules: Array<{
    id: string;
    priority: number;
    enabled: boolean;
    text: string;
  }>;
}

export class RuleCompilationError extends Error {
  readonly code = 'COMPILATION_FAILED';
  readonly ruleId?: string;

  constructor(message: string, ruleId?: string) {
    super(message);
    this.name = 'RuleCompilationError';
    this.ruleId = ruleId;
  }
}

const REASONS: Readonly<Record<string, RuleReason>> = {
  'account takeover': 'ACCOUNT_TAKEOVER',
  'mule activity': 'MULE_ACTIVITY',
  'social engineering scam': 'SOCIAL_ENGINEERING_SCAM',
  'card testing': 'CARD_TESTING',
  'dormant reactivation': 'DORMANT_REACTIVATION',
  'no fraud reason': 'NONE',
};

const FACT_PHRASES: Readonly<Record<string, string>> = {
  amount: 'event.amount',
  'transaction amount': 'event.amount',
  'account balance': 'account.balance',
  'available balance': 'account.balance',
  'customer segment': 'event.customer.segment',
  "customer's segment": 'event.customer.segment',
  segment: 'event.customer.segment',
  'customer age band': 'event.customer.age_band',
  "customer's age band": 'event.customer.age_band',
  'age band': 'event.customer.age_band',
  'customer home city': 'event.customer.home_geo',
  "customer's home city": 'event.customer.home_geo',
  'usual city': 'event.customer.home_geo',
  'home city': 'event.customer.home_geo',
  memo: 'event.memo',
  'transfer memo': 'event.memo',
  'transfer rail': 'event.rail',
  rail: 'event.rail',
  'login success': 'event.success',
  'login succeeded': 'event.success',
  'merchant category': 'event.merchant.category',
  'merchant country': 'event.merchant.country',
  'account id': 'event.account_id',
  'customer id': 'event.customer.id',
};

const EVENT_TYPE_NAMES: Readonly<Record<string, string>> = {
  'analyst verdict': 'ANALYST_VERDICT',
  'beneficiary add': 'BENEFICIARY_ADD',
  'bill payment': 'BILL_PAY',
  'card payment': 'CARD_TXN',
  'device change': 'DEVICE_CHANGE',
  login: 'LOGIN',
  'mfs cash-out': 'MFS_CASHOUT',
  'password reset': 'PASSWORD_RESET',
  'incoming remittance': 'REMITTANCE_IN',
  'rules update': 'RULES_UPDATE',
  'salary credit': 'SALARY_CREDIT',
  'session end': 'SESSION_END',
  'session start': 'SESSION_START',
  'sim swap': 'SIM_SWAP',
  transfer: 'TRANSFER',
};

const ENUM_VALUES = new Set([
  'STUDENT',
  'SALARIED',
  'BUSINESS',
  'ELDERLY',
  'EXPAT_FAMILY',
  'GENERAL',
  '18-25',
  '26-35',
  '36-45',
  '46-59',
  '60+',
  'NPSB',
  'BEFTN',
  'RTGS',
  'INTERNAL',
  'ONLINE',
  'POS',
  'FRAUD',
  'LEGIT',
  'BD',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDecision(value: unknown): value is RuleDecision {
  return value === 'APPROVE' || value === 'HOLD' || value === 'DECLINE';
}

function isReason(value: unknown): value is RuleReason {
  return (
    value === 'ACCOUNT_TAKEOVER' ||
    value === 'MULE_ACTIVITY' ||
    value === 'SOCIAL_ENGINEERING_SCAM' ||
    value === 'CARD_TESTING' ||
    value === 'DORMANT_REACTIVATION' ||
    value === 'NONE'
  );
}

function fail(message: string, ruleId?: string): never {
  throw new RuleCompilationError(message, ruleId);
}

function codePointCompare(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0)!);
  const rightPoints = Array.from(right, (character) => character.codePointAt(0)!);
  const length = Math.min(leftPoints.length, rightPoints.length);

  for (let index = 0; index < length; index += 1) {
    const difference = leftPoints[index]! - rightPoints[index]!;
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}

function resolveFactPhrase(phrase: string): string | undefined {
  const normalized = phrase
    .trim()
    .toLowerCase()
    .replace(/^the\s+/, '');
  if (!Object.hasOwn(FACT_PHRASES, normalized)) return undefined;
  return FACT_PHRASES[normalized];
}

function parseRuleValue(source: string): RuleValue {
  const token = source.trim();
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      const value: unknown = JSON.parse(token);
      if (typeof value === 'string') return value;
    } catch {
      fail('Malformed quoted string value');
    }
    fail('Quoted value must be a string');
  }
  if (token === 'true') return true;
  if (token === 'false') return false;
  if (token === 'null') return null;
  if (/^-?\d+$/.test(token)) {
    const value = Number(token);
    if (Number.isSafeInteger(value)) return value;
    fail('Numeric rule value is outside the safe integer range');
  }
  if (ENUM_VALUES.has(token.toUpperCase())) return token.toUpperCase();
  fail('Text values must be quoted or a documented enum value');
}

function parseRuleValueList(source: string): RuleValue[] {
  const values: string[] = [];
  let inQuotes = false;
  let escaped = false;
  let start = 0;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (escaped) {
      escaped = false;
    } else if (character === '\\' && inQuotes) {
      escaped = true;
    } else if (character === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && character === ',') {
      values.push(source.slice(start, index).replace(/\s+and\s*$/i, '').trim());
      start = index + 1;
    }
  }
  values.push(source.slice(start).replace(/^\s*and\s+/i, '').trim());
  if (inQuotes || values.some((value) => value.length === 0)) {
    fail('Malformed rule value list');
  }
  return values.map(parseRuleValue);
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim();
}

function splitConjunction(text: string): string[] {
  const pieces: string[] = [];
  let depth = 0;
  let start = 0;

  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '(') depth += 1;
    if (text[index] === ')') depth -= 1;
    const match =
      depth === 0 &&
      text.slice(index).match(/^(?:,\s*and\s+|,\s+|\s+and\s+)/i);
    if (match) {
      const current = text.slice(start, index);
      const next = text.slice(index + match[0].length).trimStart();
      const containsAnyContinuation =
        /\bcontains any of these$/i.test(current.trim()) &&
        /^ignoring case\s*:/i.test(next);
      const listContext =
        /\b(?:is one of|is none of|contains any of these, ignoring case)\s*:/i.test(
          current,
        ) ||
        containsAnyContinuation;
      if (
        listContext &&
        (containsAnyContinuation ||
          /^(?:"|true\b|false\b|null\b|-?\d|[A-Z_0-9])/.test(next))
      ) {
        continue;
      }
      pieces.push(text.slice(start, index).trim());
      index += match[0].length - 1;
      start = index + 1;
    }
  }
  pieces.push(text.slice(start).trim());
  return pieces.filter(Boolean);
}

function splitAtLastOr(text: string): [string, string] | undefined {
  const lower = text.toLowerCase();
  let depth = 0;
  const candidates: number[] = [];

  for (let cursor = 0; cursor < text.length; cursor += 1) {
    if (text[cursor] === '(') depth += 1;
    if (text[cursor] === ')') depth -= 1;
    if (depth === 0 && lower.startsWith(' or ', cursor)) {
      candidates.push(cursor);
      cursor += 3;
    }
  }
  const preferred = candidates.filter((candidate) =>
    /^(?:the|this|their|it is|it's|customer'?s?)\b/i.test(
      text.slice(candidate + 4).trimStart(),
    ),
  );
  const index =
    preferred.at(-1) ??
    candidates
      .filter(
        (candidate) =>
          !/^(?:more|less|fewer)\b/i.test(text.slice(candidate + 4).trimStart()),
      )
      .at(-1);
  if (index === undefined) return undefined;
  return [text.slice(0, index).trim(), text.slice(index + 4).trim()];
}

function makeLeaf(
  fact: string,
  op: string,
  value?: RuleValue | readonly RuleValue[],
): Condition {
  if (fact.length === 0) fail('Fact name must not be empty');
  if (op === 'is_missing') return { fact, op };
  if (typeof op !== 'string') fail('Unsupported comparison operator');
  if (
    op === 'gt' ||
    op === 'gte' ||
    op === 'lt' ||
    op === 'lte'
  ) {
    if (typeof value !== 'number' || !isDocumentedRuleValue(value)) {
      fail(`Operator ${op} requires an integer value`);
    }
    return { fact, op, value };
  }
  if (op === 'eq' || op === 'neq') {
    if (
      Array.isArray(value) ||
      value === undefined ||
      !isDocumentedRuleValue(value)
    ) {
      fail(`Operator ${op} requires a scalar value`);
    }
    return { fact, op, value };
  }
  if (op === 'in' || op === 'not_in' || op === 'contains_any') {
    if (!Array.isArray(value)) fail(`Operator ${op} requires a list`);
    if (value.some((entry) => !isDocumentedRuleValue(entry))) {
      fail(`Operator ${op} requires scalar JSON values`);
    }
    if (
      op === 'contains_any' &&
      value.some((entry) => typeof entry !== 'string')
    ) {
      fail('Operator contains_any requires string values');
    }
    return { fact, op, value };
  }
  fail(`Unsupported operator: ${op}`);
}

function parseAtom(text: string): Condition {
  const atom = normalizeText(text).replace(/^if\s+/i, '');
  if (/^(?:it is not the case that|it is not true that)\s+/i.test(atom)) {
    const childText = atom.replace(
      /^(?:it is not the case that|it is not true that)\s+/i,
      '',
    );
    return { not: parseAtom(childText) };
  }

  const missing = atom.match(
    /^(?:the )?(.+?) is missing or null$/i,
  );
  if (missing) {
    const description = missing[1]!.toLowerCase();
    if (description.includes('sim swap')) {
      return makeLeaf('f.mins_since_sim_swap', 'is_missing');
    }
    if (description === 'amount') return makeLeaf('event.amount', 'is_missing');
    if (description === 'memo') return makeLeaf('event.memo', 'is_missing');
    const fact = resolveFactPhrase(description);
    if (fact) return makeLeaf(fact, 'is_missing');
  }

  const simSwap = atom.match(
    /^(?:the )?customer'?s? (?:latest )?sim(?: card)? (?:was )?swapped\s+(\d+)\s+minutes? ago or less$/i,
  ) ?? atom.match(
    /^(?:their )?sim (?:was )?swapped\s+(\d+)\s+minutes? ago or less$/i,
  ) ?? atom.match(
    /^the customer'?s? latest sim swap was\s+(\d+)\s+minutes? ago or less$/i,
  );
  if (simSwap) {
    const minutes = Number(simSwap[1] ?? simSwap[2]);
    return makeLeaf('f.mins_since_sim_swap', 'lte', minutes);
  }

  const newPayee =
    /^(?:it is|it's|this is) a transfer to a payee (?:they have|this customer has) never paid before$/i.test(
      atom,
    ) ||
    /^the payee is one this customer has never paid before$/i.test(atom) ||
    /^the customer has never paid this payee before$/i.test(atom);
  if (newPayee) return makeLeaf('counterparty.is_new', 'eq', true);

  const eventType = atom.match(/^(?:the )?event is (?:a |an )?(.+)$/i);
  if (eventType) {
    const label = eventType[1]!.toLowerCase();
    const eventTypeName = Object.hasOwn(EVENT_TYPE_NAMES, label)
      ? EVENT_TYPE_NAMES[label]
      : undefined;
    if (eventTypeName && isDocumentedEventType(eventTypeName)) {
      return makeLeaf('event.type', 'eq', eventTypeName);
    }
  }

  const outgoingCount = atom.match(
    /^(?:(?:the|this) )?account (?:has already sent|already made|has made)\s+(?:at least\s+)?(-?\d+)(?:\s+or more)? outgoing payments?(?:\s*\([^)]*\))? in the\s+(\d+)\s+minutes? before this one$/i,
  );
  if (outgoingCount) {
    const threshold = Number(outgoingCount[1]);
    const window = Number(outgoingCount[2]);
    if (![10, 15, 20, 25, 30].includes(window)) {
      fail(`Unsupported outgoing-payment window: ${window}`);
    }
    return makeLeaf(`f.out_count_${window}m`, 'gte', threshold);
  }

  const failedLogins = atom.match(
    /^(?:the )?customer has failed to log in\s+(-?\d+)\s+or more times in the\s+(\d+)\s+minutes? before this event$/i,
  ) ?? atom.match(
    /^(?:their )?customer has failed to log in\s+(-?\d+)\s+or more times in the\s+(\d+)\s+minutes? before this event$/i,
  );
  if (failedLogins) {
    const threshold = Number(failedLogins[1]);
    const window = Number(failedLogins[2]);
    if (![20, 30, 45, 60].includes(window)) {
      fail(`Unsupported failed-login window: ${window}`);
    }
    return makeLeaf(`f.failed_logins_${window}m`, 'gte', threshold);
  }

  const amount = atom.match(
    /^(?:the )?amount is (?:at least )?(-?\d+)(?: taka)?(?: or more)?$/i,
  ) ?? atom.match(
    /^(?:the )?amount is (?:at most|no more than)\s+(-?\d+)(?:\s+taka)?$/i,
  ) ?? atom.match(
    /^(?:the )?amount is (-?\d+)(?:\s+taka)? or less$/i,
  ) ?? atom.match(
    /^(?:the )?amount is more than\s+(-?\d+)(?:\s+taka)?$/i,
  ) ?? atom.match(
    /^(?:the )?amount is less than\s+(-?\d+)(?:\s+taka)?$/i,
  );
  if (amount) {
    const op = /(?:at most|no more than|or less)/i.test(atom)
      ? 'lte'
      : /more than/i.test(atom)
        ? 'gt'
        : /less than/i.test(atom)
          ? 'lt'
          : 'gte';
    return makeLeaf('event.amount', op, Number(amount[1]));
  }

  const textualField = atom.match(
    /^(?:the )?(?:customer'?s? )?(segment|age band|home city|usual city) is (?!one of\b|none of\b|contains any\b)(.+)$/i,
  );
  if (textualField) {
    const fact =
      textualField[1]!.toLowerCase() === 'segment'
        ? 'event.customer.segment'
        : textualField[1]!.toLowerCase() === 'age band'
          ? 'event.customer.age_band'
          : 'event.customer.home_geo';
    const value = parseTextValue(textualField[2]!);
    return makeLeaf(fact, 'eq', value);
  }

  const listCondition = atom.match(
    /^(.+?)\s+(is one of|is none of|contains any of these, ignoring case)\s*:?\s*(.+)$/i,
  );
  if (listCondition) {
    const fact = resolveFactPhrase(listCondition[1]!);
    if (fact) {
      const values = parseRuleValueList(listCondition[3]!);
      const operator =
        listCondition[2]!.toLowerCase() === 'is one of'
          ? 'in'
          : listCondition[2]!.toLowerCase() === 'is none of'
            ? 'not_in'
            : 'contains_any';
      return makeLeaf(fact, operator, values);
    }
  }

  const numericBoundary = atom.match(
    /^(.+?)\s+is\s+(-?\d+)(?:\s+taka)?\s+(or more|or less)$/i,
  );
  if (numericBoundary) {
    const fact = resolveFactPhrase(numericBoundary[1]!);
    if (fact) {
      return makeLeaf(
        fact,
        numericBoundary[3]!.toLowerCase() === 'or more' ? 'gte' : 'lte',
        Number(numericBoundary[2]),
      );
    }
  }

  const comparison = atom.match(
    /^(.+?)\s+(is equal to|is not equal to|is something other than|is at least|at least|is at most|at most|is no more than|no more than|is more than|more than|is less than|less than)\s+(.+)$/i,
  );
  if (comparison) {
    const fact = resolveFactPhrase(comparison[1]!);
    if (fact) {
      const phrase = comparison[2]!.toLowerCase();
      const value = parseRuleValue(comparison[3]!);
      const operator =
        phrase === 'is equal to'
          ? 'eq'
          : phrase === 'is not equal to' || phrase === 'is something other than'
            ? 'neq'
            : phrase === 'is at least' || phrase === 'at least'
              ? 'gte'
              : phrase === 'is at most' ||
                  phrase === 'at most' ||
                  phrase === 'is no more than' ||
                  phrase === 'no more than'
                ? 'lte'
                : phrase === 'is more than' || phrase === 'more than'
                  ? 'gt'
                  : 'lt';
      return makeLeaf(fact, operator, value);
    }
  }

  const simpleEquality = atom.match(/^(.+?)\s+is\s+(.+)$/i);
  if (simpleEquality) {
    const fact = resolveFactPhrase(simpleEquality[1]!);
    if (fact) return makeLeaf(fact, 'eq', parseRuleValue(simpleEquality[2]!));
  }

  fail(`Unsupported or malformed condition: ${atom}`);
}

function parseTextValue(source: string): string {
  const quoted = source.match(/^"([^"]*)"$/);
  if (quoted) return quoted[1]!;

  const enumValue = source.toUpperCase();
  if (
    [
      'STUDENT',
      'SALARIED',
      'BUSINESS',
      'ELDERLY',
      'EXPAT_FAMILY',
      'GENERAL',
      '18-25',
      '26-35',
      '36-45',
      '46-59',
      '60+',
    ].includes(enumValue)
  ) {
    return enumValue;
  }
  fail('Text values must be quoted or a documented enum value');
}

function parseCondition(source: string, depth = 1): Condition {
  if (depth > 5) fail('Condition nesting exceeds five levels');
  let text = normalizeText(source);
  text = text.replace(/^if\s+/i, '');
  text = text.replace(/^three things come together:\s*/i, '');
  if (/^one of an empty list of values, which is never true$/i.test(text)) {
    return { any: [] };
  }
  if (
    /^all of an empty list of conditions are met, which is always true$/i.test(
      text,
    )
  ) {
    return { all: [] };
  }
  const negation = text.match(
    /^(?:it is not the case that|it is not true that)\s+(.+)$/i,
  );
  if (negation) return { not: parseCondition(negation[1]!, depth + 1) };

  const nestedAll =
    text.match(/^(.*?),?\s+and on top of both of those either\s+(.+)$/i) ??
    text.match(/^(.*?),?\s+and either\s+(.+)$/i);
  if (nestedAll) {
    const right = splitAtLastOr(nestedAll[2]!);
    if (!right) fail('Malformed either/or condition');
    const left = splitConjunction(nestedAll[1]!);
    if (left.length === 0) fail('Malformed grouped condition');
    const children = left.map((child) => parseCondition(child, depth + 1));
    children.push({
      any: [
        parseCondition(right[0], depth + 2),
        parseCondition(right[1], depth + 2),
      ],
    });
    return { all: children };
  }

  const either = text.match(/^either\s+(.+)$/i);
  if (either) {
    const branches = splitAtLastOr(either[1]!);
    if (!branches) fail('Malformed either/or condition');
    return {
      any: [
        parseCondition(branches[0], depth + 1),
        parseCondition(branches[1], depth + 1),
      ],
    };
  }

  const allOf = text.match(/^(?:all of these|both)\s*:\s*(.+)$/i);
  if (allOf) {
    const children = splitConjunction(allOf[1]!).map((child) =>
      parseCondition(child, depth + 1),
    );
    return { all: children };
  }

  const children = splitConjunction(text);
  if (children.length > 1) {
    return {
      all: children.map((child) => parseCondition(child, depth + 1)),
    };
  }
  return parseAtom(text);
}

function extractRule(text: string, ruleId: string): Omit<CompiledRule, 'id' | 'priority' | 'enabled'> {
  const normalized = normalizeText(text);
  const stopMatch = normalized.match(
    /(?:,\s*and\s+|;\s*|(?:^|[.!?]\s+))(?:(?:once that matches,\s*)?)(?:don't|do not) check any further rules$/i,
  );
  const continueMatch = normalized.match(
    /(?:,\s*and\s+|;\s*|,\s+)keep checking the rest$/i,
  );
  if (!stopMatch && !continueMatch) {
    fail('Rule must state whether to stop or keep checking', ruleId);
  }
  const stop = Boolean(stopMatch);
  const withoutStop = normalized.replace(
    /(?:,\s*and\s+|;\s*|(?:^|[.!?]\s+))(?:(?:once that matches,\s*)?)(?:don't|do not) check any further rules$|(?:,\s*and\s+|;\s*|,\s+)keep checking the rest$/i,
    '',
  );

  const decisionMatch = withoutStop.match(/\b(approve|hold|decline) it\b/i);
  if (!decisionMatch) fail('Rule must state an outcome decision', ruleId);
  const decision = decisionMatch[1]!.toUpperCase() as RuleDecision;
  const reasonMatch = withoutStop.match(
    /\bas an? (account takeover|mule activity|social engineering scam|card testing|dormant reactivation)\b/i,
  );
  const noReason = /\bwith no fraud reason\b/i.test(withoutStop);
  if (!reasonMatch && !noReason) {
    fail('Rule must state a documented fraud reason', ruleId);
  }
  const reason = noReason
    ? 'NONE'
    : REASONS[reasonMatch![1]!.toLowerCase()]!;
  const freeze = /\bfreeze the account\b/i.test(withoutStop);
  if (freeze && decision !== 'DECLINE') {
    fail('Only a decline rule may freeze the account', ruleId);
  }

  let conditionSource: string | undefined;
  const ifThen = withoutStop.match(
    /^if\s+(.+?),\s*(?:then\s+)?(?:approve|hold|decline) it\b/i,
  );
  if (ifThen) conditionSource = ifThen[1];

  if (!conditionSource) {
    const whenGroup = withoutStop.match(
      /\bwhen three things come together:\s*(.+?)(?:\.\s*once that matches|$)/i,
    );
    if (whenGroup) conditionSource = whenGroup[1];
  }

  if (!conditionSource) {
    const when = withoutStop.match(/\bwhen\s+(.+?)(?:,\s*(?:approve|hold|decline) it\b|$)/i);
    if (when) conditionSource = when[1];
  }
  if (!conditionSource) fail('Could not locate a supported condition phrase', ruleId);

  let when: Condition;
  try {
    when = parseCondition(conditionSource);
  } catch (error) {
    if (error instanceof RuleCompilationError) {
      fail(error.message, ruleId);
    }
    throw error;
  }

  return {
    when,
    then: { decision, reason, freeze },
    stop,
  };
}

function validateInput(input: unknown): RuleSetInput {
  if (!isRecord(input)) fail('Ruleset must be an object');
  if (typeof input.version !== 'string') fail('Ruleset version must be a string');
  if (!isRecord(input.default)) fail('Ruleset default must be an object');
  if (
    !isDecision(input.default.decision) ||
    !isReason(input.default.reason)
  ) {
    fail('Ruleset default has an unsupported decision or reason');
  }
  if (!Array.isArray(input.rules)) fail('Ruleset rules must be an array');

  const ids = new Set<string>();
  const rules = input.rules.map((entry) => {
    if (!isRecord(entry)) fail('Each rule must be an object');
    if (
      typeof entry.id !== 'string' ||
      !Number.isSafeInteger(entry.priority) ||
      typeof entry.enabled !== 'boolean' ||
      typeof entry.text !== 'string'
    ) {
      fail('Rule fields have invalid types');
    }
    if (ids.has(entry.id)) fail(`Duplicate rule id: ${entry.id}`, entry.id);
    ids.add(entry.id);
    return {
      id: entry.id,
      priority: entry.priority as number,
      enabled: entry.enabled,
      text: entry.text,
    };
  });

  return {
    version: input.version,
    default: {
      decision: input.default.decision,
      reason: input.default.reason,
    },
    rules,
  };
}

export function compileRuleSet(input: unknown): CompiledRuleSet {
  const ruleset = validateInput(input);
  const rules: CompiledRule[] = ruleset.rules.filter((rule) => rule.enabled).map((rule) => ({
    id: rule.id,
    priority: rule.priority,
    enabled: rule.enabled,
    ...extractRule(rule.text, rule.id),
  }));
  rules.sort(
    (left, right) =>
      left.priority - right.priority || codePointCompare(left.id, right.id),
  );

  return {
    version: ruleset.version,
    default: ruleset.default,
    rules,
  };
}

function compileConditionAtDepth(input: unknown, depth: number): Condition {
  if (depth > 5) fail('Condition nesting exceeds five levels');
  if (!isRecord(input)) fail('Condition must be an object');

  const keys = Object.keys(input);
  if ('all' in input || 'any' in input) {
    if (keys.length !== 1) fail('Condition must have exactly one expression key');
    if ('all' in input) {
      if (!Array.isArray(input.all)) fail('all must be an array');
      return {
        all: input.all.map((child) => compileConditionAtDepth(child, depth + 1)),
      };
    }
    if (!Array.isArray(input.any)) fail('any must be an array');
    return {
      any: input.any.map((child) => compileConditionAtDepth(child, depth + 1)),
    };
  }
  if ('not' in input) {
    if (keys.length !== 1) fail('Condition must have exactly one expression key');
    return { not: compileConditionAtDepth(input.not, depth + 1) };
  }

  if (
    keys.some((key) => key !== 'fact' && key !== 'op' && key !== 'value') ||
    !keys.includes('fact') ||
    !keys.includes('op')
  ) {
    fail('Malformed condition leaf');
  }
  if (
    typeof input.fact !== 'string' ||
    input.fact.length === 0 ||
    typeof input.op !== 'string'
  ) {
    fail('Condition references an unsupported fact or operator');
  }
  if (input.op === 'is_missing') {
    if ('value' in input) fail('is_missing does not accept a value');
    return { fact: input.fact, op: 'is_missing' };
  }
  const supported = [
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'in',
    'not_in',
    'contains_any',
  ];
  if (!supported.includes(input.op)) fail(`Unsupported operator: ${input.op}`);
  return makeLeaf(
    input.fact,
    input.op,
    input.value as RuleValue | readonly RuleValue[] | undefined,
  );
}

export function compileCondition(input: unknown): Condition {
  return compileConditionAtDepth(input, 1);
}
