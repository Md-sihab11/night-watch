import { compileRuleSet, RuleCompilationError } from '../rules/compiler.js';
import { dhakaHourKey } from '../repositories/hold-usage.repository.js';
import type { RepositoryOptions } from '../repositories/common.js';
import type { AccountRepository } from '../repositories/account.repository.js';
import type { CounterpartyRepository } from '../repositories/counterparty.repository.js';
import type { EventRepository } from '../repositories/event.repository.js';
import type { HoldRepository } from '../repositories/hold.repository.js';
import type { HoldUsageRepository } from '../repositories/hold-usage.repository.js';
import type { LedgerRepository } from '../repositories/ledger.repository.js';
import type { SessionRepository } from '../repositories/session.repository.js';
import { withTransaction } from '../db/transaction.js';
import type {
  EventPreflight,
  EventProcessor,
  ProcessorResult,
} from '../ordering/engine.js';
import type { NightEvent } from '../validators/event.schemas.js';
import type { StoredResponse } from '../db/documents.js';
import type { HistoryRepository } from '../history/history.repository.js';
import type { MoneyOutEvent } from '../history/feature-resolver.js';
import { evaluateMoneyOutRules } from './evaluate-money-out.js';

type TransactionRunner = <T>(
  work: (options: RepositoryOptions) => Promise<T>,
) => Promise<T>;

export interface DecisionProcessorDependencies {
  repositories: DecisionProcessorRepositories;
  history: Pick<HistoryRepository, 'findProcessedBefore'>;
  transaction?: TransactionRunner;
}

export interface DecisionProcessorRepositories {
  sessions: Pick<SessionRepository, 'findBySessionId' | 'updateRules' | 'markEnded'>;
  accounts: Pick<
    AccountRepository,
    | 'exists'
    | 'findByAccountId'
    | 'adjustBalance'
    | 'conditionalUpdate'
    | 'setFrozen'
  >;
  events: Pick<EventRepository, 'findBySeq' | 'recordAnswer'>;
  holds: Pick<HoldRepository, 'insert' | 'findOpen' | 'compareAndResolve'>;
  counterparties: Pick<CounterpartyRepository, 'markConfirmedFraud'>;
  holdUsage: Pick<HoldUsageRepository, 'tryConsumeCapacity'>;
  ledgerEntries: Pick<LedgerRepository, 'insert'>;
}

const MONEY_OUT_TYPES = new Set([
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
]);

function isMoneyOut(event: NightEvent): event is MoneyOutEvent {
  return MONEY_OUT_TYPES.has(event.type);
}

function moneyAccountId(event: NightEvent): string | null {
  switch (event.type) {
    case 'SALARY_CREDIT':
    case 'REMITTANCE_IN':
    case 'TRANSFER':
    case 'MFS_CASHOUT':
    case 'CARD_TXN':
    case 'BILL_PAY':
      return event.account_id;
    default:
      return null;
  }
}

/** Performs account checks before M4 persists the event or consumes its seq. */
export function createAccountPreflight(
  repositories: { accounts: Pick<AccountRepository, 'exists'> },
): EventPreflight {
  return async (event) => {
    const accountId = moneyAccountId(event);
    if (
      accountId !== null &&
      !(await repositories.accounts.exists(event.session_id, accountId))
    ) {
      return { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } };
    }

    if (
      event.type === 'TRANSFER' &&
      event.rail === 'INTERNAL' &&
      !(await repositories.accounts.exists(
        event.session_id,
        event.counterparty.account_id,
      ))
    ) {
      return { status: 400, body: { error: 'UNKNOWN_ACCOUNT' } };
    }
    return null;
  };
}

function ack(): StoredResponse {
  return {
    decision: 'ACK',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
  };
}

function errorResult(error: 'ACCOUNT_FROZEN' | 'INSUFFICIENT_FUNDS'): StoredResponse {
  return {
    decision: 'DECLINE',
    reason_codes: [error],
    matched_rules: [],
    actions: [],
  };
}

