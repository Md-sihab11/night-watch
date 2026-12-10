# Night Watch

Night Watch is a rule-based event-processing and fraud-decision API. It validates incoming events, restores per-session event order, detects duplicate delivery, evaluates configurable natural-language rules, applies banking effects atomically, and persists session + ledger state in MongoDB.

- **Production:** https://night-watch-henna-ten.vercel.app
- **Repository:** https://github.com/Md-sihab11/night-watch
- **Branch:** `main`

---

## Project Overview

Each session (night) is isolated. Every event carries `session_id`, positive integer `seq`, `type`, event timestamp `ts`, and delivery timestamp `received_at`. Within a session, events are answered strictly in `seq` order. Future events can arrive early; later events cannot be processed past an unanswered earlier event. A matching duplicate replays its original cached response without repeating side effects.

**Supported event types (15):**

```text
SESSION_START       SESSION_END       RULES_UPDATE
LOGIN               DEVICE_CHANGE     SIM_SWAP
PASSWORD_RESET      BENEFICIARY_ADD   TRANSFER
MFS_CASHOUT         CARD_TXN          BILL_PAY
SALARY_CREDIT       REMITTANCE_IN     ANALYST_VERDICT
```

Authoritative schemas: `src/validators/event.schemas.ts`. Unknown properties are stripped. Required fields cannot be `null`. Event timestamps use `YYYY-MM-DDTHH:MM:SS+06:00`. `amount`, when present, is a positive integer in whole Taka. `memo`, where supported, may be omitted or `null`.

### Lifecycle events

- **SESSION_START:** `seq=1`; creates session + initial `accounts`, session `config`, and initial `rules`. `night_start`, `night_end`, `hold_capacity_per_hour`, `gap_timeout_ms`, `accounts`, `rules`. Accounts contain `account_id`, `customer_id`, `balance`.
- **RULES_UPDATE:** replaces the complete active ruleset. Failed compilation leaves previously active valid rules in force. **Failed SESSION_START compilation** returns `422`, retains session + accounts + `version` + `default`, sets `rules=[]`; invalid rules are not active. Later rule-engine events use `ruleset.default`, not `COMPILATION_FAILED`. A valid `RULES_UPDATE` restores normal evaluation. **(Rule Language Section 1.8.)**
- **Money-in:** `SALARY_CREDIT`, `REMITTANCE_IN`. Money-out: `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`. Other event types are non-money.
- **SESSION_END:** marks session ended. **ANALYST_VERDICT:** resolve an earlier `ref_seq` `OPEN` hold with `FRAUD` or `LEGIT`.

---

## Key Features

- Strict per-session ordering, contiguous `next_seq`, pending buffering, durable `gap_timeout_ms`, server-clock gap recovery.
- Validation-before-persistence; official `400` / `409` / `422` errors; generic `500`.
- Duplicate replay, conflict detection, atomic concurrency, no duplicate initialization/financial effects.
- Configurable ruleset compilation (Rule Language Section 1.7); documented facts + history; event-time processing.
- `APPROVE`, `HOLD`, `DECLINE`, `ACK`; money-in `APPROVE`; money-out decision pipeline; preserved matching semantics.
- **Decision precedence: `DECLINE > HOLD > APPROVE`.**
- `reason_codes`, `matched_rules`, `actions`, `balance_after`, `facts`, `explanation`; `FREEZE`.
- **Reason normalization:** `["NONE"]` alone stays `["NONE"]`; `NONE` is removed when real reason codes exist; every other reason code is preserved. Reason `NONE`, fraud-family reasons, pipeline reasons per `src/db/documents.ts`.
- Balance updates, reserved holds + hold capacity, analyst verdicts, account freezing, append-only ledger, internal transfers.
- Session/account/event/hold/ledger/counterparty persistence; per-session accounting; unique constraints + transactions.
- `GET /health`, `POST /decide`; Express app exported for Vercel; long-running Node + graceful shutdown.
- Production verified on isolated test sessions; no unrelated functionality.

---

## Technology Stack

| Area | Technology |
|---|---|
| Runtime | Node.js **24.x** |
| Language | TypeScript strict; ES2022; NodeNext ESM |
| HTTP | Express **5** |
| Database | MongoDB Native Driver **v7**; replica set / mongos; multi-document transactions |
| Validation | Zod **4** |
| Rules | Custom natural-language compiler + evaluator |
| Ordering | Persistent MongoDB M4 engine; atomic `processing_states` |
| Decision | M5-M8 processor; history feature resolver; banking + ledger repositories |
| Tests | Vitest + Supertest; in-memory/fake MongoDB tests; P-03 regression |
| Deployment | Vercel production; GitHub `Md-sihab11/night-watch` |
| Development | `tsx`, `dotenv`; npm scripts in `package.json` |

---

## System Architecture

