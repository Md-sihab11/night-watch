export type RuleDecision = 'APPROVE' | 'HOLD' | 'DECLINE';

export type RuleReason =
  | 'ACCOUNT_TAKEOVER'
  | 'MULE_ACTIVITY'
  | 'SOCIAL_ENGINEERING_SCAM'
  | 'CARD_TESTING'
  | 'DORMANT_REACTIVATION'
  | 'NONE';

export type RuleValue = string | number | boolean | null;

export type ComparisonOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains_any';

export type Condition =
  | {
      fact: string;
      op: ComparisonOperator;
      value: RuleValue | readonly RuleValue[];
    }
  | { fact: string; op: 'is_missing' }
  | { all: readonly Condition[] }
  | { any: readonly Condition[] }
  | { not: Condition };

export interface RuleOutcome {
  decision: RuleDecision;
  reason: RuleReason;
  freeze: boolean;
}

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: Condition;
  then: RuleOutcome;
  stop: boolean;
}

export interface CompiledRuleSet {
  version: string;
  default: Omit<RuleOutcome, 'freeze'>;
  rules: readonly CompiledRule[];
}

export interface RuleMatch {
  id: string;
  outcome: RuleOutcome;
  stop: boolean;
}

export interface RuleEvaluation {
  status: 'no_match' | 'matched' | 'ambiguous';
  outcome: RuleOutcome | null;
  matchedRules: readonly RuleMatch[];
  facts: Readonly<Record<string, RuleValue | null>>;
}

export type FactValues = Readonly<Record<string, unknown>>;