function formatFacts(
  facts: Readonly<Record<string, number | boolean | string | null>>,
): string {
  const factText = Object.entries(facts)
    .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
    .join(', ');
  return factText || 'none';
}

function ruleExplanation(
  decision: string,
  winningRules: readonly string[],
  reasonCodes: readonly string[],
  facts: Readonly<Record<string, number | boolean | string | null>>,
): string {
  const source = winningRules.length > 0
    ? `by ${winningRules.join(', ')}`
    : 'by the default rule';
  return `${decision} ${source} (${reasonCodes.join(', ')}); facts: ${formatFacts(facts)}.`;
}

async function applyMoneyIn(
  event: Extract<NightEvent, { type: 'SALARY_CREDIT' | 'REMITTANCE_IN' }>,
  repositories: DecisionProcessorRepositories,
  options: RepositoryOptions,
): Promise<StoredResponse> {
  const credited = await repositories.accounts.adjustBalance(
    event.session_id,
    event.account_id,
    event.amount,
    options,
  );
  if (credited === null) throw new Error('Preflight account disappeared during credit');

  await repositories.ledgerEntries.insert(
    {
      session_id: event.session_id,
      seq: event.seq,
      account_id: event.account_id,
      kind: 'CREDIT',
      amount: event.amount,
      balance_after: credited.balance,
    },
    options,
  );

  return {
    decision: 'APPROVE',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
    balance_after: credited.balance,
    explanation: `APPROVE: credited ${event.amount} to ${event.account_id}; balance_after=${credited.balance}.`,
  };
}

async function applyMoneyOut(
  event: MoneyOutEvent,
  sessionRules: unknown,
  holdCapacityPerHour: number,
  repositories: DecisionProcessorRepositories,
  history: Pick<HistoryRepository, 'findProcessedBefore'>,
  options: RepositoryOptions,
): Promise<StoredResponse> {
  const account = await repositories.accounts.findByAccountId(
    event.session_id,
    event.account_id,
    options,
  );
  if (account === null) throw new Error('Preflight account disappeared during decision');

  if (account.frozen) {
    const response = errorResult('ACCOUNT_FROZEN');
    response.balance_after = account.balance;
    response.explanation = `DECLINE (ACCOUNT_FROZEN); balance_after=${account.balance}.`;
    return response;
  }
  if (account.balance < event.amount) {
    const response = errorResult('INSUFFICIENT_FUNDS');
    response.balance_after = account.balance;
    response.explanation = `DECLINE (INSUFFICIENT_FUNDS); balance_after=${account.balance}.`;
    return response;
  }

  const pastEvents = await history.findProcessedBefore(
    event.session_id,
    event.seq,
    options,
  );
  const ruleDecision = evaluateMoneyOutRules({
    event,
    ruleset: sessionRules,
    history: pastEvents,
    accountBalance: account.balance,
  });

  let decision = ruleDecision.decision;
  let reasonCodes: string[] = ruleDecision.reason_codes;
  let holdWasConverted = false;
  if (decision === 'HOLD') {
    const capacityAvailable = await repositories.holdUsage.tryConsumeCapacity(
      event.session_id,
      dhakaHourKey(event.ts),
      holdCapacityPerHour,
      options,
    );
    if (!capacityAvailable) {
      decision = 'APPROVE';
      reasonCodes = ['HOLD_CAPACITY_EXCEEDED'];
      holdWasConverted = true;
    }
  }

  let actions: StoredResponse['actions'] = [];
  if (decision === 'DECLINE') {
    if (ruleDecision.freeze) {
      await repositories.accounts.setFrozen(
        event.session_id,
        event.account_id,
        options,
      );
      actions = [{ type: 'FREEZE', account_id: event.account_id }];
    }
    return {
      decision,
      reason_codes: reasonCodes,
      matched_rules: ruleDecision.matched_rules,
      actions,
      balance_after: account.balance,
      facts: ruleDecision.facts,
      explanation: ruleExplanation(
        decision,
        ruleDecision.winning_rules,
        reasonCodes,
        ruleDecision.facts,
      ),
    };
  }

  const debited = await repositories.accounts.conditionalUpdate(
    event.session_id,
    event.account_id,
    { balance: { $gte: event.amount }, frozen: false },
    { $inc: { balance: -event.amount } },
    options,
  );
  if (debited === null) throw new Error('Money-out account changed during ordered processing');

  await repositories.ledgerEntries.insert(
    {
      session_id: event.session_id,
      seq: event.seq,
      account_id: event.account_id,
      kind: 'DEBIT',
      amount: event.amount,
      balance_after: debited.balance,
    },
    options,
  );

  let senderBalance = debited.balance;
  if (decision === 'HOLD') {
    await repositories.holds.insert(
      {
        session_id: event.session_id,
        ref_seq: event.seq,
        account_id: event.account_id,
        amount: event.amount,
      },
      options,
    );
  } else if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
    const credited = await repositories.accounts.adjustBalance(
      event.session_id,
      event.counterparty.account_id,
      event.amount,
      options,
    );
    if (credited === null) throw new Error('Internal transfer recipient disappeared');
    await repositories.ledgerEntries.insert(
      {
        session_id: event.session_id,
        seq: event.seq,
        account_id: event.counterparty.account_id,
        kind: 'CREDIT',
        amount: event.amount,
        balance_after: credited.balance,
      },
      options,
    );
    if (event.counterparty.account_id === event.account_id) {
      senderBalance = credited.balance;
    }
  }

  return {
    decision,
    reason_codes: reasonCodes,
    matched_rules: ruleDecision.matched_rules,
    actions,
    balance_after: senderBalance,
    facts: ruleDecision.facts,
    explanation: holdWasConverted
      ? `APPROVE (HOLD_CAPACITY_EXCEEDED); facts: ${formatFacts(ruleDecision.facts)}.`
      : ruleExplanation(
          decision,
          ruleDecision.winning_rules,
          reasonCodes,
          ruleDecision.facts,
        ),
  };
}

