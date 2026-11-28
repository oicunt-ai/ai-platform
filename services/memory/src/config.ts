/** Database owned exclusively by the Memory service. */
export const MEMORY_DATABASE = 'oicunt_memory';

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password?: string | undefined;
  readonly ssl?: boolean | undefined;
  readonly maxConnections: number;
  readonly idleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
}

/**
 * Explicit destination for a schema-changing migration.
 *
 * Host, port, user, and password must come from intentional configuration;
 * there are no built-in defaults. The database is fixed to the Memory
 * service's owned database (`oicunt_memory`) and an explicitly configured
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
 * Resolves the destination for the explicit Memory migrate command from
 * MEMORY_DB_* (preferred) or DATABASE_* variables. Refuses to proceed when
 * host, port, user, or password is missing, blank, or malformed, and refuses
 * a configured database that is not `oicunt_memory`. Accepts an explicit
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

  const host = pick('MEMORY_DB_HOST', 'DATABASE_HOST');
  const portRaw = pick('MEMORY_DB_PORT', 'DATABASE_PORT');
  const configuredDatabase = pick('MEMORY_DB_NAME', 'DATABASE_NAME');
  const user = pick('MEMORY_DB_USER', 'DATABASE_USER');
  const password = pick('MEMORY_DB_PASSWORD', 'DATABASE_PASSWORD');

  const missing: string[] = [];
  if (host === undefined) {
    missing.push('MEMORY_DB_HOST (or DATABASE_HOST)');
  }
  if (user === undefined) {
    missing.push('MEMORY_DB_USER (or DATABASE_USER)');
  }
  if (password === undefined) {
    missing.push('MEMORY_DB_PASSWORD (or DATABASE_PASSWORD)');
  }
  let port = Number.NaN;
  if (portRaw !== undefined) {
    const parsed = Number(portRaw);
    if (Number.isInteger(parsed)) {
      port = parsed;
    }
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    missing.push('MEMORY_DB_PORT (or DATABASE_PORT, integer 1-65535)');
  }
  if (missing.length > 0) {
    throw new Error(
      'Refusing to migrate without an explicitly configured destination. Set: ' +
        missing.join(', '),
    );
  }
  if (configuredDatabase !== undefined && configuredDatabase !== MEMORY_DATABASE) {
    throw new Error(
      `Refusing to migrate: configured database '${configuredDatabase}' does not match the Memory database '${MEMORY_DATABASE}'`,
    );
  }
  return {
    host: host as string,
    port,
    database: MEMORY_DATABASE,
    user: user as string,
    password: password as string,
  };
}

export interface MemoryConfig {
  readonly serviceName: string;
  readonly version: string;
  readonly port: number;
  readonly host: string;
  readonly environment: string;
  readonly internalToken?: string | undefined;
  readonly allowedServiceIdentities: readonly string[];
  readonly defaultMaxTokens: number;
  readonly defaultMaxMessages: number;
  readonly maxBodySizeBytes: number;
  readonly shutdownTimeoutMs: number;
  readonly database: DatabaseConfig;
  readonly logLevel: string;
}

export function loadMemoryConfig(overrides?: Partial<MemoryConfig>): MemoryConfig {
  const allowedIdentitiesRaw =
    process.env['ALLOWED_SERVICE_IDENTITIES'] ??
    'ai-orchestrator,billy-api,agent-runner,platform-api-gateway,ai-platform-admin,memory-worker';

  const defaultAllowedIdentities = allowedIdentitiesRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const config: MemoryConfig = {
    serviceName: overrides?.serviceName ?? process.env['SERVICE_NAME'] ?? 'memory',
    version: overrides?.version ?? process.env['SERVICE_VERSION'] ?? '0.1.0',
    port:
      overrides?.port ??
      Number.parseInt(process.env['PORT'] ?? process.env['MEMORY_PORT'] ?? '3005', 10),
    host: overrides?.host ?? process.env['HOST'] ?? '0.0.0.0',
    environment: overrides?.environment ?? process.env['NODE_ENV'] ?? 'development',
    internalToken:
      overrides?.internalToken !== undefined
        ? overrides.internalToken
        : (process.env['MEMORY_INTERNAL_TOKEN'] ?? process.env['INTERNAL_AUTH_TOKEN'] ?? undefined),
    allowedServiceIdentities: Object.freeze(
      overrides?.allowedServiceIdentities ?? defaultAllowedIdentities,
    ),
    defaultMaxTokens:
      overrides?.defaultMaxTokens ??
      Number.parseInt(process.env['DEFAULT_MAX_TOKENS'] ?? '8192', 10),
    defaultMaxMessages:
      overrides?.defaultMaxMessages ??
      Number.parseInt(process.env['DEFAULT_MAX_MESSAGES'] ?? '50', 10),
    maxBodySizeBytes:
      overrides?.maxBodySizeBytes ??
      Number.parseInt(process.env['MAX_BODY_SIZE_BYTES'] ?? '10485760', 10),
    shutdownTimeoutMs:
      overrides?.shutdownTimeoutMs ??
      Number.parseInt(process.env['SHUTDOWN_TIMEOUT_MS'] ?? '5000', 10),
    logLevel: overrides?.logLevel ?? process.env['LOG_LEVEL'] ?? 'info',
    database: {
      host: overrides?.database?.host ?? process.env['DATABASE_HOST'] ?? 'localhost',
      port:
        overrides?.database?.port ?? Number.parseInt(process.env['DATABASE_PORT'] ?? '5432', 10),
      database: overrides?.database?.database ?? process.env['DATABASE_NAME'] ?? MEMORY_DATABASE,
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
    },
  };

  if (config.environment === 'production') {
    const missing = [
      ['MEMORY_INTERNAL_TOKEN', config.internalToken],
      ['DATABASE_HOST', config.database.host],
      ['DATABASE_USER', config.database.user],
      ['DATABASE_PASSWORD', config.database.password],
    ].filter(([, value]) => !value || value.trim().length === 0);
    if (missing.length > 0) {
      throw new Error(
        `Memory production configuration is incomplete: ${missing.map(([name]) => name).join(', ')}`,
      );
    }
  }

  return config;
}
