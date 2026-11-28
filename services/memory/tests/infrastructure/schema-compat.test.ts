/**
 * Read-only schema compatibility checks for the Memory service.
 *
 * Proves that a missing ledger, missing table, missing critical column, and
 * an unreachable database are all reported as incompatible. Fakes only; no
 * live PostgreSQL is contacted.
 */
import { describe, expect, it } from 'vitest';
import {
  MEMORY_SCHEMA,
  REQUIRED_MEMORY_MIGRATIONS,
  REQUIRED_MEMORY_TABLES,
  verifyMemorySchema,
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
            ? REQUIRED_MEMORY_MIGRATIONS.slice(0, 1)
            : REQUIRED_MEMORY_MIGRATIONS;
        return { rows: names.map((name) => ({ name })), rowCount: names.length };
      }
      if (text.includes('information_schema.columns')) {
        const table = String(params?.[1]);
        if (table === options.omitTable) {
          return { rows: [], rowCount: 0 };
        }
        const columns = REQUIRED_MEMORY_TABLES[table] ?? [];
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

describe('verifyMemorySchema', () => {
  it('accepts a fully migrated schema', async () => {
    await expect(verifyMemorySchema(fakePool())).resolves.toEqual({
      compatible: true,
      problems: [],
    });
  });

  it('reports a missing migration ledger with the migrate command', async () => {
    const report = await verifyMemorySchema(fakePool({ ledger: 'missing' }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain(`${MEMORY_SCHEMA}._migrations`);
    expect(report.problems.join('\n')).toContain('pnpm --filter @oicunt-ai/service-memory migrate');
  });

  it('reports a migration missing from the ledger', async () => {
    const report = await verifyMemorySchema(fakePool({ ledger: 'incomplete' }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain('002_turn_checkpoint_idempotency.sql');
  });

  it('reports a missing required table', async () => {
    const report = await verifyMemorySchema(fakePool({ omitTable: 'conversation_messages' }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain(
      `required table '${MEMORY_SCHEMA}.conversation_messages' is missing`,
    );
  });

  it('reports a missing critical column', async () => {
    const report = await verifyMemorySchema(
      fakePool({ omitColumn: { table: 'conversation_messages', column: 'turn_ordinal' } }),
    );
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain(
      `required column '${MEMORY_SCHEMA}.conversation_messages.turn_ordinal' is missing`,
    );
  });

  it('reports an unreachable database', async () => {
    const report = await verifyMemorySchema(fakePool({ unreachable: true }));
    expect(report.compatible).toBe(false);
    expect(report.problems.join('\n')).toContain('unreachable');
  });
});
