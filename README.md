# Night Watch

Night Watch is a TypeScript/Express event-processing API backed by MongoDB.
The application validates and orders incoming events, applies the documented
banking side effects, resolves historical rule features, and returns a
deterministic decision response.

## Runtime requirements

- Node.js 24.x.
- MongoDB on a replica set or a sharded cluster (mongos). Multi-document
  transactions are required; a standalone MongoDB server is not supported.
- A MongoDB account/database configured with permissions to create the
  collections and indexes declared in `src/db/indexes.ts`.

The shared MongoDB client initializes the required indexes before repository
operations. Event payloads, ordering cursors, leases, decisions, balances,
holds, and history are persisted in MongoDB, so the API does not depend on
process-local state for ordering or idempotency.

## Local development

Copy `.env.example` to `.env`, start a local MongoDB replica set named `rs0`,
and initialize the replica set once with `rs.initiate()`. Then run:

```text
npm install
npm run build
npm test
npm run dev
```

The local API listens on `http://localhost:3000` by default. `GET /health`
does not require a database connection. `POST /decide` accepts one documented
event JSON body. M4 performs validation, session bootstrap, ordering,
out-of-order buffering, duplicate replay, and sequence handling. For each
processable event, the M5–M8 processor runs inside a MongoDB transaction and
stores its response with the applicable account, ledger, hold, freeze, and
counterparty changes.

## HTTP behavior

- `GET /health` returns `200 {"status":"ok"}`.
- `POST /decide` returns the ordered engine's status and structured body.
  Valid events are answered in sequence order. Exact duplicates replay the
  original status and body; a reused sequence with a different payload is
  rejected.
- Validation, unknown-session/account, stale-sequence, payload-mismatch, and
  rule-compilation errors use the documented 4xx responses. Unexpected
  persistence or processing failures return a generic `500` response; details
  are written only to server logs.

Money-in events are credited without rule evaluation. Money-out events apply
the documented frozen/insufficient-funds checks, compile and evaluate the
live rules with history-derived features, then apply `DECLINE > HOLD >
APPROVE` precedence. A hold reserves available balance and consumes hourly
capacity; analyst verdicts release or capture that hold. All matched rules
are retained, while reason codes come only from rules matching the winning
decision.

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `NODE_ENV` | In production | `development`, `test`, or `production` |
| `PORT` | No | HTTP port; defaults to `3000` |
| `MONGODB_URI` | In production | MongoDB replica-set or mongos connection string |
| `MONGODB_DB_NAME` | In production | Database name |
| `LOG_LEVEL` | No | `debug`, `info`, `warn`, or `error`; defaults to `info` |

Production configuration must be supplied through the hosting provider's
environment-variable settings. Do not commit `.env` files or real connection
strings. A standalone local MongoDB URI may connect successfully but will fail
when the application attempts a transaction.

## Deployment

The repository includes a Vercel rewrite to `api/index.ts`; that entry exports
the Express app without starting a persistent listener. The application keeps
ordering state in MongoDB and reuses a warm-instance MongoDB client, so it
does not require a persistent in-memory worker. The configured host must
provide a Node.js 24 runtime and allow a request to run for at least the
ordering engine's 7-second internal deadline, plus database connection and
response overhead. MongoDB must support transactions.

Vercel currently supports Node.js 24.x and documents a default maximum
function duration of 300 seconds with Fluid compute; see its
[Node.js version](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
and [function duration](https://vercel.com/docs/functions/limitations#max-duration)
documentation. The code's internal deadline is below the project's 8-second
request budget, but a cold database connection and network overhead still
affect end-to-end latency. Production environment configuration, plan
settings, and an actual deployment have not been independently verified.
Deploy to a staging project and measure the complete request path before
relying on the 8-second budget. If the selected host cannot meet it, use a
Node.js service with a compatible request timeout and MongoDB replica-set
access.

For a long-running Node.js deployment:

```text
npm run build
npm start
```

The server handles `SIGINT` and `SIGTERM` with graceful HTTP and MongoDB
shutdown. Set `NODE_ENV=production`, `MONGODB_URI`, `MONGODB_DB_NAME`, and
optionally `PORT`/`LOG_LEVEL` in the deployment environment.
