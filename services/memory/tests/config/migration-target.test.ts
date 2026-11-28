/**
 * Regression tests for the explicit Memory migration destination.
 *
 * The migrate command must refuse to proceed unless host, port, user, and
 * password are intentionally configured, and must always target the
 * Memory-owned database. No live database is contacted.
 */
import { describe, expect, it } from 'vitest';
import { MEMORY_DATABASE, requireExplicitMigrationTarget } from '../../src/config.js';

const BASE_ENV: Record<string, string> = {
  DATABASE_HOST: '127.0.0.1',
  DATABASE_PORT: '5433',
  DATABASE_USER: 'postgres',
  DATABASE_PASSWORD: 'test-password',
};

describe('requireExplicitMigrationTarget (Memory)', () => {
  it('resolves the service-owned database from DATABASE_* settings', () => {
    expect(requireExplicitMigrationTarget({ ...BASE_ENV })).toEqual({
      host: '127.0.0.1',
      port: 5433,
      database: MEMORY_DATABASE,
      user: 'postgres',
      password: 'test-password',
    });
  });

  it('prefers MEMORY_DB_* over DATABASE_*', () => {
    expect(
      requireExplicitMigrationTarget({
        ...BASE_ENV,
        MEMORY_DB_HOST: 'db.internal',
        MEMORY_DB_PORT: '6432',
        MEMORY_DB_USER: 'migrator',
        MEMORY_DB_PASSWORD: 'other-password',
      }),
    ).toEqual({
      host: 'db.internal',
      port: 6432,
      database: MEMORY_DATABASE,
      user: 'migrator',
      password: 'other-password',
    });
  });

  it('accepts an explicitly configured matching database name', () => {
    expect(
      requireExplicitMigrationTarget({ ...BASE_ENV, DATABASE_NAME: MEMORY_DATABASE }).database,
    ).toBe(MEMORY_DATABASE);
  });

  it('refuses an explicitly configured different database name', () => {
    expect(() =>
      requireExplicitMigrationTarget({ ...BASE_ENV, DATABASE_NAME: 'oicunt_ai' }),
    ).toThrow(/does not match the Memory database/);
    expect(() =>
      requireExplicitMigrationTarget({ ...BASE_ENV, MEMORY_DB_NAME: 'oicunt_usage' }),
    ).toThrow(/does not match the Memory database/);
  });

  it('refuses an empty environment naming every required variable', () => {
    expect(() => requireExplicitMigrationTarget({})).toThrow(/MEMORY_DB_HOST/);
    expect(() => requireExplicitMigrationTarget({})).toThrow(/MEMORY_DB_USER/);
    expect(() => requireExplicitMigrationTarget({})).toThrow(/MEMORY_DB_PASSWORD/);
    expect(() => requireExplicitMigrationTarget({})).toThrow(/MEMORY_DB_PORT/);
  });

  it('treats blank values as unset and rejects partial configuration', () => {
    expect(() => requireExplicitMigrationTarget({ ...BASE_ENV, DATABASE_HOST: '   ' })).toThrow(
      /MEMORY_DB_HOST/,
    );
    expect(() =>
      requireExplicitMigrationTarget({
        DATABASE_HOST: '127.0.0.1',
        DATABASE_PORT: '5433',
      }),
    ).toThrow(/MEMORY_DB_USER/);
  });

  it.each(['abc', '0', '-1', '65536', '54.5', ''])('rejects invalid port %j', (port) => {
    expect(() => requireExplicitMigrationTarget({ ...BASE_ENV, DATABASE_PORT: port })).toThrow(
      /MEMORY_DB_PORT \(or DATABASE_PORT, integer 1-65535\)/,
    );
  });

  it('never falls back to localhost:5432-style defaults', () => {
    const withoutPort = { ...BASE_ENV };
    delete withoutPort['DATABASE_PORT'];
    expect(() => requireExplicitMigrationTarget(withoutPort)).toThrow(/MEMORY_DB_PORT/);
  });
});
