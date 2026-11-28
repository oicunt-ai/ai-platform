/**
 * Read-only schema compatibility checks for the Model Registry.
 *
 * Proves that a missing ledger, missing table, missing critical column, and
 * an unreachable database are all reported as incompatible. Fakes only; no
 * live PostgreSQL is contacted.
 */
import { describe, expect, it } from 'vitest';
import {
  MODEL_REGISTRY_SCHEMA,
  REQUIRED_MODEL_REGISTRY_MIGRATIONS,
  REQUIRED_MODEL_REGISTRY_TABLES,
  verifyModelRegistrySchema,
} from '../../src/infrastructure/database/schema-compat.js';
import type { DatabasePool } from '../../src/infrastructure/database/connection.js';

type LedgerMode = 'applied' | 'incomplete' | 'missing';

function fakePool(
  options: {
    ledger?: LedgerMode;
    omitTable?: string;
    omitColumn?: { table: string; column: string };
    unreachable?: boolean;
  } = {},
): DatabasePool {
  return {
    async query(text: string, params?: unknown[]) {
      if (options.unreachable) {
        throw new Error('connection refused');
      }
      if (text.includes('._migrations')) {
        if (options.ledger === 'missing') {
          throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
        }
        const names =
          options.ledger === 'incomplete'
            ? REQUIRED_MODEL_REGISTRY_MIGRATIONS.slice(0, 1)
            : REQUIRED_MODEL_REGISTRY_MIGRATIONS;
        return { rows: names.map((name) => ({ name })), rowCount: names.length };
      }
      if (text.includes('information_schema.columns')) {
        const table = String(params?.[1]);
        if (table === options.omitTable) {
          return { rows: [], rowCount: 0 };
        }
        const columns = REQUIRED_MODEL_REGISTRY_TABLES[table] ?? [];
        const filtered =
          options.omitColumn?.table === table
            ? columns.filter((column) => column !== options.omitColumn?.column)
            : columns;
        return {
          rows: filtered.map((column_name) => ({ column_name })),
          rowCount: filtered.length,
        };
      }
      return { rows: [], rowCount: null };
    },
  } as unknown as DatabasePool;
}

describe('verifyModelRegistrySchema', () => {
  it('accepts a fully migrated schema', async () => {
    await expect(verifyModelRegistrySchema(fakePool())).resolves.toEqual({
      compatible: true,
      problems: [],
    });
  });

  it('reports a missing migration ledger with the migrate command', async () => {
    const report = await verifyModelRegistrySchema(fakePool({ ledger: 'missing' }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain(`${MODEL_REGISTRY_SCHEMA}._migrations`);
    expect(report.problems.join('\n')).toContain(
      'pnpm --filter @oicunt-ai/service-model-registry migrate',
    );
  });

  it('reports a migration missing from the ledger', async () => {
    const report = await verifyModelRegistrySchema(fakePool({ ledger: 'incomplete' }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain('002_add_model_family.sql');
    expect(report.problems.join('\n')).toContain('003_widen_audit_entity_id.sql');
  });

  it('reports a missing required table', async () => {
    const report = await verifyModelRegistrySchema(fakePool({ omitTable: 'model_targets' }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain(
      `required table '${MODEL_REGISTRY_SCHEMA}.model_targets' is missing`,
    );
  });

  it('reports a missing critical column', async () => {
    const report = await verifyModelRegistrySchema(
      fakePool({ omitColumn: { table: 'canonical_models', column: 'family' } }),
    );
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain(
      `required column '${MODEL_REGISTRY_SCHEMA}.canonical_models.family' is missing`,
    );
  });

  it('reports an unreachable database', async () => {
    const report = await verifyModelRegistrySchema(fakePool({ unreachable: true }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain('unreachable');
  });
});