```mermaid
flowchart TD
  client["Client"] --> http["POST /decide"]
  http --> json["JSON parsing + error handler"]
  json --> validate["validateEvent (Zod + event type)"]
  validate --> preflight["Session + account preflight"]
  preflight --> ordering["Ordering engine"]
  ordering --> duplicate{"Duplicate / conflict / next seq?"}
  duplicate -->|matching duplicate| replay["Replay cached status + body"]
  duplicate -->|mismatch / stale| reject["409 error"]
  duplicate -->|future seq| pending["Buffer pending; wait for earlier seq"]
  duplicate -->|next seq| process["Process in strict seq order"]
  process --> kind{"Event kind"}
  kind --> start["SESSION_START"]
  kind --> update["RULES_UPDATE"]
  kind --> moneyIn["Money in"]
  kind --> moneyOut["Money out"]
  kind --> verdict["Analyst verdict"]
  kind --> ack["ACK / SESSION_END"]
  moneyOut --> facts["resolveFeatures from event + prior history"]
  moneyOut --> compile["compileRuleSet(session.rules)"]
  compile --> evaluate["evaluateRuleSet"]
  facts --> evaluate
  evaluate --> decision["DECLINE > HOLD > APPROVE"]
  decision --> banking["Frozen / funds / HOLD capacity / FREEZE"]
  banking --> atomic
  start --> atomic["One MongoDB transaction"]
  update --> atomic
  moneyIn --> atomic
  verdict --> atomic
  ack --> atomic
  atomic --> repos["Repositories"]
  repos --> mongo[("MongoDB")]
  atomic --> cached["Cache exact response + status under seq"]
  cached --> response["Response"]
  replay --> response
  response --> client
```

- **Entry:** `api/index.ts` (Vercel) -> `src/index.ts` -> `src/app.ts`; `src/server.ts` for local/long-running Node.
- **Routes:** `src/routes/health.routes.ts`, `src/routes/decision.routes.ts`.
- **Validation:** `src/validators/`.
- **Ordering:** `src/ordering/engine.ts`, `fingerprint.ts`, `store.ts`, `processing-state.repository.ts`.
- **Decision:** `src/decision/processor.ts`, `decision-engine.ts`, `evaluate-money-out.ts`, `ordering-engine.ts`.
- **Rules:** `src/rules/compiler.ts`, `evaluator.ts`, `keywords.ts`, `types.ts`.
- **Facts:** `src/history/feature-resolver.ts`, `history.repository.ts`.
- **Persistence:** `src/repositories/`, `src/db/`, `src/config/`.
- **Vercel rewrite:** `/(.*)` -> `/api/index` (`vercel.json`).

---

## Project Structure

