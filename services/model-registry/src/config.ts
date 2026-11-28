export type Environment = 'development' | 'staging' | 'production' | 'test';

/** Database owned exclusively by the Model Registry service. */
export const MODEL_REGISTRY_DATABASE = 'oicunt_ai';

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password?: string | undefined;
  readonly ssl: boolean;
  readonly maxConnections: number;
  readonly idleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
}

export interface CacheConfig {
  readonly enabled: boolean;
  readonly defaultTtlSeconds: number;
  readonly staleTtlSeconds: number;
}

/**
 * Explicit destination for a schema-changing migration.
 *
 * Host, port, user, and password must come from intentional configuration;
 * there are no built-in defaults. The database is fixed to the Model
 * Registry's owned database (`oicunt_ai`) and an explicitly configured
 * different name is rejected.
 */
export interface ExplicitMigrationTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
}

function cleanEnvValue(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const text = value.trim();
  return text === '' ? undefined : text;
}

/**
 * Resolves the destination for the explicit Model Registry migrate command
 * from REGISTRY_DB_* (preferred) or DATABASE_* variables. Refuses to proceed
 * when host, port, user, or password is missing, blank, or malformed, and
 * refuses a configured database that is not `oicunt_ai`. Accepts an explicit
 * source record for tests; defaults to the process environment.
 */
export function requireExplicitMigrationTarget(
  source?: Record<string, string | undefined>,
): ExplicitMigrationTarget {
  const env = source ?? process.env;
  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = cleanEnvValue(env[name]);
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  };

  const host = pick('REGISTRY_DB_HOST', 'DATABASE_HOST');
  const portRaw = pick('REGISTRY_DB_PORT', 'DATABASE_PORT');
  const configuredDatabase = pick('REGISTRY_DB_NAME', 'DATABASE_NAME');
  const user = pick('REGISTRY_DB_USER', 'DATABASE_USER');
  const password = pick('REGISTRY_DB_PASSWORD', 'DATABASE_PASSWORD');

  const missing: string[] = [];
  if (host === undefined) {
    missing.push('REGISTRY_DB_HOST (or DATABASE_HOST)');
  }
  if (user === undefined) {
    missing.push('REGISTRY_DB_USER (or DATABASE_USER)');
  }
  if (password === undefined) {
    missing.push('REGISTRY_DB_PASSWORD (or DATABASE_PASSWORD)');
  }
  let port = Number.NaN;
  if (portRaw !== undefined) {
    const parsed = Number(portRaw);
    if (Number.isInteger(parsed)) {
      port = parsed;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    missing.push('REGISTRY_DB_PORT (or DATABASE_PORT, integer 1-65535)');
  }
  if (missing.length > 0) {
    throw new Error(
      'Refusing to migrate without an explicitly configured destination. Set: ' +
        missing.join(', '),
    );
  }
  if (configuredDatabase !== undefined && configuredDatabase !== MODEL_REGISTRY_DATABASE) {
    throw new Error(
      `Refusing to migrate: configured database '${configuredDatabase}' does not match the Model Registry database '${MODEL_REGISTRY_DATABASE}'`,
    );
  }
  return {
    host: host as string,
    port,
    database: MODEL_REGISTRY_DATABASE,
    user: user as string,
    password: password as string,
  };
}

export interface ModelRegistryConfig {
  readonly serviceName: string;
  readonly environment: Environment;
  readonly port: number;
  readonly host: string;
  readonly version: string;
  readonly shutdownTimeoutMs: number;
  readonly enableTelemetry: boolean;
  readonly logLevel: string;
  readonly database: DatabaseConfig;
  readonly cache: CacheConfig;
  readonly allowedServiceIdentities: readonly string[];
  readonly internalAuthToken?: string | undefined;
  readonly maxBodySizeBytes: number;
}

export function resolveEnvironment(raw?: string): Environment {
  const normalized = raw?.toLowerCase().trim();
  switch (normalized) {
    case 'production':
    case 'prod':
      return 'production';
    case 'staging':
    case 'stage':
      return 'staging';
    case 'test':
      return 'test';
    default:
      return 'development';
  }
}

