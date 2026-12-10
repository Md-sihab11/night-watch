import { describe, expect, it } from 'vitest';
import {
  compileCondition,
  compileRuleSet,
} from '../../src/rules/compiler.js';
import { evaluateRuleSet } from '../../src/rules/evaluator.js';
import type { Condition, FactValues } from '../../src/rules/types.js';

function matches(condition: Condition, facts: FactValues): boolean {
  return (
    evaluateRuleSet(
      {
        version: 'R',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R',
            priority: 1,
            enabled: true,
            when: condition,
            then: { decision: 'HOLD', reason: 'NONE', freeze: false },
            stop: false,
          },
        ],
      },
      facts,
    ).matchedRules.length > 0
  );
}

describe('evaluateRuleSet', () => {
  it('evaluates nested all/any/not conditions and stops after a matching stop rule', () => {
    const ruleset = compileRuleSet({
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-1',
          priority: 1,
          enabled: true,
          text: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
        },
        {
          id: 'R-2',
          priority: 2,
          enabled: true,
          text: 'If the amount is at least 1 Taka, approve it with no fraud reason, and keep checking the rest.',
        },
      ],
    });
    const nested = compileCondition({
      not: {
        any: [
          { fact: 'event.success', op: 'eq', value: true },
          { fact: 'event.amount', op: 'lt', value: 0 },
        ],
      },
    });
    expect(nested).toEqual({
      not: {
        any: [
          { fact: 'event.success', op: 'eq', value: true },
          { fact: 'event.amount', op: 'lt', value: 0 },
        ],
      },
    });
    expect(matches(nested, { 'event.success': false, 'event.amount': 1 })).toBe(
      true,
    );
    expect(matches(nested, { 'event.success': true, 'event.amount': 1 })).toBe(
      false,
    );

    const result = evaluateRuleSet(ruleset, {
      'f.mins_since_sim_swap': 60,
      'counterparty.is_new': true,
      'event.amount': 50000,
      'f.out_count_10m': 0,
    });

    expect(result.status).toBe('matched');
    expect(result.matchedRules.map(({ id }) => id)).toEqual(['R-1']);
    expect(result.outcome).toEqual({
      decision: 'DECLINE',
      reason: 'ACCOUNT_TAKEOVER',
      freeze: true,
    });
    expect(result.facts['f.mins_since_sim_swap']).toBe(60);
  });

  it('treats missing/null/type-mismatched values as false except for is_missing', () => {
    const compiled = compileCondition({
      all: [
        { fact: 'event.amount', op: 'neq', value: 4 },
        { fact: 'event.memo', op: 'not_in', value: ['fraud'] },
      ],
    });
    const missingCheck = compileCondition({
      fact: 'event.memo',
      op: 'is_missing',
    });

    expect(evaluateRuleSet(
      {
        version: 'R',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R',
            priority: 1,
            enabled: true,
            when: compiled,
            then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false },
            stop: false,
          },
        ],
      },
      { 'event.amount': null },
    ).status).toBe('no_match');

    expect(evaluateRuleSet(
      {
        version: 'R',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'M',
            priority: 1,
            enabled: true,
            when: missingCheck,
            then: { decision: 'HOLD', reason: 'NONE', freeze: false },
            stop: false,
          },
        ],
      },
      { 'event.memo': null },
    ).matchedRules).toHaveLength(1);
  });

  it('implements strict equality, numeric boundaries, and list membership', () => {
    expect(
      matches(
        compileCondition({ fact: 'event.amount', op: 'eq', value: 10 }),
        { 'event.amount': 10 },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({ fact: 'event.amount', op: 'neq', value: 9 }),
        { 'event.amount': 10 },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({ fact: 'event.amount', op: 'gt', value: 9 }),
        { 'event.amount': 10 },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({ fact: 'event.amount', op: 'lt', value: 11 }),
        { 'event.amount': 10 },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({ fact: 'event.amount', op: 'lte', value: 10 }),
        { 'event.amount': 10 },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({
          fact: 'event.customer.segment',
          op: 'in',
          value: [1, 'SALARIED'],
        }),
        { 'event.customer.segment': 'SALARIED' },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({
          fact: 'event.customer.segment',
          op: 'not_in',
          value: ['STUDENT'],
        }),
        { 'event.customer.segment': 'SALARIED' },
      ),
    ).toBe(true);
    expect(
      matches(
        compileCondition({
          fact: 'event.customer.segment',
          op: 'in',
          value: [],
        }),
        { 'event.customer.segment': 'SALARIED' },
      ),
    ).toBe(false);
    expect(
      matches(
        compileCondition({
          fact: 'event.customer.segment',
          op: 'not_in',
          value: [],
        }),
        { 'event.customer.segment': 'SALARIED' },
      ),
    ).toBe(true);

  });

  it('treats undocumented facts as missing regardless of supplied data', () => {
    const unknownMissing = compileCondition({
      fact: 'f.unpublished_score',
      op: 'is_missing',
    });
    const ruleset = {
      version: 'R',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [
        {
          id: 'R',
          priority: 1,
          enabled: true,
          when: unknownMissing,
          then: {
            decision: 'HOLD' as const,
            reason: 'NONE' as const,
            freeze: false,
          },
          stop: false,
        },
      ],
    };

    const result = evaluateRuleSet(ruleset, { 'f.unpublished_score': 99 });
    expect(result.status).toBe('matched');
    expect(result.facts['f.unpublished_score']).toBeNull();
  });

  it('does not treat booleans as numbers and includes the numeric boundary', () => {
    const condition = compileCondition({
      fact: 'event.amount',
      op: 'gte',
      value: 5000000000,
    });
    const makeSet = (when: typeof condition) => ({
      version: 'R',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [
        {
          id: 'R',
          priority: 1,
          enabled: true,
          when,
          then: { decision: 'DECLINE' as const, reason: 'CARD_TESTING' as const, freeze: false },
          stop: false,
        },
      ],
    });

    expect(
      evaluateRuleSet(makeSet(condition), { 'event.amount': 5000000000 }).status,
    ).toBe('matched');
    expect(evaluateRuleSet(makeSet(condition), { 'event.amount': true }).status).toBe(
      'no_match',
    );
  });

  it('uses exact array membership and Unicode-normalized contains_any', () => {
    const inCondition = compileCondition({
      fact: 'event.customer.segment',
      op: 'in',
      value: ['STUDENT', 'SALARIED'],
    });
    const containsCondition = compileCondition({
      fact: 'event.memo',
      op: 'contains_any',
      value: ['é'],
    });
    const makeRuleSet = (when: typeof inCondition) => ({
      version: 'R',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [
        {
          id: 'R',
          priority: 1,
          enabled: true,
          when,
          then: { decision: 'HOLD' as const, reason: 'NONE' as const, freeze: false },
          stop: false,
        },
      ],
    });

    expect(
      evaluateRuleSet(makeRuleSet(inCondition), {
        'event.customer.segment': 'SALARIED',
      }).status,
    ).toBe('matched');
    expect(
      evaluateRuleSet(makeRuleSet(containsCondition), {
        'event.memo': 'cafe\u0301',
      }).status,
    ).toBe('matched');
  });

  it('returns all non-stopping matches and marks conflicting outcomes unresolved', () => {
    const ruleset = {
      version: 'R',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [
        {
          id: 'A',
          priority: 1,
          enabled: true,
          when: compileCondition({ fact: 'event.amount', op: 'gte', value: 1 }),
          then: { decision: 'HOLD' as const, reason: 'NONE' as const, freeze: false },
          stop: false,
        },
        {
          id: 'B',
          priority: 2,
          enabled: true,
          when: compileCondition({ fact: 'event.amount', op: 'gte', value: 1 }),
          then: {
            decision: 'DECLINE' as const,
            reason: 'CARD_TESTING' as const,
            freeze: false,
          },
          stop: false,
        },
      ],
    };

    const result = evaluateRuleSet(ruleset, { 'event.amount': 1 });
    expect(result.status).toBe('ambiguous');
    expect(result.outcome).toBeNull();
    expect(result.matchedRules.map(({ id }) => id)).toEqual(['A', 'B']);
  });

  it('evaluates empty all/any according to the specification', () => {
    const ruleset = {
      version: 'R',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [
        {
          id: 'A',
          priority: 1,
          enabled: true,
          when: compileCondition({ all: [] }),
          then: { decision: 'HOLD' as const, reason: 'NONE' as const, freeze: false },
          stop: false,
        },
        {
          id: 'B',
          priority: 2,
          enabled: true,
          when: compileCondition({ any: [] }),
          then: {
            decision: 'DECLINE' as const,
            reason: 'CARD_TESTING' as const,
            freeze: false,
          },
          stop: false,
        },
      ],
    };

    const result = evaluateRuleSet(ruleset, {});
    expect(result.matchedRules.map(({ id }) => id)).toEqual(['A']);
  });

  it('uses the default outcome when no enabled rule matches', () => {
    const ruleset = {
      version: 'R',
      default: { decision: 'APPROVE' as const, reason: 'NONE' as const },
      rules: [
        {
          id: 'disabled',
          priority: 1,
          enabled: false,
          when: compileCondition({ fact: 'event.amount', op: 'gte', value: 1 }),
          then: {
            decision: 'DECLINE' as const,
            reason: 'CARD_TESTING' as const,
            freeze: true,
          },
          stop: true,
        },
      ],
    };

    const result = evaluateRuleSet(ruleset, { 'event.amount': 10 });
    expect(result.status).toBe('no_match');
    expect(result.outcome).toEqual({
      decision: 'APPROVE',
      reason: 'NONE',
      freeze: false,
    });
    expect(result.facts).toEqual({});
  });
});
