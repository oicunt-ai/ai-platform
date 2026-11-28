/**
 * Schema-aware startup and readiness for the Model Registry.
 *
 * A missing schema must prevent startup, a compatible schema must serve
 * readiness, and readiness must fail if the schema becomes unusable after
 * startup. Fakes only; no live PostgreSQL is contacted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadModelRegistryConfig } from '../../src/config.js';
import { ModelRegistryService } from '../../src/service.js';
import { InMemoryAuditRepository } from '../../src/infrastructure/repositories/in-memory-audit.repository.js';
import { InMemoryModelCache } from '../../src/infrastructure/cache/in-memory-model-cache.js';
import { InMemoryModelRepository } from '../../src/infrastructure/repositories/in-memory-model.repository.js';
import {
  REQUIRED_MODEL_REGISTRY_MIGRATIONS,
  REQUIRED_MODEL_REGISTRY_TABLES,
} from '../../src/infrastructure/database/schema-compat.js';
import type { DatabasePool } from '../../src/infrastructure/database/connection.js';

class FakeRegistrySchemaPool {
  public mode: 'compatible' | 'missing' = 'compatible';

  public async query(text: string, params?: unknown[]) {
    if (text.includes('._migrations')) {
      if (this.mode === 'missing') {
        throw Object.assign(new Error('relation "model_registry._migrations" does not exist'), {
          code: '42P01',
        });
      }
      return {
        rows: REQUIRED_MODEL_REGISTRY_MIGRATIONS.map((name) => ({ name })),
        rowCount: REQUIRED_MODEL_REGISTRY_MIGRATIONS.length,
      };
    }
    if (text.includes('information_schema.columns')) {
      if (this.mode === 'missing') {
        return { rows: [], rowCount: 0 };
      }
      const table = String(params?.[1]);
      const columns = REQUIRED_MODEL_REGISTRY_TABLES[table] ?? [];
      return {
        rows: columns.map((column_name) => ({ column_name })),
        rowCount: columns.length,
      };
    }
    return { rows: [], rowCount: null };
  }

  public async close(): Promise<void> {
    // Nothing to close.
  }
}

function createService(pool: FakeRegistrySchemaPool): ModelRegistryService {
  return new ModelRegistryService({
    dbPool: pool as unknown as DatabasePool,
    modelRepository: new InMemoryModelRepository(),
    auditRepository: new InMemoryAuditRepository(),
    cache: new InMemoryModelCache(),
    config: loadModelRegistryConfig({
      environment: 'test',
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
    }),
  });
}

describe('Model Registry schema-aware startup and readiness', () => {
  let service: ModelRegistryService | undefined;

  afterEach(async () => {
    await service?.stop();
    service = undefined;
  });

  it('starts and reports ready with a compatible schema', async () => {
    service = createService(new FakeRegistrySchemaPool());
    const port = await service.start();

    const res = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status: string; checks: { database: string } } };
    expect(body.data.status).toBe('ready');
    expect(body.data.checks.database).toBe('ok');
  });

  it('refuses to start when the schema is missing', async () => {
    const pool = new FakeRegistrySchemaPool();
    pool.mode = 'missing';
    service = createService(pool);

    await expect(service.start()).rejects.toThrow(/incompatible database schema/);
  });

  it('reports not ready when the schema becomes unusable after startup', async () => {
    const pool = new FakeRegistrySchemaPool();
    service = createService(pool);
    const port = await service.start();

    pool.mode = 'missing';
    const res = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SERVICE_NOT_READY');
  });
});
