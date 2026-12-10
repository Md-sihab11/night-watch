import 'dotenv/config';
import { z } from 'zod';

export type NodeEnv = 'development' | 'production' | 'test';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Env {
  NODE_ENV: NodeEnv;
  PORT: number;
  MONGODB_URI: string;
  MONGODB_DB_NAME: string;
  LOG_LEVEL: LogLevel;
}

const DEFAULT_NODE_ENV: NodeEnv = 'development';
const DEFAULT_PORT = 3000;
const DEFAULT_MONGODB_URI = 'mongodb://127.0.0.1:27017/?replicaSet=rs0';
const DEFAULT_MONGODB_DB_NAME = 'night_watch';
const DEFAULT_LOG_LEVEL: LogLevel = 'info';

const nodeEnvSchema = z.enum(['development', 'production', 'test']);
const portSchema = z.coerce.number().int().min(1).max(65535);
const logLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
const mongoUriSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.startsWith('mongodb://') || value.startsWith('mongodb+srv://'),
  );
const dbNameSchema = z.string().min(1);

export class EnvConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `Invalid environment configuration:\n${issues
        .map((issue) => ` - ${issue}`)
        .join('\n')}`,
    );
    this.name = 'EnvConfigError';
    this.issues = issues;
  }
}

type RawEnv = Readonly<Record<string, string | undefined>>;

/**
 * Validates raw environment input with Zod.
 *
 * Error messages only ever mention variable names and their constraints —
 * never the supplied values — so credentials inside MONGODB_URI (or any
 * other variable) cannot leak through logs or error output.
 *
 * Local development gets sensible defaults; production (NODE_ENV=production)
 * fails clearly when required configuration is missing.
 */
export function parseEnv(raw: RawEnv): Env {
  const issues: string[] = [];

  const nodeEnvResult = nodeEnvSchema.safeParse(
    raw.NODE_ENV?.trim() || DEFAULT_NODE_ENV,
  );
  if (!nodeEnvResult.success) {
    issues.push('NODE_ENV: expected one of development, production, test');
  }
  const isProduction =
    nodeEnvResult.success && nodeEnvResult.data === 'production';

  const portResult = portSchema.safeParse(
    raw.PORT?.trim() || String(DEFAULT_PORT),
  );
  if (!portResult.success) {
    issues.push('PORT: expected an integer between 1 and 65535');
  }

  const logLevelResult = logLevelSchema.safeParse(
    raw.LOG_LEVEL?.trim() || DEFAULT_LOG_LEVEL,
  );
  if (!logLevelResult.success) {
    issues.push('LOG_LEVEL: expected one of debug, info, warn, error');
  }

  let mongoUri = isProduction ? '' : DEFAULT_MONGODB_URI;
  const rawMongoUri = raw.MONGODB_URI?.trim();
  if (rawMongoUri) {
    const uriResult = mongoUriSchema.safeParse(rawMongoUri);
    if (uriResult.success) {
      mongoUri = uriResult.data;
    } else {
      issues.push(
        'MONGODB_URI: expected a mongodb:// or mongodb+srv:// connection string',
      );
    }
  } else if (isProduction) {
    issues.push('MONGODB_URI: required when NODE_ENV=production');
  }

  let dbName = isProduction ? '' : DEFAULT_MONGODB_DB_NAME;
  const rawDbName = raw.MONGODB_DB_NAME?.trim();
  if (rawDbName) {
    const dbNameResult = dbNameSchema.safeParse(rawDbName);
    if (dbNameResult.success) {
      dbName = dbNameResult.data;
    } else {
      issues.push('MONGODB_DB_NAME: expected a non-empty string');
    }
  } else if (isProduction) {
    issues.push('MONGODB_DB_NAME: required when NODE_ENV=production');
  }

  if (
    issues.length > 0 ||
    !nodeEnvResult.success ||
    !portResult.success ||
    !logLevelResult.success
  ) {
    throw new EnvConfigError(issues);
  }

  return {
    NODE_ENV: nodeEnvResult.data,
    PORT: portResult.data,
    MONGODB_URI: mongoUri,
    MONGODB_DB_NAME: dbName,
    LOG_LEVEL: logLevelResult.data,
  };
}

/** The validated environment of the running process. Fails fast when invalid. */
export const env: Env = parseEnv(process.env);