```text
night-watch/
|-- api/
|   `-- index.ts                 Vercel serverless entry; exports Express app
|-- src/
|   |-- app.ts                   Express app; routes + middleware
|   |-- server.ts                Server startup + SIGINT/SIGTERM shutdown
|   |-- index.ts                 Application export
|   |-- logger.ts
|   |-- config/
|   |   |-- env.ts               Environment validation
|   |   `-- mongodb.ts           Shared MongoClient + database
|   |-- db/
|   |   |-- collections.ts       Eight collection names + typed handles
|   |   |-- documents.ts         BSON document types
|   |   |-- indexes.ts           Unique + query indexes
|   |   |-- initialize.ts        Database initialization
|   |   `-- transaction.ts       Transaction + replica-set support
|   |-- validators/              Fifteen event schemas + validation
|   |-- ordering/                Sequence + lease + buffering + replay engine
|   |-- rules/                   Rule compiler + evaluator + keywords
|   |-- history/                 Prior events + feature resolution
|   |-- decision/                Decision + banking pipeline + production engine
|   |-- repositories/            Session/event/account/hold/ledger/counterparty
|   |-- routes/                  Health + decision
|   `-- middleware/              JSON 404 + error handling
|-- tests/
|   |-- decision/                Decision + failed-session-start + P-03 regression
|   |-- ordering.test.ts
|   |-- processing-state.test.ts
|   |-- fingerprint.test.ts
|   |-- repositories.test.ts
|   |-- transaction.test.ts
|   |-- rules/                   Compiler + evaluator
|   |-- history/                 Feature resolver
|   `-- helpers/                 Memory store + fake Mongo + test support
|-- docs/specs/
|   |-- Night_Watch_Problem_Statement.pdf
|   |-- Night_Watch_Rule_Language.pdf
|   `-- Night_Watch_Night_0.json   Original P-03 fixture
|-- .env.example                 Safe template; no real secrets
|-- vercel.json
|-- tsconfig.json
`-- package.json
```

---

## Event Processing Lifecycle

1. Receive one JSON event at `POST /decide`.
2. Parse + validate + normalize. `MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`, `PAYLOAD_MISMATCH`, `STALE_SEQ`, `COMPILATION_FAILED`.
3. Check session. Only `SESSION_START seq=1` bootstraps a session. Bootstrap session + initial accounts in one transaction.
4. Compute canonical SHA-256 fingerprint. Check stored `(session_id, seq)`:
   - same payload + session + seq; **only `received_at` may differ**; replay original `response` + `response_status`;
   - same seq + different payload -> `409 PAYLOAD_MISMATCH`;
   - old unstored seq -> `409 STALE_SEQ`;
   - invalid events aren't stored + don't consume seq;
   - `422 COMPILATION_FAILED` events are stored + consumed + replayed.
5. Insert pending if `seq > next_seq`. Process `next_seq`, then drain consecutive pending events. If hole, `gap_started_at`; expire after `gap_timeout_ms`. One session lease; CAS cursor; answered event persisted before cursor advance.
6. **SESSION_START:** compile `config.rules`; failed compilation leaves no invalid rules + `default` in force.
   **RULES_UPDATE:** compile complete replacement before `updateRules`; failed update keeps old rules; valid update applies after it in `seq`.
   **Money-in:** `CREDIT`; `APPROVE`; `balance_after`; no rules. Credit applies even into frozen account.
   **Money-out:** check account + frozen + insufficient funds; compile + evaluate; evaluate facts; apply hold capacity + freeze; apply banking; `balance_after`; `facts`; `explanation`.
   **ANALYST_VERDICT:** `FRAUD` -> `RELEASED` + restore reserved amount + `counterparty.confirmed_fraud`; `LEGIT` -> `CAPTURED` + finalize; documented `INTERNAL` recipient credit. **SESSION_END:** `markEnded`. Other events `ACK`.
7. Atomically persist event response + `response_status`, session/rules + account + holds + ledger + counterparty + `hold_usage`. `recordAnswer` CAS on `response=null`. No partial effects; duplicate replay; no repeated ledger/hold/balance.

**Timestamps:** ordering uses `seq`, not `received_at`; facts use event `ts`, not `received_at`. `received_at` is preserved. History contains earlier answered events in same session only.

---

## Decision Engine

### Money-out pipeline (in order)
1. Money coming in is handled separately.
2. **Frozen account** -> `DECLINE` + `["ACCOUNT_FROZEN"]`.
3. **Insufficient available funds** -> `DECLINE` + `["INSUFFICIENT_FUNDS"]`.
4. **Rule engine** evaluates live rules; failed SESSION_START uses `ruleset.default`; failed RULES_UPDATE retains previous.
5. If `HOLD`, consume per-Dhaka-hour `hold_capacity_per_hour`; if capacity exhausted, `HOLD` becomes `APPROVE` + `reason_codes=["HOLD_CAPACITY_EXCEEDED"]`; `matched_rules` unchanged; no hold reserved; amount proceeds.
6. If final `DECLINE` + any matching `DECLINE` rule has `freeze=true`, `actions=[{"type":"FREEZE","account_id":"..."}]`; `frozen=true`. Otherwise `actions=[]`.
7. **APPROVE / HOLD:** source account debited; `DEBIT`; `HOLD` creates `OPEN` reservation. **HOLD** reserves available balance until analyst verdict. **DECLINE:** no money change. `balance_after` = available balance of `account_id` after event. `INTERNAL` transfers credit recipient as documented.

### Rule matching
- Spoken ruleset: `version`, `default`, `rules`. `default.decision=APPROVE|HOLD|DECLINE`; `default.reason`. Rule `{id,priority,enabled,text}`. `id` unique; integer `priority`; `enabled`. Spoken English rules specify condition + outcome + stop; `freeze` only on DECLINE; reasons documented. No code fact names in spoken text.
- Conditions: `fact` + `op` + `value`, `is_missing`; `all`, `any`, `not`. Operators `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any`. Keyword table + conventions in Rule Language Sections 1 + 1.7 + 2. Undocumented facts can be intentionally referenced; ordinary comparisons on missing/null/type-mismatched values are false; `is_missing` checks missing/null.
- Enabled matching rules in `priority` ascending, `id` ascending. `stop` ends evaluation when matching. `matched_rules` = all matching ids in evaluation order; `[]` when no match or rules not evaluated. `matched_rules` isn't only winning rules.
- Final strictest decision among matching rules. Only matching rules for winning decision contribute `reason_codes`, order preserved; no match uses `default.reason`. `APPROVE`, `HOLD`, `DECLINE`; `NONE` + documented fraud families `ACCOUNT_TAKEOVER`, `MULE_ACTIVITY`, `SOCIAL_ENGINEERING_SCAM`, `CARD_TESTING`, `DORMANT_REACTIVATION`. Pipeline `ACCOUNT_FROZEN`, `INSUFFICIENT_FUNDS`, `HOLD_CAPACITY_EXCEEDED`. `reason_codes` order matters.
- `ACK` non-money output has `reason_codes=["NONE"]`, `matched_rules=[]`, `actions=[]`. Non-money events don't reach rule engine.

---

## Fraud Detection and Feature Resolution

No AI/ML model. Fraud detection is deterministic **rule matching over event + history facts**; fraud reasons are ruleset labels.

Keyword facts include `event.*`, `account.balance`, `txn.hour`, `txn.geo_is_home`, `txn.amount_pct_of_monthly_avg`, `counterparty.is_new`, `counterparty.first_seen_days`, `counterparty.confirmed_fraud`, `counterparty.mins_since_beneficiary_add`, and `f.*`. Examples verified in source: `f.mins_since_sim_swap`, `f.failed_logins_45m`, `f.failed_logins_30m`, `f.failed_logins_60m`, `f.failed_logins_20m`, `f.out_count_10m`, `f.out_count_15m`, `f.out_count_30m`, `f.out_count_60m`, `f.card_txn_15m`, `f.cashouts_10m`, `f.bills_20m`, `f.mins_since_device_change`, `f.mins_since_reset`, `f.last_memo`. **Full names + types: `src/rules/keywords.ts`.** Do not invent facts.

- `LOGIN` history includes success + failure; `f.failed_logins_45m` counts failed logins in window; `SIM_SWAP`; `DEVICE_CHANGE`; `PASSWORD_RESET`; `BENEFICIARY_ADD`; `SALARY_CREDIT`; `REMITTANCE_IN`; `ANALYST_VERDICT`.
- Money-out facts incl. `event.amount`, `event.rail`, `event.counterparty.account_id`, `event.customer.id`, `event.account_id`, `event.device_id`, `event.geo`, `event.memo`, etc. `TRANSFER` `counterparty.first_seen` drives `counterparty.is_new` per resolver.
- Time windows use `ts`, inclusive documented windows, earlier answered `seq`, no cross-session history. Event `received_at` doesn't reorder or replace event time.
- Output `facts`: documented facts read by enabled rules in live ruleset, `null` for missing; no disabled/unread facts. No match `facts={}` when nothing reads facts. Money events reaching rules carry `facts`; non-money can `{}`.
- **Verified P-03 replay** (original unmodified `docs/specs/Night_Watch_Night_0.json`, isolated in-memory session): order `1,2,4,3,5,6,7`; seq4 pending until seq3; processing `1..7`; both failed logins counted (`f.failed_logins_45m=2`); `f.mins_since_sim_swap=15`; `counterparty.is_new=true`; `f.out_count_10m=0`; **R-ATO-02 not matched**; **R-ATO-03 matched**; seq6 `HOLD`; `reason_codes=["ACCOUNT_TAKEOVER"]`; `matched_rules=["R-ATO-03"]`; `actions=[]`; `balance_after=65000`; `80000 - 15000 = 65000`; one `DEBIT amount=15000 balance_after=65000`; one `OPEN` hold; duplicate no repeated effects.

---

## Out-of-Order Event Processing

```mermaid
sequenceDiagram
  participant C as Client
  participant E as OrderingEngine
  participant M as MongoDB
  participant P as Processor
  C->>E: seq1 SESSION_START
  E->>P: process seq1
  C->>E: seq4 SIM_SWAP (before seq3)
  E->>M: store seq4 pending
  C->>E: seq3 LOGIN
  E->>P: process seq3
  E->>P: process seq4
  E->>C: responses after ordered processing
