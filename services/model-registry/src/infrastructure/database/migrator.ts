import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PoolClient } from 'pg';
import type { DatabasePool } from './connection.js';

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly alreadyApplied: readonly string[];
}

/**
 * Explicit migration runner for the Model Registry schema.
 *
 * Runs ONLY through the standalone migrate entrypoint (`src/migrate.ts`,
 * `pnpm --filter @oicunt-ai/service-model-registry migrate`). Ordinary
 * service startup never invokes this class: startup performs a read-only
 * schema compatibility check instead. Follows the established Model Gateway
 * migrator conventions: one dedicated advisory-locked client, a `_migrations`
 * ledger, and transactional DDL.
 */
export class DatabaseMigrator {
  /** Deterministic 32-bit positive integer lock identifier for PostgreSQL advisory lock */
  public static readonly ADVISORY_LOCK_ID = 742918237;

  constructor(private readonly db: DatabasePool) {}

  public async runMigrations(): Promise<MigrationResult> {
    const migrationFiles = this.getMigrationFiles();
    const client = await this.db.getClient();
    // Tracks whether the unlock outcome left cleanup UNCERTAIN (unlock threw
    // or the connection was lost). Such a session may still hold the advisory
    // lock and must be destroyed, never pooled.
    let unlockUncertain = false;
    try {
      await client.query('SELECT pg_advisory_lock($1)', [DatabaseMigrator.ADVISORY_LOCK_ID]);
      try {
        await this.ensureMigrationTable(client);
        const appliedSet = await this.getAppliedMigrations(client);

        const newlyApplied: string[] = [];
        const alreadyApplied: string[] = [];

        for (const file of migrationFiles) {
          if (appliedSet.has(file.name)) {
            alreadyApplied.push(file.name);
            continue;
          }

          try {
            await client.query('BEGIN');
            await client.query(file.sql);
            await client.query('INSERT INTO model_registry._migrations (name) VALUES ($1)', [
              file.name,
            ]);
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }

          newlyApplied.push(file.name);
        }

        return {
          applied: Object.freeze(newlyApplied),
          alreadyApplied: Object.freeze(alreadyApplied),
        };
      } finally {
        // Unlock on the SAME session that acquired the lock. A throw means
        // cleanup is uncertain and the connection must be destroyed.
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [DatabaseMigrator.ADVISORY_LOCK_ID]);
        } catch {
          unlockUncertain = true;
        }
      }
    } finally {
      if (unlockUncertain) {
        client.release(
          new Error('Uncertain advisory-lock cleanup; destroying connection instead of pooling'),
        );
      } else {
        client.release();
      }
    }
  }

  private async ensureMigrationTable(client: PoolClient): Promise<void> {
    await client.query('CREATE SCHEMA IF NOT EXISTS model_registry');
    await client.query(`
      CREATE TABLE IF NOT EXISTS model_registry._migrations (
        name VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  private async getAppliedMigrations(client: PoolClient): Promise<Set<string>> {
    const res = await client.query<{ name: string }>(
      'SELECT name FROM model_registry._migrations ORDER BY name ASC',
    );
    return new Set(res.rows.map((row) => row.name));
  }

  public getMigrationFiles(): Array<{ name: string; sql: string }> {
    const migrationsDir = this.resolveMigrationsDirectory();

    const fileNames = readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

    if (fileNames.length === 0) {
      throw new Error(`No SQL migration files found in directory '${migrationsDir}'`);
    }

    return fileNames.map((name) => ({
      name,
      sql: readFileSync(join(migrationsDir, name), 'utf-8'),
    }));
  }

  private resolveMigrationsDirectory(): string {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(currentDir, 'migrations'),
      join(currentDir, '../../../src/infrastructure/database/migrations'),
      join(process.cwd(), 'services/model-registry/src/infrastructure/database/migrations'),
      join(process.cwd(), 'src/infrastructure/database/migrations'),
    ];

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }

    throw new Error(
      `Failed to locate migration directory. Checked paths: ${candidates.join(', ')}`,
    );
  }
}
