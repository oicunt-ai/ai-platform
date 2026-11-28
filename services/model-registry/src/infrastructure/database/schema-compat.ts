import type { DatabasePool } from './connection.js';

export interface ModelRegistrySchemaCompatibilityReport {
  readonly compatible: boolean;
  /** Human-readable problem descriptions; empty when compatible. */
  readonly problems: readonly string[];
}

export const MODEL_REGISTRY_SCHEMA = 'model_registry';

/** Migration ledger entries this build requires, in application order. */
export const REQUIRED_MODEL_REGISTRY_MIGRATIONS = [
  '001_initial_schema.sql',
  '002_add_model_family.sql',
  '003_widen_audit_entity_id.sql',
] as const;

/** Tables and columns the Registry repositories and catalog queries depend on. */
export const REQUIRED_MODEL_REGISTRY_TABLES: Readonly<Record<string, readonly string[]>> = {
  canonical_models: [
    'id',
    'display_name',
    'description',
    'family',
    'active_version',
    'version_lock',
    'created_at',
    'updated_at',
  ],
  model_versions: [
    'id',
    'canonical_model_id',
    'version',
    'modalities',
    'capabilities',
    'limits',
    'pricing',
    'status',
    'is_immutable',
    'created_at',
    'updated_at',
  ],
  model_targets: [
    'id',
    'model_version_id',
    'provider',
    'upstream_model_id',
    'priority',
    'weight',
    'region',
    'adapter_options',
    'supports_streaming',
    'status',
    'max_concurrency',
    'created_at',
    'updated_at',
  ],
  routing_policies: [
    'id',
    'canonical_model_id',
    'strategy',
    'max_fallback_attempts',
    'require_healthy_target',
    'degradation_behavior',
    'created_at',
    'updated_at',
  ],
  model_aliases: [
    'id',
    'canonical_model_id',
    'alias_name',
    'target_version',
    'tenant_id',
    'created_at',
    'updated_at',
  ],
  audit_events: [
    'id',
    'entity_type',
    'entity_id',
    'action',
    'actor_id',
    'correlation_id',
    'reason',
    'before_state',
    'after_state',
    'created_at',
  ],
};

const MIGRATE_COMMAND = 'pnpm --filter @oicunt-ai/service-model-registry migrate';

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
 * Read-only schema compatibility verification for the Model Registry.
 *
 * Confirms the migration ledger records every required migration and that
 * every table/column this build depends on exists. Issues SELECT/catalog
 * queries only: no DDL, no migrations, no writes. Ordinary service startup
 * calls this and refuses to boot when the schema is unusable.
 */
export async function verifyModelRegistrySchema(
  db: DatabasePool,
): Promise<ModelRegistrySchemaCompatibilityReport> {
  const problems: string[] = [];

  try {
    try {
      const ledger = await db.query<{ name: string }>(
        `SELECT name FROM ${MODEL_REGISTRY_SCHEMA}._migrations`,
      );
      const applied = new Set(ledger.rows.map((row) => row.name));
      for (const migration of REQUIRED_MODEL_REGISTRY_MIGRATIONS) {
        if (!applied.has(migration)) {
          problems.push(
            `required migration '${migration}' is not recorded in ` +
              `${MODEL_REGISTRY_SCHEMA}._migrations (run '${MIGRATE_COMMAND}')`,
          );
        }
      }
    } catch (error) {
      if (errorCode(error) === '42P01') {
        problems.push(
          `migration ledger '${MODEL_REGISTRY_SCHEMA}._migrations' is missing ` +
            `(run '${MIGRATE_COMMAND}')`,
        );
      } else {
        throw error;
      }
    }

    for (const [table, requiredColumns] of Object.entries(REQUIRED_MODEL_REGISTRY_TABLES)) {
      const columns = await db.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2`,
        [MODEL_REGISTRY_SCHEMA, table],
      );
      if (columns.rows.length === 0) {
        problems.push(
          `required table '${MODEL_REGISTRY_SCHEMA}.${table}' is missing ` +
            `(run '${MIGRATE_COMMAND}')`,
        );
        continue;
      }
      const present = new Set(columns.rows.map((row) => row.column_name));
      for (const column of requiredColumns) {
        if (!present.has(column)) {
          problems.push(`required column '${MODEL_REGISTRY_SCHEMA}.${table}.${column}' is missing`);
        }
      }
    }
  } catch (error) {
    return {
      compatible: false,
      problems: [`model registry schema is unreachable: ${errorMessage(error)}`],
    };
  }

  return { compatible: problems.length === 0, problems };
}
