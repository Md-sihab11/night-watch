import { describe, expect, it } from 'vitest';
import { EnvConfigError, parseEnv } from '../src/config/env.js';

describe('parseEnv', () => {
  it('applies local development defaults when nothing is set', () => {
    const env = parseEnv({});

    expect(env).toEqual({
      NODE_ENV: 'development',
      PORT: 3000,
      MONGODB_URI: 'mongodb://127.0.0.1:27017/?replicaSet=rs0',
      MONGODB_DB_NAME: 'night_watch',
      LOG_LEVEL: 'info',
    });
  });

  it('parses a full valid configuration', () => {
    const env = parseEnv({
      NODE_ENV: 'production',
      PORT: '8080',
      MONGODB_URI: 'mongodb://db.internal:27017',
      MONGODB_DB_NAME: 'night_watch_prod',
      LOG_LEVEL: 'warn',
    });

    expect(env).toEqual({
      NODE_ENV: 'production',
      PORT: 8080,
      MONGODB_URI: 'mongodb://db.internal:27017',
      MONGODB_DB_NAME: 'night_watch_prod',
      LOG_LEVEL: 'warn',
    });
  });

  it('fails clearly when production configuration is missing', () => {
    expect(() => parseEnv({ NODE_ENV: 'production' })).toThrow(EnvConfigError);

    try {
      parseEnv({ NODE_ENV: 'production' });
      expect.unreachable('parseEnv should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvConfigError);
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain('MONGODB_URI');
      expect(message).toContain('MONGODB_DB_NAME');
    }
  });

  it('never exposes secret values in error messages', () => {
    const secretUri =
      'mongodb+srv://admin:super-secret-password@cluster0.example.mongodb.net';

    try {
      // Missing MONGODB_DB_NAME forces a validation failure while the secret
      // value is present in the input.
      parseEnv({ NODE_ENV: 'production', MONGODB_URI: secretUri });
      expect.unreachable('parseEnv should have thrown');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain('MONGODB_DB_NAME');
      expect(message).not.toContain('super-secret-password');
      expect(message).not.toContain(secretUri);
    }
  });

  it('rejects an invalid LOG_LEVEL without echoing the value', () => {
    try {
      parseEnv({ LOG_LEVEL: 'verbose' });
      expect.unreachable('parseEnv should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvConfigError);
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain('LOG_LEVEL');
      expect(message).not.toContain('verbose');
    }
  });

  it('rejects an out-of-range PORT', () => {
    expect(() => parseEnv({ PORT: '70000' })).toThrow(EnvConfigError);
    expect(() => parseEnv({ PORT: 'not-a-port' })).toThrow(EnvConfigError);
  });

  it('rejects an invalid NODE_ENV', () => {
    expect(() => parseEnv({ NODE_ENV: 'staging' })).toThrow(EnvConfigError);
  });

  it('rejects a malformed MongoDB URI', () => {
    expect(() => parseEnv({ MONGODB_URI: 'not-a-mongo-uri' })).toThrow(
      EnvConfigError,
    );
  });
});
