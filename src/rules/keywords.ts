import type { RuleValue } from './types.js';

export type FactType = 'string' | 'number' | 'boolean';

const FACT_TYPES: Readonly<Record<string, FactType>> = {
  'event.type': 'string',
  'event.amount': 'number',
  'event.account_id': 'string',
  'event.customer.id': 'string',
  'event.customer.segment': 'string',
  'event.customer.age_band': 'string',
  'event.customer.account_age_days': 'number',
  'event.customer.last_active_days': 'number',
  'event.customer.avg_monthly_out': 'number',
  'event.customer.home_geo': 'string',
  'event.geo': 'string',
  'event.device_id': 'string',
  'event.rail': 'string',
  'event.memo': 'string',
  'event.counterparty.account_id': 'string',
  'event.counterparty.bank': 'string',
  'event.counterparty.name': 'string',
  'event.counterparty.first_seen': 'string',
  'event.agent_id': 'string',
  'event.card_id': 'string',
  'event.merchant.id': 'string',
  'event.merchant.category': 'string',
  'event.merchant.country': 'string',
  'event.entry_mode': 'string',
  'event.biller_category': 'string',
  'event.source': 'string',
  'event.source_country': 'string',
  'event.success': 'boolean',
  'event.old_device_id': 'string',
  'event.new_device_id': 'string',
  'event.method': 'string',
  'event.beneficiary.account_id': 'string',
  'event.beneficiary.bank': 'string',
  'event.beneficiary.name': 'string',
  'event.ref_seq': 'number',
  'event.verdict': 'string',
  'account.balance': 'number',
  'txn.hour': 'number',
  'txn.geo_is_home': 'boolean',
  'txn.amount_pct_of_monthly_avg': 'number',
  'counterparty.is_new': 'boolean',
  'counterparty.first_seen_days': 'number',
  'counterparty.confirmed_fraud': 'boolean',
  'counterparty.mins_since_beneficiary_add': 'number',
  'f.agents_90m': 'number',
  'f.bills_20m': 'number',
  'f.card_30m': 'number',
  'f.card_cnt_5m': 'number',
  'f.card_count_10m': 'number',
  'f.card_max_120m': 'number',
  'f.card_max_30m': 'number',
  'f.card_txn_15m': 'number',
  'f.cash_count_60m': 'number',
  'f.cash_max_45m': 'number',
  'f.cashouts_10m': 'number',
  'f.cp_senders_30m': 'number',
  'f.cust_amt_60m': 'number',
  'f.dev_big_60m': 'number',
  'f.dev_fail_30m': 'number',
  'f.dev_people_60m': 'number',
  'f.devices_60m': 'number',
  'f.failed_25m': 'number',
  'f.failed_logins_20m': 'number',
  'f.failed_logins_30m': 'number',
  'f.failed_logins_45m': 'number',
  'f.failed_logins_60m': 'number',
  'f.last_memo': 'string',
  'f.last_out_memo': 'string',
  'f.last_reset_method': 'string',
  'f.mins_since_device_change': 'number',
  'f.mins_since_fail': 'number',
  'f.mins_since_login': 'number',
  'f.mins_since_out': 'number',
  'f.mins_since_reset': 'number',
  'f.mins_since_sim_swap': 'number',
  'f.new_device': 'string',
  'f.out_cnt_60m': 'number',
  'f.out_count_10m': 'number',
  'f.out_count_15m': 'number',
  'f.out_count_20m': 'number',
  'f.out_count_25m': 'number',
  'f.out_count_30m': 'number',
  'f.out_new_sum_90m': 'number',
  'f.out_sum_30m_inc': 'number',
  'f.out_sum_15m': 'number',
  'f.out_sum_30m': 'number',
  'f.out_sum_60m': 'number',
  'f.out_sum_90m': 'number',
  'f.payers_60m': 'number',
  'f.senders_15m': 'number',
  'f.senders_to_cp_60m': 'number',
  'f.small_card_10m': 'number',
  'f.tr_max_60m': 'number',
};

const EVENT_TYPES = new Set([
  'ANALYST_VERDICT',
  'BENEFICIARY_ADD',
  'BILL_PAY',
  'CARD_TXN',
  'DEVICE_CHANGE',
  'LOGIN',
  'MFS_CASHOUT',
  'PASSWORD_RESET',
  'REMITTANCE_IN',
  'RULES_UPDATE',
  'SALARY_CREDIT',
  'SESSION_END',
  'SESSION_START',
  'SIM_SWAP',
  'TRANSFER',
]);

export function getFactType(fact: string): FactType | undefined {
  if (!Object.hasOwn(FACT_TYPES, fact)) return undefined;
  return FACT_TYPES[fact];
}

export function isDocumentedFact(fact: string): boolean {
  return getFactType(fact) !== undefined;
}

export function isDocumentedRuleValue(value: unknown): value is RuleValue {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    value === null ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  );
}

export function isDocumentedEventType(value: string): boolean {
  return EVENT_TYPES.has(value);
}