```

An early `seq4` doesn't jump `seq3`. `received_at` doesn't decide order. Per-session `next_seq`, pending events + `gap_started_at`, lease + CAS make progress + recovery durable. Original `ts`, `received_at`, payload aren't altered. `gap_timeout_ms` controls holes; `8s` per request budget; engine internal `7s` deadline. P-03 `gap_timeout_ms=1500`. Out-of-order + duplicate tests verify no skipped/lost seqs + no duplicate records/effects.

---

## Idempotency and Duplicate Detection

- **Identity:** `session_id` + `seq` + event payload; `received_at` excluded at top level; **nothing else** excluded. Unknown unlisted fields are stripped by validation.
- **Canonicalization:** recursively sorted object keys; preserved array order; canonical JSON; SHA-256 hex; key order + unknown fields don't create false mismatch; `received_at` may differ on duplicate.
- **Matching duplicate:** return exactly original response body + HTTP status cached as `response` + `response_status`. No overwriting original. No duplicate event `(session_id,seq)`, account, hold, `ledger`, `hold_usage`, counterparty, session, rules, or financial side effects.
- **Same seq + different fingerprint:** `409 PAYLOAD_MISMATCH`. **`seq < next_seq`, no stored event / slot expired:** `409 STALE_SEQ`. **`400` invalid:** not persisted + no seq consumption. **`422` compilation:** consumed + cached + replayed.
- Concurrent duplicate delivery uses unique `(session_id,seq)`, atomic `insert`, `recordAnswer`, per-session lease + CAS + transactions. Ordering + repository + production duplicate checks verify response replay + persistence counts.

---

## Banking and Ledger Operations

**Accounts:** one per `(session_id,account_id)`; `customer_id`; `opening_balance`; current `balance`; `frozen`. Initial `balance=opening_balance`; `frozen=false`. Session + night scope. Available balance accounts for credits, approved debits, reserved `HOLD`s, verdict resolution. `DECLINE`, invalid, `422`, duplicate events don't move money. `ACCOUNT_FROZEN` source money-out declines; no recipient credit. Money-in is credited even when `frozen`. No negative outcomes; insufficient funds checked. `INSUFFICIENT_FUNDS` + `ACCOUNT_FROZEN`. `FREEZE` applies rest of night; no undo.

**APPROVE** money-out: debit `amount`, `DEBIT`, `balance_after`. `HOLD`: source reservation + `OPEN` `(session_id,ref_seq)`, `amount`, `account_id`, hourly `hold_usage`, `balance_after`. `DECLINE`: unchanged balance + `balance_after`, `actions=[]` unless `FREEZE`. **Money-in:** `CREDIT`, `APPROVE`, `balance_after`, `reason_codes=["NONE"]`. **Internal transfer** `TRANSFER rail=INTERNAL`: sender `DEBIT`; recipient `CREDIT` on immediate approval / on `LEGIT` hold; recipient `account_id` exists; `balance_after` is sender's.

**Analyst verdicts:** `ANALYST_VERDICT ref_seq`, `verdict=FRAUD|LEGIT`. `FRAUD`: `OPEN->RELEASED`, return reserved `amount`, ledger `CREDIT`, `counterparty.confirmed_fraud=true`, not revert. `LEGIT`: `OPEN->CAPTURED`, reservation remains; documented `INTERNAL` recipient receives `CREDIT`. `resolved_at`, `resolved_by_seq`. Duplicate verdict doesn't repeat.

**Ledger:** append-only `ledger_entries`; `kind=DEBIT|CREDIT`; positive integer `amount`; `balance_after`; `session_id`, `seq`, `account_id`, `created_at`. Unique `(session_id,seq,account_id,kind)`; one movement per account + kind per event; `INTERNAL` has sender `DEBIT` + recipient `CREDIT`; no updating/deleting old entries. Account + ledger + hold + event changes commit/rollback together; per-session isolation; ledger reconstruction checked.

---

## MongoDB Data Persistence

**Actual collections:**

| Collection | Responsibility |
|---|---|
| `sessions` | One night per `session_id`; `config`, active `rules`, `ended_at`, timestamps. Unique `session_id`. |
| `accounts` | Session-scoped `A-` accounts; `opening_balance`, `balance`, `frozen`, `customer_id`. Unique `(session_id,account_id)`. |
| `events` | Validated `payload`, `type`, `ts`, `seq`, `response`, `response_status`, created/updated; `received_at` remains in payload. Unique `(session_id,seq)`; event-time query. `response=null` pending; exact cached response once answered. |
| `holds` | `OPEN` / `CAPTURED` / `RELEASED`; `ref_seq`, `account_id`, `amount`, `opened_at`, `resolved_at`, `resolved_by_seq`. Unique `(session_id,ref_seq)`. |
| `counterparties` | Per-night `payee_account_id`; `confirmed_fraud`. Unique `(session_id,payee_account_id)`. |
| `hold_usage` | `hour_key` + `used`; unique `(session_id,hour_key)`. Dhaka `+06:00` hourly hold capacity. |
| `ledger_entries` | Append-only `DEBIT` / `CREDIT` + `balance_after`; unique `(session_id,seq,account_id,kind)`. |
| `processing_states` | `next_seq`, `gap_started_at`, `lease_owner`, `lease_expires_at`; unique `session_id`. |

- Shared process-wide `MongoClient`, pool `maxPoolSize=10`, `serverSelectionTimeoutMS=5000`; repository registry; no per-request clients; sanitized connection errors; no secrets in logs.
- `initializeDatabase()` memoized; indexes created once, never per request; `MONGODB_DB_NAME`. **MongoDB replica set / sharded cluster (mongos); transactions required; standalone unsupported; Atlas qualifies.** Permissions for collections + indexes + reads/writes.
- `MongoOrderingStore`, `SessionRepository`, `EventRepository`, `AccountRepository`, `HoldRepository`, `CounterpartyRepository`, `HoldUsageRepository`, `LedgerRepository`, `ProcessingStateRepository`, `initializeSession`; `withTransaction` + `runInTransaction`. Atomic operations, not read-modify-write.
- Production checks verified `MongoDB connection established` + isolated persistence; no existing data deleted/modified. Failed-start production test used new session + safe synthetic accounts.

---

## API Documentation

### `GET /health`

```bash
curl https://night-watch-henna-ten.vercel.app/health
```

- **HTTP 200** `{"status":"ok"}`.
- Lightweight; no database round trip. `GET /health` readiness doesn't require DB. Local `http://localhost:3000/health`.
- Unknown routes/methods `404 {"error":"NOT_FOUND"}`.