async function processAnalystVerdict(
  event: Extract<NightEvent, { type: 'ANALYST_VERDICT' }>,
  repositories: DecisionProcessorRepositories,
  options: RepositoryOptions,
): Promise<StoredResponse> {
  const target = await repositories.events.findBySeq(
    event.session_id,
    event.ref_seq,
    options,
  );
  const openHold = await repositories.holds.findOpen(
    event.session_id,
    event.ref_seq,
    options,
  );

  if (openHold !== null) {
    if (target === null) throw new Error('Open hold has no referenced event');
    const status = event.verdict === 'FRAUD' ? 'RELEASED' : 'CAPTURED';
    const resolved = await repositories.holds.compareAndResolve(
      event.session_id,
      event.ref_seq,
      status,
      event.seq,
      new Date(event.ts),
      options,
    );

    if (resolved !== null && event.verdict === 'FRAUD') {
      const released = await repositories.accounts.adjustBalance(
        event.session_id,
        resolved.account_id,
        resolved.amount,
        options,
      );
      if (released === null) throw new Error('Held account disappeared during release');
      await repositories.ledgerEntries.insert(
        {
          session_id: event.session_id,
          seq: event.seq,
          account_id: resolved.account_id,
          kind: 'CREDIT',
          amount: resolved.amount,
          balance_after: released.balance,
        },
        options,
      );
    } else if (
      resolved !== null &&
      event.verdict === 'LEGIT' &&
      target.payload.type === 'TRANSFER' &&
      target.payload.rail === 'INTERNAL'
    ) {
      const credited = await repositories.accounts.adjustBalance(
        event.session_id,
        target.payload.counterparty.account_id,
        resolved.amount,
        options,
      );
      if (credited === null) throw new Error('Internal recipient disappeared during capture');
      await repositories.ledgerEntries.insert(
        {
          session_id: event.session_id,
          seq: event.seq,
          account_id: target.payload.counterparty.account_id,
          kind: 'CREDIT',
          amount: resolved.amount,
          balance_after: credited.balance,
        },
        options,
      );
    }
  }

  if (
    event.verdict === 'FRAUD' &&
    target !== null &&
    target.payload.type === 'TRANSFER'
  ) {
    await repositories.counterparties.markConfirmedFraud(
      event.session_id,
      target.payload.counterparty.account_id,
      options,
    );
  }

  return ack();
}

