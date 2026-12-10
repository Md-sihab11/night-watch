import { env, type LogLevel } from './config/env.js';

const SEVERITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SINKS: Record<LogLevel, (line: string, extra?: unknown) => void> = {
  debug: (line, extra) =>
    extra === undefined ? console.debug(line) : console.debug(line, extra),
  info: (line, extra) =>
    extra === undefined ? console.info(line) : console.info(line, extra),
  warn: (line, extra) =>
    extra === undefined ? console.warn(line) : console.warn(line, extra),
  error: (line, extra) =>
    extra === undefined ? console.error(line) : console.error(line, extra),
};

function write(level: LogLevel, message: string, extra?: unknown): void {
  if (SEVERITY[level] < SEVERITY[env.LOG_LEVEL]) return;
  SINKS[level](`[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`, extra);
}

/**
 * Minimal level-aware logger driven by the LOG_LEVEL environment variable.
 * Never writes to the HTTP response; logs are for operators only.
 */
export const logger = {
  debug: (message: string, extra?: unknown): void => write('debug', message, extra),
  info: (message: string, extra?: unknown): void => write('info', message, extra),
  warn: (message: string, extra?: unknown): void => write('warn', message, extra),
  error: (message: string, extra?: unknown): void => write('error', message, extra),
};