### `POST /decide`

```bash
curl -X POST http://localhost:3000/decide \
  -H 'Content-Type: application/json' \
  -d @event.json
```

Request body = **one documented event JSON object**. `Content-Type: application/json`. Production `POST https://night-watch-henna-ten.vercel.app/decide`. Safe synthetic examples only; no real production records.

#### Valid SESSION_START

```json
{
  "session_id": "S-DEMO-001",
  "seq": 1,
  "received_at": "2026-12-10T22:30:00+06:00",
  "ts": "2026-12-10T22:30:00+06:00",
  "type": "SESSION_START",
  "config": {
    "night_start": "2026-12-10T22:30:00+06:00",
    "night_end": "2026-12-11T04:00:00+06:00",
    "hold_capacity_per_hour": 5,
    "gap_timeout_ms": 1500,
    "accounts": [
      { "account_id": "A-1", "customer_id": "C-1", "balance": 80000 }
    ],
    "rules": {
      "version": "R-1",
      "default": { "decision": "APPROVE", "reason": "NONE" },
      "rules": []
    }
  }
}
```

```json
{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}
```
HTTP `200`. On invalid ruleset compilation HTTP `422` `{"error":"COMPILATION_FAILED"}`; event still takes its seq; failed-start fallback per Section 1.8 above.

