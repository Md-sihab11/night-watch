import type { EventDocument } from '../db/documents.js';
import type { NightEvent } from '../validators/event.schemas.js';
import { getFactType, isDocumentedFact } from '../rules/keywords.js';
import type { FactValues } from '../rules/types.js';

export type HistoryEvent = Pick<EventDocument, 'seq' | 'ts' | 'payload' | 'response'>;

export interface FeatureResolutionContext {
  accountBalance?: number;
}

interface EventSnapshot {
  seq: number;
  ts: Date;
  payload: NightEvent;
}

const MONEY_OUT_TYPES = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);
const TRANSFER_OR_CASHOUT = new Set(['TRANSFER', 'MFS_CASHOUT']);
export type MoneyOutEvent = Extract<
  NightEvent,
  { type: 'TRANSFER' | 'MFS_CASHOUT' | 'CARD_TXN' | 'BILL_PAY' }
>;

function field(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function wireDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/.test(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const localTime = new Date(date.getTime() + 6 * 60 * 60 * 1_000);
  return localTime.toISOString().slice(0, 19) === value.slice(0, 19) ? date : null;
}

function validInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function addEventFacts(
  value: unknown,
  parentPath: string,
  facts: Record<string, unknown>,
  seen: WeakSet<object>,
): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  if (seen.has(value)) return;
  seen.add(value);

  for (const [key, child] of Object.entries(value)) {
    const path = parentPath === '' ? `event.${key}` : `${parentPath}.${key}`;
    if (child === null || typeof child !== 'object') {
      if (isDocumentedFact(path)) facts[path] = child;
    } else if (!Array.isArray(child)) {
      addEventFacts(child, path, facts, seen);
    }
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return (
    left !== undefined &&
    left !== null &&
    right !== undefined &&
    right !== null &&
    typeof left === typeof right &&
    left === right
  );
}

function distinctCount(values: unknown[]): number {
  const distinct = new Set<string>();
  for (const value of values) {
    if (value === undefined || value === null) continue;
    distinct.add(`${typeof value}:${String(value)}`);
  }
  return distinct.size;
}

function dayNumber(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return date.getTime() / 86_400_000;
}

function elapsedMinutes(now: Date, earlier: Date): number | null {
  const difference = now.getTime() - earlier.getTime();
  if (!Number.isFinite(difference) || difference < 0) return null;
  return Math.floor(difference / 60_000);
}

function isMoneyOut(event: NightEvent): event is MoneyOutEvent {
  return MONEY_OUT_TYPES.has(event.type);
}

function isTransferOrCashout(event: NightEvent): boolean {
  return TRANSFER_OR_CASHOUT.has(event.type);
}

function isWithinWindow(snapshot: EventSnapshot, now: Date | null, minutes: number): boolean {
  if (now === null) return false;
  const elapsed = now.getTime() - snapshot.ts.getTime();
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= minutes * 60_000;
}

/**
 * Resolves the documented current-event facts and history features. `history`
 * is defensively restricted to completed, earlier events from this session;
 * the repository applies the same constraints at query time.
 */
export function resolveFeatures(
  event: NightEvent,
  history: readonly HistoryEvent[],
  context: FeatureResolutionContext = {},
): FactValues {
  const facts: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  addEventFacts(event, '', facts, new WeakSet<object>());

  const now = wireDate(event.ts);
  const previous: EventSnapshot[] = history
    .filter(
      (entry) =>
        entry.response !== null &&
        entry.seq < event.seq &&
        entry.payload.session_id === event.session_id &&
        entry.ts instanceof Date &&
        Number.isFinite(entry.ts.getTime()),
    )
    .map((entry) => ({ seq: entry.seq, ts: entry.ts, payload: entry.payload }))
    .sort((left, right) => left.seq - right.seq);
  const current: EventSnapshot | null = now === null
    ? null
    : { seq: event.seq, ts: now, payload: event };

  const set = (name: string, value: unknown): void => {
    const type = getFactType(name);
    if (type === undefined) return;
    if (
      (type === 'number' && typeof value === 'number' && Number.isSafeInteger(value)) ||
      (type === 'string' && typeof value === 'string') ||
      (type === 'boolean' && typeof value === 'boolean')
    ) {
      facts[name] = value;
    } else {
      facts[name] = null;
    }
  };

  const currentKey = (path: string): unknown => field(event, path);
  const matchingHistory = (
    predicate: (candidate: NightEvent) => boolean,
    minutes?: number,
    includeCurrent = false,
  ): EventSnapshot[] => {
    const matches = previous.filter(
      (entry) =>
        predicate(entry.payload) &&
        (minutes === undefined || isWithinWindow(entry, now, minutes)),
    );
    if (
      includeCurrent &&
      current !== null &&
      predicate(event) &&
      (minutes === undefined || isWithinWindow(current, now, minutes))
    ) {
      matches.push(current);
    }
    return matches;
  };
  const group = (
    entries: readonly EventSnapshot[],
    groupPath: string,
    key: unknown,
  ): EventSnapshot[] => {
    if (key === undefined || key === null) return [];
    return entries.filter((entry) => sameValue(field(entry.payload, groupPath), key));
  };
  const count = (
    name: string,
    predicate: (candidate: NightEvent) => boolean,
    minutes: number,
    groupPath: string,
    includeCurrent = false,
    valuePath?: string,
  ): void => {
    const key = currentKey(groupPath);
    if (key === undefined || key === null) {
      set(name, null);
      return;
    }
    const entries = group(
      matchingHistory(predicate, minutes, includeCurrent),
      groupPath,
      key,
    );
    set(name, valuePath === undefined
      ? entries.length
      : distinctCount(entries.map((entry) => field(entry.payload, valuePath))));
  };
  const sum = (
    name: string,
    predicate: (candidate: NightEvent) => boolean,
    minutes: number,
    groupPath: string,
    includeCurrent = false,
    extra?: (candidate: NightEvent) => boolean,
  ): void => {
    const key = currentKey(groupPath);
    if (key === undefined || key === null) {
      set(name, null);
      return;
    }
    const entries = group(
      matchingHistory(
        (candidate) => predicate(candidate) && (extra === undefined || extra(candidate)),
        minutes,
        includeCurrent,
      ),
      groupPath,
      key,
    );
    let total = 0;
    for (const entry of entries) {
      const amount = validInteger(field(entry.payload, 'amount'));
      if (amount === null) continue;
      total += amount;
      if (!Number.isSafeInteger(total)) {
        set(name, null);
        return;
      }
    }
    set(name, total);
  };
  const maximum = (
    name: string,
    predicate: (candidate: NightEvent) => boolean,
    minutes: number,
    groupPath: string,
    includeCurrent = false,
  ): void => {
    const key = currentKey(groupPath);
    if (key === undefined || key === null) {
      set(name, null);
      return;
    }
    const amounts = group(
      matchingHistory(predicate, minutes, includeCurrent),
      groupPath,
      key,
    )
      .map((entry) => validInteger(field(entry.payload, 'amount')))
      .filter((amount): amount is number => amount !== null);
    set(
      name,
      amounts.length === 0
        ? null
        : amounts.reduce((maximum, amount) => Math.max(maximum, amount), amounts[0]!),
    );
  };
  const latest = (entries: readonly EventSnapshot[]): EventSnapshot | undefined =>
    entries.reduce<EventSnapshot | undefined>(
      (mostRecent, entry) =>
        mostRecent === undefined || entry.seq > mostRecent.seq ? entry : mostRecent,
      undefined,
    );
  const since = (
    name: string,
    predicate: (candidate: NightEvent) => boolean,
    groupPath: string,
  ): void => {
    const key = currentKey(groupPath);
    if (key === undefined || key === null || now === null) {
      set(name, null);
      return;
    }
    const entry = latest(
      group(
        matchingHistory(predicate),
        groupPath,
        key,
      ),
    );
    set(name, entry === undefined ? null : elapsedMinutes(now, entry.ts));
  };
  const mostRecentField = (
    name: string,
    predicate: (candidate: NightEvent) => boolean,
    groupPath: string,
    valuePath: string,
  ): void => {
    const key = currentKey(groupPath);
    const entry = key === undefined || key === null
      ? undefined
      : latest(group(matchingHistory(predicate), groupPath, key));
    set(name, entry === undefined ? null : field(entry.payload, valuePath));
  };

  if (isMoneyOut(event)) {
    set('account.balance', context.accountBalance);
    set('txn.hour', now === null ? null : Number(event.ts.slice(11, 13)));
    const amount = validInteger(event.amount);
    const monthlyAverage = validInteger(event.customer.avg_monthly_out);
    set(
      'txn.amount_pct_of_monthly_avg',
      amount === null || monthlyAverage === null
        ? null
        : Number((BigInt(amount) * 100n) / BigInt(Math.max(1, monthlyAverage))),
    );
  } else {
    set('account.balance', null);
    set('txn.hour', null);
    set('txn.amount_pct_of_monthly_avg', null);
  }

  if (event.type === 'TRANSFER' || event.type === 'MFS_CASHOUT') {
    set(
      'txn.geo_is_home',
      event.geo === undefined || event.customer?.home_geo === undefined
        ? null
        : event.geo === event.customer.home_geo,
    );
  } else {
    set('txn.geo_is_home', null);
  }

  if (event.type === 'TRANSFER') {
    set('counterparty.is_new', event.counterparty.first_seen === null);
    if (event.counterparty.first_seen === null || now === null) {
      set('counterparty.first_seen_days', null);
    } else {
      const firstSeen = dayNumber(event.counterparty.first_seen);
      const today = dayNumber(event.ts.slice(0, 10));
      set(
        'counterparty.first_seen_days',
        firstSeen === null || today === null ? null : today - firstSeen,
      );
    }

    const fraudReferences = new Set<number>();
    for (const entry of previous) {
      if (entry.payload.type === 'ANALYST_VERDICT' && entry.payload.verdict === 'FRAUD') {
        fraudReferences.add(entry.payload.ref_seq);
      }
    }
    const confirmedFraud = previous.some(
      (entry) =>
        entry.payload.type === 'TRANSFER' &&
        entry.payload.counterparty.account_id === event.counterparty.account_id &&
        fraudReferences.has(entry.seq),
    );
    set('counterparty.confirmed_fraud', confirmedFraud);

    const beneficiary = latest(
      previous.filter(
        (entry) =>
          entry.payload.type === 'BENEFICIARY_ADD' &&
          entry.payload.customer.id === event.customer.id &&
          entry.payload.beneficiary.account_id === event.counterparty.account_id,
      ),
    );
    set(
      'counterparty.mins_since_beneficiary_add',
      beneficiary === undefined || now === null
        ? null
        : elapsedMinutes(now, beneficiary.ts),
    );
  } else {
    set('counterparty.is_new', null);
    set('counterparty.first_seen_days', null);
    set('counterparty.confirmed_fraud', null);
    set('counterparty.mins_since_beneficiary_add', null);
  }

  const transfer = (candidate: NightEvent): boolean => candidate.type === 'TRANSFER';
  const card = (candidate: NightEvent): boolean => candidate.type === 'CARD_TXN';
  const cashout = (candidate: NightEvent): boolean => candidate.type === 'MFS_CASHOUT';
  const bill = (candidate: NightEvent): boolean => candidate.type === 'BILL_PAY';
  const login = (candidate: NightEvent): boolean => candidate.type === 'LOGIN';
  const customerGroup = 'customer.id';
  const accountGroup = 'account_id';

  count('f.agents_90m', cashout, 90, accountGroup, true, 'agent_id');
  count('f.bills_20m', bill, 20, accountGroup);
  count('f.card_30m', card, 30, 'card_id');
  count('f.card_cnt_5m', card, 5, 'card_id');
  count('f.card_count_10m', card, 10, 'card_id');
  maximum('f.card_max_120m', card, 120, 'card_id', true);
  maximum('f.card_max_30m', card, 30, 'card_id');
  count('f.card_txn_15m', card, 15, 'card_id');
  count('f.cash_count_60m', cashout, 60, customerGroup);
  maximum('f.cash_max_45m', cashout, 45, accountGroup);
  count('f.cashouts_10m', cashout, 10, accountGroup);
  count('f.cp_senders_30m', transfer, 30, 'counterparty.account_id', true, 'account_id');
  sum('f.cust_amt_60m', isMoneyOut, 60, customerGroup);
  count(
    'f.dev_big_60m',
    (candidate) =>
      isTransferOrCashout(candidate) &&
      (validInteger(field(candidate, 'amount')) ?? 0) >= 10_000,
    60,
    'device_id',
  );
  count('f.dev_fail_30m', (candidate) => candidate.type === 'LOGIN' && !candidate.success, 30, 'device_id');
  count(
    'f.dev_people_60m',
    (candidate) => candidate.type === 'LOGIN' || candidate.type === 'TRANSFER',
    60,
    'device_id',
    false,
    'customer.id',
  );
  count('f.devices_60m', login, 60, customerGroup, false, 'device_id');
  count('f.failed_25m', (candidate) => candidate.type === 'LOGIN' && !candidate.success, 25, customerGroup);
  count('f.failed_logins_20m', (candidate) => candidate.type === 'LOGIN' && !candidate.success, 20, customerGroup);
  count('f.failed_logins_30m', (candidate) => candidate.type === 'LOGIN' && !candidate.success, 30, customerGroup);
  count('f.failed_logins_45m', (candidate) => candidate.type === 'LOGIN' && !candidate.success, 45, customerGroup);
  count('f.failed_logins_60m', (candidate) => candidate.type === 'LOGIN' && !candidate.success, 60, customerGroup);
  mostRecentField('f.last_memo', transfer, accountGroup, 'memo');
  mostRecentField('f.last_out_memo', isTransferOrCashout, accountGroup, 'memo');
  mostRecentField(
    'f.last_reset_method',
    (candidate) => candidate.type === 'PASSWORD_RESET',
    customerGroup,
    'method',
  );
  since('f.mins_since_device_change', (candidate) => candidate.type === 'DEVICE_CHANGE', customerGroup);
  since('f.mins_since_fail', (candidate) => candidate.type === 'LOGIN' && !candidate.success, customerGroup);
  since('f.mins_since_login', (candidate) => candidate.type === 'LOGIN' && candidate.success, customerGroup);
  since('f.mins_since_out', isMoneyOut, accountGroup);
  since('f.mins_since_reset', (candidate) => candidate.type === 'PASSWORD_RESET', customerGroup);
  since('f.mins_since_sim_swap', (candidate) => candidate.type === 'SIM_SWAP', customerGroup);
  mostRecentField('f.new_device', (candidate) => candidate.type === 'DEVICE_CHANGE', customerGroup, 'new_device_id');
  count('f.out_cnt_60m', isMoneyOut, 60, accountGroup);
  count('f.out_count_10m', isMoneyOut, 10, accountGroup);
  count('f.out_count_15m', isMoneyOut, 15, accountGroup);
  count('f.out_count_20m', isMoneyOut, 20, accountGroup);
  count('f.out_count_25m', isMoneyOut, 25, accountGroup);
  count('f.out_count_30m', isMoneyOut, 30, accountGroup);
  sum(
    'f.out_new_sum_90m',
    transfer,
    90,
    accountGroup,
    false,
    (candidate) => candidate.type === 'TRANSFER' && candidate.counterparty.first_seen === null,
  );
  sum('f.out_sum_30m_inc', isMoneyOut, 30, accountGroup, true);
  sum('f.out_sum_15m', isMoneyOut, 15, accountGroup);
  sum('f.out_sum_30m', isMoneyOut, 30, accountGroup);
  sum('f.out_sum_60m', isMoneyOut, 60, accountGroup);
  sum('f.out_sum_90m', isMoneyOut, 90, accountGroup);
  count('f.payers_60m', transfer, 60, 'counterparty.account_id', false, 'account_id');
  count('f.senders_15m', transfer, 15, 'counterparty.account_id', true, 'account_id');
  count('f.senders_to_cp_60m', transfer, 60, 'counterparty.account_id', true, 'account_id');
  count(
    'f.small_card_10m',
    (candidate) => candidate.type === 'CARD_TXN' && candidate.amount <= 100,
    10,
    'card_id',
  );
  maximum('f.tr_max_60m', transfer, 60, accountGroup);

  // Keep the resolver's result aligned with the evaluator's documented types.
  for (const [name, value] of Object.entries(facts)) {
    const type = getFactType(name);
    if (type === undefined || value === null) continue;
    if (
      (type === 'number' && validInteger(value) === null) ||
      (type === 'string' && typeof value !== 'string') ||
      (type === 'boolean' && typeof value !== 'boolean')
    ) {
      facts[name] = null;
    }
  }
  return facts;
}