async function processEvent(
  event: NightEvent,
  repositories: DecisionProcessorRepositories,
  history: Pick<HistoryRepository, 'findProcessedBefore'>,
  options: RepositoryOptions,
): Promise<StoredResponse> {
  const session = await repositories.sessions.findBySessionId(event.session_id, options);
  if (session === null) throw new Error('Ordered event has no session');

  switch (event.type) {
    case 'SESSION_START':
      compileRuleSet(event.config.rules);
      return ack();
    case 'RULES_UPDATE':
      compileRuleSet(event.rules);
      if (!(await repositories.sessions.updateRules(event.session_id, event.rules, options))) {
        throw new Error('Session disappeared during RULES_UPDATE');
      }
      return ack();
    case 'SESSION_END':
      await repositories.sessions.markEnded(event.session_id, new Date(event.ts), options);
      return ack();
    case 'SALARY_CREDIT':
    case 'REMITTANCE_IN':
      return applyMoneyIn(event, repositories, options);
    case 'ANALYST_VERDICT':
      return processAnalystVerdict(event, repositories, options);
    default:
      if (isMoneyOut(event)) {
        return applyMoneyOut(
          event,
          session.rules,
          session.config.hold_capacity_per_hour,
          repositories,
          history,
          options,
        );
      }
      return ack();
  }
}

/**
 * M5–M8 processor called only by M4 while it owns the session lease. Banking
 * mutations and the successful response are committed in the same Mongo
 * transaction, so an expired lease can safely resume without double effects.
 */
export function createDecisionProcessor(
  dependencies: DecisionProcessorDependencies,
): EventProcessor {
  const transaction: TransactionRunner =
    dependencies.transaction ??
    (async (work) => withTransaction((session) => work({ session })));

  return async (event) => {
    try {
      return await transaction(async (options) => {
        const existing = await dependencies.repositories.events.findBySeq(
          event.session_id,
          event.seq,
          options,
        );
        if (existing !== null && existing.response !== null) {
          return {
            status: existing.response_status ?? 200,
            body: existing.response,
          } satisfies ProcessorResult;
        }

        try {
          const body = await processEvent(
            event,
            dependencies.repositories,
            dependencies.history,
            options,
          );
          const stored = await dependencies.repositories.events.recordAnswer(
            event.session_id,
            event.seq,
            200,
            body,
            options,
          );
          if (stored === null) throw new Error('Could not atomically store event response');
          return { status: 200, body } satisfies ProcessorResult;
        } catch (error) {
          if (error instanceof RuleCompilationError && event.type === 'SESSION_START') {
            // RL §1.8: a failed SESSION_START leaves the night created with
            // its config + accounts but no rules; money events use `default`.
            const rules = event.config.rules;
            if (
              !(await dependencies.repositories.sessions.updateRules(
                event.session_id,
                { version: rules.version, default: rules.default, rules: [] },
                options,
              ))
            ) {
              throw new Error('Session disappeared after SESSION_START compilation failure');
            }
            const body = { error: 'COMPILATION_FAILED' };
            const stored = await dependencies.repositories.events.recordAnswer(
              event.session_id,
              event.seq,
              422,
              body,
              options,
            );
            if (stored === null) throw new Error('Could not atomically store event response');
            return { status: 422, body } satisfies ProcessorResult;
          }
          throw error;
        }
      });
    } catch (error) {
      if (error instanceof RuleCompilationError) {
        return { status: 422, body: { error: 'COMPILATION_FAILED' } };
      }
      throw error;
    }
  };
}
