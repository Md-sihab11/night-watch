import { describe, expect, it } from 'vitest';
import { compileCondition } from '../../src/rules/compiler.js';
import { decide } from '../../src/decision/decision-engine.js';
import type { CompiledRuleSet, RuleDecision } from '../../src/rules/types.js';

function ruleSet(
  outcomes: Array<{
    id: string;
    decision: RuleDecision;
    reason: 'ACCOUNT_TAKEOVER' | 'CARD_TESTING' | 'NONE';
    stop?: boolean;
    freeze?: boolean;
  }>,
): CompiledRuleSet {
  return {
    version: 'R-1',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: outcomes.map((entry, priority) => ({
      id: entry.id,
      priority,
      enabled: true,
      when: compileCondition({ fact: 'event.amount', op: 'gte', value: 1 }),
      then: {
        decision: entry.decision,
        reason: entry.reason,
        freeze: entry.freeze ?? false,
      },
      stop: entry.stop ?? false,
    })),
  };
}

describe('decide', () => {
  it('uses DECLINE > HOLD > APPROVE, filters reasons, and retains every match', () => {
    const result = decide(
      ruleSet([
        { id: 'approve', decision: 'APPROVE', reason: 'NONE' },
        { id: 'hold', decision: 'HOLD', reason: 'CARD_TESTING' },
        { id: 'decline-a', decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' },
        { id: 'decline-b', decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true },
      ]),
      { 'event.amount': 5 },
    );

    expect(result.decision).toBe('DECLINE');
    expect(result.reason_codes).toEqual(['ACCOUNT_TAKEOVER', 'CARD_TESTING']);
    expect(result.matched_rules).toEqual(['approve', 'hold', 'decline-a', 'decline-b']);
    expect(result.freeze).toBe(true);
  });

  it('preserves match order and stop behavior for equal winning decisions', () => {
    const result = decide(
      ruleSet([
        { id: 'first', decision: 'HOLD', reason: 'CARD_TESTING', stop: true },
        { id: 'stopped', decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER' },
      ]),
      { 'event.amount': 10 },
    );

    expect(result.decision).toBe('HOLD');
    expect(result.reason_codes).toEqual(['CARD_TESTING']);
    expect(result.matched_rules).toEqual(['first']);
  });

  it('returns ["NONE"] when NONE is the only reason code', () => {
    const result = decide(
      ruleSet([{ id: 'approve-clean', decision: 'APPROVE', reason: 'NONE' }]),
      { 'event.amount': 5 },
    );

    expect(result.reason_codes).toEqual(['NONE']);
  });

  it('removes NONE when real reason codes are present, preserving everything else in order', () => {
    const result = decide(
      ruleSet([
        { id: 'a-none', decision: 'APPROVE', reason: 'NONE' },
        { id: 'b-card', decision: 'APPROVE', reason: 'CARD_TESTING' },
        { id: 'c-ato', decision: 'APPROVE', reason: 'ACCOUNT_TAKEOVER' },
      ]),
      { 'event.amount': 5 },
    );

    // input reasons: ["NONE", "CARD_TESTING", "ACCOUNT_TAKEOVER"]
    // output reasons: ["CARD_TESTING", "ACCOUNT_TAKEOVER"]
    expect(result.reason_codes).toEqual(['CARD_TESTING', 'ACCOUNT_TAKEOVER']);
    expect(result.reason_codes).not.toContain('NONE');
    expect(result.matched_rules).toEqual(['a-none', 'b-card', 'c-ato']); // matching untouched
  });

  it('uses the default outcome when no rules match', () => {
    const result = decide(ruleSet([]), { 'event.amount': 0 });

    expect(result).toMatchObject({
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      freeze: false,
    });
  });
});
