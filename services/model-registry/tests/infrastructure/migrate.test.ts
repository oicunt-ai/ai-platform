/**
 * Regression tests for the explicit Model Registry migrate entrypoint.
 *
 * Proves destination refusal, database-identity verification before DDL,
 * advisory-lock ordering, and secret-free logging. No live database is
 * contacted; pools and clients are faked.
 */
import { describe, expect, it, vi } from 'vitest';
import { MODEL_REGISTRY_DATABASE, type ExplicitMigrationTarget } from '../../src/config.js';
import { runModelRegistryMigration } from '../../src/migrate.js';
import type { DatabasePool } from '../../src/infrastructure/database/connection.js';

const FULL_ENV: Record<string, string> = {
  DATABASE_HOST: '127.0.0.1',
  DATABASE_PORT: '5433',
  DATABASE_USER: 'postgres',
  DATABASE_PASSWORD: 'test-password',
};

async function runCaptured(options: Parameters<typeof runModelRegistryMigration>[0]): Promise<{
  exitCodes: unknown[];
}> {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
  try {
    await runModelRegistryMigration(options);
    return { exitCodes: exit.mock.calls.map((call) => call[0]) };
  } finally {
    exit.mockRestore();
  }
}

function fakePool(options: { identityDatabase?: string; failIdentity?: boolean } = {}) {
  const statements: string[] = [];
  let closed = false;
  let clientAcquired = false;
  const client = {
    async query(text: string) {
      statements.push(text.split('\n')[0]?.trim() ?? text);
      if (text.includes('FROM model_registry._migrations')) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: null };
    },
    release() {},
  };
  const pool = {
    async query(text: string) {
      statements.push(text.split('\n')[0]?.trim() ?? text);
      if (options.failIdentity) {
        throw new Error('connection refused');
      }
      if (text.includes('current_database()')) {
        return {
          rows: [
            {
              version: 'PostgreSQL 16.15',
              database: options.identityDatabase ?? MODEL_REGISTRY_DATABASE,
              user: 'postgres',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: null };
    },
    async getClient() {
      clientAcquired = true;
      return client;
    },
    async close() {
      closed = true;
    },
  };
  return {
    pool: pool as unknown as DatabasePool,
    statements,
    get closed() {
      return closed;
    },
    get clientAcquired() {
      return clientAcquired;
    },
  };
}

describe('runModelRegistryMigration', () => {
  it('refuses before creating any pool when the destination is not configured', async () => {
    const errors: string[] = [];
    const created: ExplicitMigrationTarget[] = [];
    const { exitCodes } = await runCaptured({
      env: {},
      createPool: (target) => {
        created.push(target);
        return fakePool().pool;
      },
      log: () => {},
      logError: (line) => errors.push(line),
    });
    expect(created).toHaveLength(0);
    expect(exitCodes).toEqual([1]);
    expect(errors.join('\n')).toContain('REGISTRY_DB_HOST');
  });

  it('targets oicunt_ai, locks before DDL, and never logs the password', async () => {
    const lines: string[] = [];
    const created: ExplicitMigrationTarget[] = [];
    const fake = fakePool();
    const { exitCodes } = await runCaptured({
      env: { ...FULL_ENV },
      createPool: (target) => {
        created.push(target);
        return fake.pool;
      },
      log: (line) => lines.push(line),
      logError: () => {},
    });

    expect(exitCodes).toEqual([]);
    expect(created).toEqual([
      {
        host: '127.0.0.1',
        port: 5433,
        database: MODEL_REGISTRY_DATABASE,
        user: 'postgres',
        password: 'test-password',
      },
    ]);
    const logged = lines.join('\n');
    expect(logged).toContain('127.0.0.1:5433/oicunt_ai');
    expect(logged).not.toContain('test-password');
    expect(logged).toContain('applied=3');

    const lockIndex = fake.statements.findIndex((line) => line.includes('pg_advisory_lock'));
    const ddlIndex = fake.statements.findIndex((line) => line.includes('CREATE SCHEMA'));
    const unlockIndex = fake.statements.findIndex((line) => line.includes('pg_advisory_unlock'));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(ddlIndex).toBeGreaterThan(lockIndex);
    expect(unlockIndex).toBeGreaterThan(ddlIndex);
    expect(
      fake.statements.some((line) => line.includes('INSERT INTO model_registry._migrations')),
    ).toBe(true);
    expect(fake.closed).toBe(true);
  });

  it('refuses when the live connection identity mismatches the target', async () => {
    const errors: string[] = [];
    const fake = fakePool({ identityDatabase: 'oicunt_memory' });
    const { exitCodes } = await runCaptured({
      env: { ...FULL_ENV },
      createPool: () => fake.pool,
      log: () => {},
      logError: (line) => errors.push(line),
    });

    expect(exitCodes).toEqual([1]);
    expect(errors.join('\n')).toContain("does not match configured migration target 'oicunt_ai'");
    expect(fake.clientAcquired).toBe(false);
    expect(fake.statements.every((line) => line.includes('current_database()'))).toBe(true);
    expect(fake.closed).toBe(true);
  });

  it('fails closed when the database is unreachable, closing the pool', async () => {
    const fake = fakePool({ failIdentity: true });
    const { exitCodes } = await runCaptured({
      env: { ...FULL_ENV },
      createPool: () => fake.pool,
      log: () => {},
      logError: () => {},
    });
    expect(exitCodes).toEqual([1]);
    expect(fake.closed).toBe(true);
  });
});
