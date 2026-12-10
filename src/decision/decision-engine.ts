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

const NONE_REASON = 'NONE';

/**
 * Clarification: `NONE` means "no real reason", never a reason alongside real
 * ones. `NONE` alone stays `["NONE"]`; when any other reason code is present,
 * `NONE` is removed. Every other reason code is preserved unchanged, in order.
 */
function finalizeReasonCodes(codes: readonly RuleReason[]): RuleReason[] {
  return codes.some((code) => code !== NONE_REASON)
    ? codes.filter((code) => code !== NONE_REASON)
    : ['NONE'];
}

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
      reason_codes: finalizeReasonCodes([ruleset.default.reason]),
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
    reason_codes: finalizeReasonCodes(winningMatches.map((match) => match.outcome.reason)),
    matched_rules: evaluation.matchedRules.map((match) => match.id),
    winning_rules: winningMatches.map((match) => match.id),
    freeze:
      winningDecision === 'DECLINE' &&
      winningMatches.some((match) => match.outcome.freeze),
    facts: evaluation.facts,
  };
}
