/**
 * Schema-aware startup and readiness for the Memory service.
 *
 * A missing schema must prevent startup, a compatible schema must serve
 * readiness, and readiness must fail if the schema becomes unusable after
 * startup. Fakes only; no live PostgreSQL is contacted.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadMemoryConfig } from '../../src/config.js';
import { MemoryService } from '../../src/service.js';
import { InMemoryConversationRepository } from '../../src/infrastructure/repositories/in-memory-conversation.repository.js';
import {
  REQUIRED_MEMORY_MIGRATIONS,
  REQUIRED_MEMORY_TABLES,
} from '../../src/infrastructure/database/schema-compat.js';
import type { DatabasePool } from '../../src/infrastructure/database/connection.js';

class FakeMemorySchemaPool {
  public mode: 'compatible' | 'missing' = 'compatible';

  public async query(text: string, params?: unknown[]) {
    if (text.includes('._migrations')) {
      if (this.mode === 'missing') {
        throw Object.assign(new Error('relation "oicunt_memory._migrations" does not exist'), {
          code: '42P01',
        });
      }
      return {
        rows: REQUIRED_MEMORY_MIGRATIONS.map((name) => ({ name })),
        rowCount: REQUIRED_MEMORY_MIGRATIONS.length,
      };
    }
    if (text.includes('information_schema.columns')) {
      if (this.mode === 'missing') {
        return { rows: [], rowCount: 0 };
      }
      const table = String(params?.[1]);
      const columns = REQUIRED_MEMORY_TABLES[table] ?? [];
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

function createService(pool: FakeMemorySchemaPool): MemoryService {
  return new MemoryService({
    dbPool: pool as unknown as DatabasePool,
    repository: new InMemoryConversationRepository(),
    config: loadMemoryConfig({
      port: 0,
      host: '127.0.0.1',
      environment: 'test',
      logLevel: 'silent',
      internalToken: 'test-memory-internal-token',
      allowedServiceIdentities: ['ai-orchestrator'],
    }),
  });
}

describe('Memory schema-aware startup and readiness', () => {
  let service: MemoryService | undefined;

  afterEach(async () => {
    await service?.stop();
    service = undefined;
  });

  it('starts and reports ready with a compatible schema', async () => {
    service = createService(new FakeMemorySchemaPool());
    const port = await service.start();

    const res = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; database: string };
    expect(body).toEqual({ status: 'ready', database: 'connected' });
  });

  it('refuses to start when the schema is missing', async () => {
    const pool = new FakeMemorySchemaPool();
    pool.mode = 'missing';
    service = createService(pool);

    await expect(service.start()).rejects.toThrow(/incompatible database schema/);
  });

  it('reports not ready when the schema becomes unusable after startup', async () => {
    const pool = new FakeMemorySchemaPool();
    service = createService(pool);
    const port = await service.start();

    pool.mode = 'missing';
    const res = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; database: string };
    expect(body.status).toBe('not_ready');
    expect(body.database).toBe('disconnected');
  });
});