#### Valid TRANSFER (assumes session seq1 + `A-1`; no matching rules; `amount=1000`)

```json
{
  "session_id": "S-DEMO-001",
  "seq": 2,
  "received_at": "2026-12-10T23:00:00+06:00",
  "ts": "2026-12-10T23:00:00+06:00",
  "type": "TRANSFER",
  "customer": {
    "id": "C-1",
    "segment": "SALARIED",
    "age_band": "26-35",
    "account_age_days": 1460,
    "last_active_days": 1,
    "avg_monthly_out": 30000,
    "home_geo": "Dhaka"
  },
  "account_id": "A-1",
  "amount": 1000,
  "rail": "NPSB",
  "device_id": "D-1",
  "geo": "Dhaka",
  "counterparty": {
    "account_id": "X-1",
    "bank": "Eastern Bank",
    "name": "Rakib Traders",
    "first_seen": null
  },
  "memo": "safe synthetic test"
}
```

**Customer** fields `id`, `segment`, `age_band`, `account_age_days`, `last_active_days`, `avg_monthly_out`, `home_geo`. `segment` `STUDENT|SALARIED|BUSINESS|ELDERLY|EXPAT_FAMILY|GENERAL`. `age_band` `18-25|26-35|36-45|46-59|60+`. **Rail** `NPSB|BEFTN|RTGS|INTERNAL`. **Counterparty** `account_id`, `bank`, `name`, `first_seen` (`null` or `YYYY-MM-DD`). Other required fields per type; no invented schema.

### Response

```ts
{
  decision: "APPROVE" | "HOLD" | "DECLINE" | "ACK";
  reason_codes: string[];
  matched_rules: string[];
  actions: Array<{ type: "FREEZE"; account_id: string }>;
  balance_after?: number | null;              // money events
  facts?: Record<string, number | boolean | string | null>;
  explanation?: string;                       // money events; not scored
}
```

#### `APPROVE` (no matching rules; `amount=1000`, opening `80000`, default `APPROVE/NONE`)
```json
{
  "decision": "APPROVE",
  "reason_codes": ["NONE"],
  "matched_rules": [],
  "actions": [],
  "balance_after": 79000,
  "facts": {},
  "explanation": "APPROVE by the default rule (NONE); facts: none."
}
```

#### `HOLD` (original verified P-03 seq6)
```json
{
  "decision": "HOLD",
  "reason_codes": ["ACCOUNT_TAKEOVER"],
  "matched_rules": ["R-ATO-03"],
  "actions": [],
  "balance_after": 65000,
  "facts": {
    "f.mins_since_sim_swap": 15,
    "counterparty.is_new": true,
    "event.amount": 15000,
    "f.out_count_10m": 0,
    "f.failed_logins_45m": 2
  },
  "explanation": "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true, event.amount=15000, f.out_count_10m=0, f.failed_logins_45m=2."
}
```

#### `DECLINE` (matching `CARD_TESTING`, no `freeze`)
```json
{
  "decision": "DECLINE",
  "reason_codes": ["CARD_TESTING"],
  "matched_rules": ["R1"],
  "actions": [],
  "balance_after": 80000,
  "facts": { "event.amount": 1000 },
  "explanation": "DECLINE by R1 (CARD_TESTING); facts: event.amount=1000."
}
```
With matching `DECLINE` + `freeze`, `actions` = `[{"type":"FREEZE","account_id":"A-1"}]`. `ACCOUNT_FROZEN` / `INSUFFICIENT_FUNDS` `DECLINE`s instead carry that pipeline `reason_codes`; money fields remain as implemented.

### Errors

| HTTP | `error` | Meaning |
|---:|---|---|
| `400` | `MALFORMED_JSON` | Body isn't valid JSON object; no event stored |
| `400` | `MISSING_FIELD` | Required field absent / `null` per validation |
| `400` | `INVALID_FIELD` | Wrong type / impossible value; malformed timestamp; non-integer / non-positive `amount`; unknown rail; invalid `seq`; invalid enum; etc. |
| `400` | `UNKNOWN_TYPE` | `type` isn't one of fifteen events |
| `400` | `UNKNOWN_SESSION` | No session; only `SESSION_START seq=1` can create it |
| `400` | `UNKNOWN_ACCOUNT` | Required source / recipient `account_id` doesn't exist in session |
| `400` | other documented `4xx` validation / session errors | PS Section 8.4 |
| `409` | `PAYLOAD_MISMATCH` | Same session + seq + different payload |
| `409` | `STALE_SEQ` | Old seq with no stored event / expired slot |
| `422` | `COMPILATION_FAILED` | Ruleset can't compile; seq consumed; failed SESSION_START fallback / failed RULES_UPDATE preservation |
| `500` | `INTERNAL_ERROR` | Unexpected persistence/processing failure; no internals leaked |
| `404` | `NOT_FOUND` | Unknown route / method |