export function loadModelRegistryConfig(
  overrides?: Partial<ModelRegistryConfig>,
): ModelRegistryConfig {
  const env = overrides?.environment ?? resolveEnvironment(process.env['NODE_ENV']);
  const port = overrides?.port ?? Number.parseInt(process.env['PORT'] ?? '3001', 10);
  const host = overrides?.host ?? process.env['HOST'] ?? '0.0.0.0';
  const shutdownTimeoutMs =
    overrides?.shutdownTimeoutMs ??
    Number.parseInt(process.env['SHUTDOWN_TIMEOUT_MS'] ?? '5000', 10);
  const enableTelemetry = overrides?.enableTelemetry ?? process.env['ENABLE_TELEMETRY'] !== 'false';
  const logLevel = overrides?.logLevel ?? process.env['LOG_LEVEL'] ?? 'info';

  const dbConfig: DatabaseConfig = {
    host: overrides?.database?.host ?? process.env['DATABASE_HOST'] ?? 'localhost',
    port: overrides?.database?.port ?? Number.parseInt(process.env['DATABASE_PORT'] ?? '5432', 10),
    database:
      overrides?.database?.database ?? process.env['DATABASE_NAME'] ?? MODEL_REGISTRY_DATABASE,
    user: overrides?.database?.user ?? process.env['DATABASE_USER'] ?? 'postgres',
    password: overrides?.database?.password ?? process.env['DATABASE_PASSWORD'] ?? '',
    ssl: overrides?.database?.ssl ?? process.env['DATABASE_SSL'] === 'true',
    maxConnections:
      overrides?.database?.maxConnections ??
      Number.parseInt(process.env['DATABASE_POOL_MAX'] ?? '20', 10),
    idleTimeoutMs:
      overrides?.database?.idleTimeoutMs ??
      Number.parseInt(process.env['DATABASE_IDLE_TIMEOUT_MS'] ?? '10000', 10),
    connectionTimeoutMs:
      overrides?.database?.connectionTimeoutMs ??
      Number.parseInt(process.env['DATABASE_CONN_TIMEOUT_MS'] ?? '3000', 10),
  };

  const cacheConfig: CacheConfig = {
    enabled: overrides?.cache?.enabled ?? process.env['CACHE_ENABLED'] !== 'false',
    defaultTtlSeconds:
      overrides?.cache?.defaultTtlSeconds ??
      Number.parseInt(process.env['CACHE_DEFAULT_TTL_SECONDS'] ?? '60', 10),
    staleTtlSeconds:
      overrides?.cache?.staleTtlSeconds ??
      Number.parseInt(process.env['CACHE_STALE_TTL_SECONDS'] ?? '300', 10),
  };

  const allowedServiceIdentities =
    overrides?.allowedServiceIdentities ??
    (process.env['ALLOWED_SERVICE_IDENTITIES']
      ? process.env['ALLOWED_SERVICE_IDENTITIES'].split(',').map((s) => s.trim())
      : ['ai-orchestrator', 'model-gateway', 'ai-platform-admin']);

  const config: ModelRegistryConfig = {
    serviceName: overrides?.serviceName ?? 'model-registry',
    environment: env,
    port: Number.isNaN(port) ? 3001 : port,
    host,
    version: overrides?.version ?? '0.1.0',
    shutdownTimeoutMs: Number.isNaN(shutdownTimeoutMs) ? 5000 : shutdownTimeoutMs,
    enableTelemetry,
    logLevel,
    database: Object.freeze(dbConfig),
    cache: Object.freeze(cacheConfig),
    allowedServiceIdentities: Object.freeze(allowedServiceIdentities),
    internalAuthToken:
      overrides?.internalAuthToken ??
      process.env['MODEL_REGISTRY_INTERNAL_TOKEN'] ??
      process.env['INTERNAL_AUTH_TOKEN'],
    maxBodySizeBytes:
      overrides?.maxBodySizeBytes ??
      Number.parseInt(process.env['MAX_BODY_SIZE_BYTES'] ?? '1048576', 10),
  };

  if (config.port < 0 || config.port > 65535) {
    throw new Error(`Invalid port configuration: ${config.port}`);
  }

  if (env === 'production') {
    const missing = [
      ['MODEL_REGISTRY_INTERNAL_TOKEN', config.internalAuthToken],
      ['DATABASE_HOST', config.database.host],
      ['DATABASE_USER', config.database.user],
      ['DATABASE_PASSWORD', config.database.password],
    ].filter(([, value]) => !value || value.trim().length === 0);
    if (missing.length > 0) {
      throw new Error(
        `Model Registry production configuration is incomplete: ${missing.map(([name]) => name).join(', ')}`,
      );
    }
  }

  return Object.freeze(config);
}
