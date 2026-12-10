import { compileRuleSet } from '../rules/compiler.js';
import type { HistoryEvent, MoneyOutEvent } from '../history/feature-resolver.js';
import { resolveFeatures } from '../history/feature-resolver.js';
import { decide, type DecisionResult } from './decision-engine.js';

export interface MoneyOutEvaluationInput {
  event: MoneyOutEvent;
  ruleset: unknown;
  history: readonly HistoryEvent[];
  accountBalance?: number;
}

/** Compiles the session rules, resolves the event's facts, then decides. */
export function evaluateMoneyOutRules(input: MoneyOutEvaluationInput): DecisionResult {
  const compiledRules = compileRuleSet(input.ruleset);
  const facts = resolveFeatures(input.event, input.history, {
    accountBalance: input.accountBalance,
  });
  return decide(compiledRules, facts);
}
