import { evaluateRuleSet } from '../rules/evaluator.js';
import type {
  CompiledRuleSet,
  FactValues,
  RuleDecision,
  RuleEvaluation,
  RuleReason,
} from '../rules/types.js';

export interface DecisionResult {
  decision: RuleDecision;
  reason_codes: RuleReason[];
  matched_rules: string[];
  winning_rules: string[];
  freeze: boolean;
  facts: RuleEvaluation['facts'];
}

const PRECEDENCE: Readonly<Record<RuleDecision, number>> = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

/**
 * Evaluates in the compiled rule order, preserving stop behavior, then chooses
 * the strictest decision among all rules that actually matched.
 */
export function decide(
  ruleset: CompiledRuleSet,
  facts: FactValues,
): DecisionResult {
  const evaluation = evaluateRuleSet(ruleset, facts);
  if (evaluation.matchedRules.length === 0) {
    return {
      decision: ruleset.default.decision,
      reason_codes: [ruleset.default.reason],
      matched_rules: [],
      winning_rules: [],
      freeze: false,
      facts: evaluation.facts,
    };
  }

  const winningDecision = evaluation.matchedRules.reduce<RuleDecision>(
    (winner, match) =>
      PRECEDENCE[match.outcome.decision] > PRECEDENCE[winner]
        ? match.outcome.decision
        : winner,
    'APPROVE',
  );
  const winningMatches = evaluation.matchedRules.filter(
    (match) => match.outcome.decision === winningDecision,
  );

  return {
    decision: winningDecision,
    reason_codes: winningMatches.map((match) => match.outcome.reason),
    matched_rules: evaluation.matchedRules.map((match) => match.id),
    winning_rules: winningMatches.map((match) => match.id),
    freeze:
      winningDecision === 'DECLINE' &&
      winningMatches.some((match) => match.outcome.freeze),
    facts: evaluation.facts,
  };
}