Error shape `{"error":"<CODE>"}`. No Zod internals, stack, secrets, or connection strings in response. **`ACCOUNT_FROZEN`, `INSUFFICIENT_FUNDS`, `HOLD_CAPACITY_EXCEEDED` are `reason_codes` on valid `DECLINE` / `APPROVE`, not HTTP `error`s.** `explanation` + `facts`, where present, aren't license to invent fields. Unknown response fields aren't added.

---

## Installation and Local Setup

### Prerequisites
- Node.js `24.x`.
- MongoDB replica set or mongos; transactions. Local `.env.example` uses `mongodb://127.0.0.1:27017/?replicaSet=rs0`; local single-node replica set `rs0`, initialize `rs.initiate()`. Standalone local MongoDB can connect but transactions fail. Atlas replica-set / sharded cluster works.
- No real credentials in source. `.env`, `.env.local`, `dist`, `node_modules`, `.vercel`, logs aren't committed; `.env.example` safe template only.

### Clone + install
```bash
git clone https://github.com/Md-sihab11/night-watch.git
cd night-watch
npm install
cp .env.example .env
```

### Run development
```bash
npm run dev
```
`tsx watch src/server.ts`; `http://localhost:3000`. `GET /health` remains up if DB init fails, but `POST /decide` needs working MongoDB + transactions. `PORT` default `3000`. `NODE_ENV=development`. Development/test MongoDB + DB defaults `mongodb://127.0.0.1:27017`, `night_watch`. Copy template; don't commit real `MONGODB_URI`.

### Build + start production
```bash
npm run build
npm start
```
`npm run build` = `tsc`; output `dist/`; `npm start` = `node dist/server.js`. Set `NODE_ENV=production`, `MONGODB_URI`, `MONGODB_DB_NAME`; optional `PORT`, `LOG_LEVEL`. Production requires `MONGODB_URI`, `MONGODB_DB_NAME`; `NODE_ENV=production`. Graceful `SIGINT` / `SIGTERM`, 10s force-shutdown, `closeMongo`. Vercel uses serverless production, not `app.listen`, on `api/index.ts`.

---

## Environment Variables

Only names in `src/config/env.ts`; `.env.example`, if present, is template. **No real secret values.**

| Variable | Required | Purpose | Default / allowed |
|---|---|---|---|
| `NODE_ENV` | No locally; **yes in production** | `development`, `test`, `production`; production requires DB config | `development`; `test`; `production`; production `NODE_ENV=production` |
| `PORT` | No | Local / long-running HTTP port | `3000`; integer `1..65535`. Vercel manages public HTTPS. |
| `MONGODB_URI` | **Production** | `mongodb://` or `mongodb+srv://`; replica set / mongos. Secret. | Development/test `mongodb://127.0.0.1:27017`; template local `replicaSet=rs0`. Never print/commit. |
| `MONGODB_DB_NAME` | **Production** | Database name | `night_watch`; production required |
| `LOG_LEVEL` | No | `debug`, `info`, `warn`, `error` | `info` |

No additional application env vars. **Do not expose `MONGODB_URI`.** `.vercelignore` + `.gitignore` exclude `.env`, `.env.*`, `node_modules`, `dist`, `coverage`. Vercel production env vars are stored in provider settings; not in repo; values hidden. No env/secrets changed by this README.

---

## Development Commands

Verified `package.json` scripts:

```bash
npm install
npm run dev          # tsx watch src/server.ts
npm run build        # tsc
npm start            # node dist/server.js
npm test             # vitest run
npm run test:watch   # vitest
```

Focused tests + filters:
```bash
npx vitest run tests/decision/failed-session-start.test.ts tests/ordering.test.ts
npx vitest run tests/repositories.test.ts tests/transaction.test.ts tests/db.test.ts
npx vitest run tests/decision tests/rules tests/history
npx vitest run -t "reproduces P-03"
```
`npx` invokes local installed Vitest; no new dependency. **No `npm run lint`, `npm run typecheck`, `npm run migrate`, `npm run deploy`, or other package scripts.**

---

## Testing and Build

```bash
npm test
npm run build
```

**Latest verified application release** `97410ac96fd1de40159e2b845963e6f08895a085`, commit `fix: handle failed session start compilation`:

