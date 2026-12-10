import { describe, expect, it } from 'vitest';
import {
  compileCondition,
  compileRuleSet,
  RuleCompilationError,
} from '../../src/rules/compiler.js';

describe('compileRuleSet', () => {
  it('compiles a documented nested account-takeover rule', () => {
    const compiled = compileRuleSet({
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ATO-02',
          priority: 10,
          enabled: true,
          text: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
        },
      ],
    });

    expect(compiled.rules[0]).toEqual({
      id: 'R-ATO-02',
      priority: 10,
      enabled: true,
      when: {
        all: [
          {
            fact: 'f.mins_since_sim_swap',
            op: 'lte',
            value: 60,
          },
          {
            fact: 'counterparty.is_new',
            op: 'eq',
            value: true,
          },
          {
            any: [
              { fact: 'event.amount', op: 'gte', value: 50000 },
              { fact: 'f.out_count_10m', op: 'gte', value: 1 },
            ],
          },
        ],
      },
      then: {
        decision: 'DECLINE',
        reason: 'ACCOUNT_TAKEOVER',
        freeze: true,
      },
      stop: true,
    });
  });

  it('compiles the alternate documented ordering and keeps evaluating', () => {
    const compiled = compileRuleSet({
      version: 'R-2',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ATO-03',
          priority: 20,
          enabled: true,
          text: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.",
        },
      ],
    });

    expect(compiled.rules[0]).toMatchObject({
      when: {
        all: [
          { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
        ],
      },
      then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
      stop: false,
    });
  });

  it('compiles an outcome-first grouped rule and its stop-on-match wording', () => {
    const compiled = compileRuleSet({
      version: 'R-2',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ATO-02',
          priority: 10,
          enabled: true,
          text: "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.",
        },
      ],
    });

    expect(compiled.rules[0]).toMatchObject({
      when: {
        all: [
          { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
          { fact: 'counterparty.is_new', op: 'eq', value: true },
          {
            any: [
              { fact: 'event.amount', op: 'gte', value: 50000 },
              { fact: 'f.out_count_10m', op: 'gte', value: 1 },
            ],
          },
        ],
      },
      stop: true,
    });
  });

  it('compiles documented list, substring, and missing-value conditions', () => {
    const listRule = compileRuleSet({
      version: 'R',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'list',
          priority: 1,
          enabled: true,
          text: "If the customer's segment is one of: STUDENT, SALARIED, then hold it with no fraud reason, and keep checking the rest.",
        },
        {
          id: 'memo',
          priority: 2,
          enabled: true,
          text: 'If the memo contains any of these, ignoring case: "café", "BONUS", hold it with no fraud reason, and keep checking the rest.',
        },
        {
          id: 'missing',
          priority: 3,
          enabled: true,
          text: 'If the memo is missing or null, hold it with no fraud reason, and keep checking the rest.',
        },
      ],
    });

    expect(listRule.rules.map(({ when }) => when)).toEqual([
      {
        fact: 'event.customer.segment',
        op: 'in',
        value: ['STUDENT', 'SALARIED'],
      },
      {
        fact: 'event.memo',
        op: 'contains_any',
        value: ['café', 'BONUS'],
      },
      { fact: 'event.memo', op: 'is_missing' },
    ]);
  });

  it('sorts compiled rules by priority and then code-point id', () => {
    const compiled = compileRuleSet({
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'B',
          priority: 1,
          enabled: true,
          text: 'If the amount is at least 1 Taka, approve it with no fraud reason, and keep checking the rest.',
        },
        {
          id: 'A',
          priority: 1,
          enabled: true,
          text: 'If the amount is at least 1 Taka, approve it with no fraud reason, and keep checking the rest.',
        },
      ],
    });

    expect(compiled.rules.map((rule) => rule.id)).toEqual(['A', 'B']);
  });

  it('skips disabled rules without compiling their text', () => {
    const compiled = compileRuleSet({
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'disabled',
          priority: 1,
          enabled: false,
          text: 'Not a supported rule.',
        },
      ],
    });

    expect(compiled.rules).toEqual([]);
  });

  it('fails closed on unsupported or incomplete rule text', () => {
    expect(() =>
      compileRuleSet({
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [
          {
            id: 'R-1',
            priority: 1,
            enabled: true,
            text: 'Decline it as a card testing when the transaction looks suspicious.',
          },
        ],
      }),
    ).toThrow(RuleCompilationError);
  });

  it('treats unknown keywords as missing and rejects unsupported operators', () => {
    expect(() =>
      compileCondition({
        fact: 'event.amount',
        op: 'between',
        value: [1, 2],
      }),
    ).toThrow(/unsupported operator/i);
  });

  it('accepts null as a JSON comparison value', () => {
    expect(
      compileCondition({ fact: 'event.memo', op: 'eq', value: null }),
    ).toEqual({ fact: 'event.memo', op: 'eq', value: null });
  });

  it('validates operator-specific values', () => {
    expect(() =>
      compileCondition({
        fact: 'event.amount',
        op: 'contains_any',
        value: [1],
      }),
    ).toThrow(/requires string values/i);
    expect(
      compileCondition({
        fact: 'event.amount',
        op: 'contains_any',
        value: ['1'],
      }),
    ).toEqual({ fact: 'event.amount', op: 'contains_any', value: ['1'] });
  });

  it('accepts at most five condition levels', () => {
    let valid: unknown = { fact: 'event.amount', op: 'gte', value: 1 };
    for (let index = 0; index < 4; index += 1) valid = { not: valid };
    expect(() => compileCondition(valid)).not.toThrow();

    const tooDeep = { not: valid };
    expect(() => compileCondition(tooDeep)).toThrow(/five levels/i);
  });
});
