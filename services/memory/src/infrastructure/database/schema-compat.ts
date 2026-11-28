import type { DatabasePool } from './connection.js';

export interface MemorySchemaCompatibilityReport {
  readonly compatible: boolean;
  /** Human-readable problem descriptions; empty when compatible. */
  readonly problems: readonly string[];
}

export const MEMORY_SCHEMA = 'oicunt_memory';

/** Migration ledger entries this build requires, in application order. */
export const REQUIRED_MEMORY_MIGRATIONS = [
  '001_initial_schema.sql',
  '002_turn_checkpoint_idempotency.sql',
] as const;

/** Tables and columns the Memory repositories and queries depend on. */
export const REQUIRED_MEMORY_TABLES: Readonly<Record<string, readonly string[]>> = {
  conversations: [
    'id',
    'tenant_id',
    'user_id',
    'title',
    'status',
    'metadata',
    'message_count',
    'total_tokens_estimate',
    'created_at',
    'updated_at',
    'last_message_at',
    'retention_expires_at',
    'deleted_at',
  ],
  conversation_messages: [
    'id',
    'conversation_id',
    'tenant_id',
    'turn_id',
    'sequence_number',
    'role',
    'content',
    'name',
    'token_estimate',
    'metadata',
    'created_at',
    'turn_ordinal',
  ],
  conversation_summaries: [
    'id',
    'conversation_id',
    'tenant_id',
    'sequence_start',
    'sequence_end',
    'summary_text',
    'token_estimate',
    'metadata',
    'created_at',
    'updated_at',
  ],
  memory_items: [
    'id',
    'tenant_id',
    'user_id',
    'conversation_id',
    'type',
    'content',
    'token_estimate',
    'status',
    'metadata',
    'created_at',
    'updated_at',
  ],
};

const MIGRATE_COMMAND = 'pnpm --filter @oicunt-ai/service-memory migrate';

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read-only schema compatibility verification for the Memory service.
 *
 * Confirms the migration ledger records every required migration and that
 * every table/column this build depends on exists. Issues SELECT/catalog
 * queries only: no DDL, no migrations, no writes. Ordinary service startup
 * calls this and refuses to boot when the schema is unusable.
 */
export async function verifyMemorySchema(
  db: DatabasePool,
): Promise<MemorySchemaCompatibilityReport> {
  const problems: string[] = [];

  try {
    try {
      const ledger = await db.query<{ name: string }>(
        `SELECT name FROM ${MEMORY_SCHEMA}._migrations`,
      );
      const applied = new Set(ledger.rows.map((row) => row.name));
      for (const migration of REQUIRED_MEMORY_MIGRATIONS) {
        if (!applied.has(migration)) {
          problems.push(
            `required migration '${migration}' is not recorded in ` +
              `${MEMORY_SCHEMA}._migrations (run '${MIGRATE_COMMAND}')`,
          );
        }
      }
    } catch (error) {
      if (errorCode(error) === '42P01') {
        problems.push(
          `migration ledger '${MEMORY_SCHEMA}._migrations' is missing ` +
            `(run '${MIGRATE_COMMAND}')`,
        );
      } else {
        throw error;
      }
    }

    for (const [table, requiredColumns] of Object.entries(REQUIRED_MEMORY_TABLES)) {
      const columns = await db.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2`,
        [MEMORY_SCHEMA, table],
      );
      if (columns.rows.length === 0) {
        problems.push(
          `required table '${MEMORY_SCHEMA}.${table}' is missing ` + `(run '${MIGRATE_COMMAND}')`,
        );
        continue;
      }
      const present = new Set(columns.rows.map((row) => row.column_name));
      for (const column of requiredColumns) {
        if (!present.has(column)) {
          problems.push(`required column '${MEMORY_SCHEMA}.${table}.${column}' is missing`);
        }
      }
    }
  } catch (error) {
    return {
      compatible: false,
      problems: [`memory schema is unreachable: ${errorMessage(error)}`],
    };
  }

  return { compatible: problems.length === 0, problems };
}
