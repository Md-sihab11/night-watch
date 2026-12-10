import { getFactType } from './keywords.js';
import type {
  CompiledRuleSet,
  Condition,
  FactValues,
  RuleEvaluation,
  RuleOutcome,
  RuleValue,
} from './types.js';

type LeafCondition = Extract<Condition, { fact: string }>;

function isMissing(value: unknown): boolean {
  return value === undefined || value === null;
}

function validFactValue(fact: string, value: unknown): value is RuleValue {
  const type = getFactType(fact);
  if (type === undefined) return false;
  if (type === 'number') {
    return typeof value === 'number' && Number.isSafeInteger(value);
  }
  return typeof value === type;
}

function equalSameType(left: unknown, right: unknown): boolean {
  return typeof left === typeof right && left === right;
}

function evaluateLeaf(condition: LeafCondition, value: unknown): boolean {
  if (getFactType(condition.fact) === undefined) {
    return condition.op === 'is_missing';
  }
  if (condition.op === 'is_missing') return isMissing(value);
  if (isMissing(value) || !validFactValue(condition.fact, value)) return false;

  switch (condition.op) {
    case 'eq':
      return equalSameType(value, condition.value);
    case 'neq':
      return equalSameType(value, condition.value)
        ? false
        : typeof value === typeof condition.value;
    case 'gt':
      return typeof value === 'number' &&
        typeof condition.value === 'number' &&
        value > condition.value;
    case 'gte':
      return typeof value === 'number' &&
        typeof condition.value === 'number' &&
        value >= condition.value;
    case 'lt':
      return typeof value === 'number' &&
        typeof condition.value === 'number' &&
        value < condition.value;
    case 'lte':
      return typeof value === 'number' &&
        typeof condition.value === 'number' &&
        value <= condition.value;
    case 'in':
      return Array.isArray(condition.value) &&
        condition.value.some((entry) => equalSameType(value, entry));
    case 'not_in':
      return Array.isArray(condition.value) &&
        !condition.value.some((entry) => equalSameType(value, entry));
    case 'contains_any':
      return typeof value === 'string' &&
        Array.isArray(condition.value) &&
        condition.value.some(
          (entry) =>
            typeof entry === 'string' &&
            value.normalize('NFC').toLowerCase().includes(
              entry.normalize('NFC').toLowerCase(),
            ),
        );
    default:
      return false;
  }
}

function evaluateCondition(condition: Condition, facts: FactValues): boolean {
  if ('fact' in condition) {
    return evaluateLeaf(condition, facts[condition.fact]);
  }
  if ('all' in condition) {
    return condition.all.every((child) => evaluateCondition(child, facts));
  }
  if ('any' in condition) {
    return condition.any.some((child) => evaluateCondition(child, facts));
  }
  return !evaluateCondition(condition.not, facts);
}

function collectFacts(condition: Condition, source: FactValues, target: Record<string, RuleValue | null>): void {
  if ('fact' in condition) {
    const value = source[condition.fact];
    target[condition.fact] =
      getFactType(condition.fact) === undefined ||
      isMissing(value) ||
      !validFactValue(condition.fact, value)
        ? null
        : value;
    return;
  }
  if ('all' in condition) {
    for (const child of condition.all) collectFacts(child, source, target);
    return;
  }
  if ('any' in condition) {
    for (const child of condition.any) collectFacts(child, source, target);
    return;
  }
  collectFacts(condition.not, source, target);
}

function sameOutcome(left: RuleOutcome, right: RuleOutcome): boolean {
  return (
    left.decision === right.decision &&
    left.reason === right.reason &&
    left.freeze === right.freeze
  );
}

export function evaluateRuleSet(
  ruleset: CompiledRuleSet,
  suppliedFacts: FactValues,
): RuleEvaluation {
  const facts: Record<string, RuleValue | null> = Object.create(null);
  const enabledRules = ruleset.rules.filter((rule) => rule.enabled);
  for (const rule of enabledRules) {
    collectFacts(rule.when, suppliedFacts, facts);
  }

  const matchedRules = [];
  for (const rule of enabledRules) {
    if (!evaluateCondition(rule.when, suppliedFacts)) continue;
    matchedRules.push({
      id: rule.id,
      outcome: rule.then,
      stop: rule.stop,
    });
    if (rule.stop) break;
  }

  if (matchedRules.length === 0) {
    return {
      status: 'no_match',
      outcome: { ...ruleset.default, freeze: false },
      matchedRules,
      facts,
    };
  }

  const firstOutcome = matchedRules[0]!.outcome;
  const allSameOutcome = matchedRules.every((match) =>
    sameOutcome(firstOutcome, match.outcome),
  );
  return {
    status: matchedRules.length > 1 && !allSameOutcome ? 'ambiguous' : 'matched',
    outcome: allSameOutcome ? firstOutcome : null,
    matchedRules,
    facts,
  };
}