- Focused RL Section 1.8 A-F + P-03 regression `tests/decision/failed-session-start.test.ts`: **6 passed**.
- Full `npm test`: **208 passed, 12 skipped, 0 failed**; test files **19 passed, 1 skipped**.
- `npm run build`: **PASS**, `tsc`, exit `0`.
- Original **P-03** replay: **PASS required checks**, fixture unmodified.
- Ordering + idempotency + relevant MongoDB repository + transaction tests: **PASS**.
- Relevant verified test areas: event schemas + `MALFORMED_JSON`; rule compiler + evaluator; feature resolver; `received_at` + canonical fingerprint; `PAYLOAD_MISMATCH`; `STALE_SEQ`; `COMPILATION_FAILED`; `UNKNOWN_SESSION`; `UNKNOWN_ACCOUNT`; HOLD / ledger / freeze; `HOLD_CAPACITY_EXCEEDED`; `ACCOUNT_FROZEN`; `INSUFFICIENT_FUNDS`; `RULES_UPDATE`; `SESSION_START`; `SESSION_END`; ANALYST_VERDICT; internal transfers; repository + transaction atomicity. No tests removed/weakened.

**P-03 verified checks:** delivery `1,2,4,3,5,6,7`; original timestamps + payload; seq4 waits for seq3; both failed logins; R-ATO-02 not match; R-ATO-03 match; seq6 `HOLD`; `reason_codes=["ACCOUNT_TAKEOVER"]`; `matched_rules=["R-ATO-03"]`; `balance_after=65000`; duplicate doesn't repeat. `P-03 remains correct.`

---

## Deployment

### Vercel production
- **URL:** https://night-watch-henna-ten.vercel.app
- **Application release commit:** `97410ac96fd1de40159e2b845963e6f08895a085`
- **Application release message:** `fix: handle failed session start compilation`
- **Production deployment id at release:** `dpl_6sSzbndCNRM8YhGwwNvmoEcQkoP6`
- **Status at release:** `READY`
- **Deployment URL at release:** `https://night-watch-54pipye8n-shakibs-projects-6a0fb07d.vercel.app`
- **Project:** `shakibs-projects-6a0fb07d/night-watch`; project id `prj_rWCgt4x7VEeun5O3cOop7GXsH4m2`; branch `main`.
- **Source match:** Vercel `meta.githubCommitSha == HEAD == origin/main` at application release; ref `main`; repo `Md-sihab11/night-watch`; commit message match. Vercel `READY`, production. Build `tsc`; remote `npm run build`. Vercel `githubCommitSha` at docs-only commit needn't equal application deployment; no redeploy for README.
- **`api/index.ts`:** Vercel serverless; no `listen`; `src/app.ts`. **`vercel.json`:** `source:"/(.*)"`, `destination:"/api/index"`.
- **`.vercelignore`:** `.env`, `.env.*`, `node_modules`, `dist`, `coverage`, `tests`, `samples`, `docs`, `scripts`.
- **Build/install:** `npm run build`, `npm install`; Node `24.x`; Framework Express. **Production env:** `NODE_ENV=production`, `MONGODB_URI`, `MONGODB_DB_NAME`, `LOG_LEVEL=info`; configured in Vercel, not committed. No secrets / env changes. No unrelated project settings.
- **Vercel Git auto-deploy at release:** not connected; release used existing Vercel CLI `vercel --prod`. `vercel git connect` requires repository access/scope. If connected, pushes to `main` can trigger auto-deploy; this README update must not redeploy.
- **MongoDB + timeout:** transactions; network + permissions; sufficient Vercel `maxDuration` + cold-start measurement; app internal `7s` + DB overhead targets official `8s`; verify selected host. No Vercel plan/runtime changes.
- **Live production verification at application release:** `GET /health` `200 {"status":"ok"}`; valid `POST /decide`; invalid payload `400 MISSING_FIELD`; malformed JSON `400 MALFORMED_JSON`; duplicate replay + no repeated event/balance/ledger/hold; failed `SESSION_START` + `TRANSFER` production fix; session + accounts + `rules=[]` + `version` + `default`; `balance_after`, `facts`, ledger, holds; MongoDB; no unexpected runtime `ERROR`; expected malformed-JSON `WARN`. Safe `S-RELEASE-*`; not `S-014`. No production data deleted/modified; no fabricated checks.
- **GitHub pushed at application release:** `origin/main`; `HEAD == origin/main`; no tracked diffs; only intended app files committed; pre-existing untracked `src/processing/` preserved. Full tests + build + P-03 + production `READY`.
- **Documentation-only release:** `docs: update Night Watch README`; only `README.md`; **no redeploy**.

---

## References

- `docs/specs/Night_Watch_Problem_Statement.pdf`
- `docs/specs/Night_Watch_Rule_Language.pdf` - esp. Sections **1**, **1.1**, **1.7**, **1.8**, **2**, **11**
- `docs/specs/Night_Watch_Night_0.json` - original **P-03**; don't modify fixture/expected values
- `src/validators/event.schemas.ts`, `src/db/documents.ts`, `src/ordering/engine.ts`, `src/decision/processor.ts`, `src/decision/decision-engine.ts`, `src/rules/`, `src/history/`, `src/repositories/`

**Unrelated WIP:** `src/processing/processor.ts`, if present, is pre-existing untracked work; it isn't production-wired, committed, modified, deleted, or force-added by this README task. No additional features or scope changes.
