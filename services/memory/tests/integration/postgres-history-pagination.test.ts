import { Pool, type QueryResultRow } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { DatabasePool } from '../../src/infrastructure/database/connection.js';
import { ListConversationsUseCase } from '../../src/application/use-cases/list-conversations.use-case.js';
import { ListMessagesUseCase } from '../../src/application/use-cases/list-messages.use-case.js';
import { PostgresConversationRepository } from '../../src/infrastructure/repositories/postgres-conversation.repository.js';

const connectionString = process.env['MEMORY_TEST_DATABASE_URL'];
const databaseUrl = connectionString ? new URL(connectionString) : undefined;
const databaseName = databaseUrl?.pathname.replace(/^\//, '') ?? '';
const isExplicitLocalTestDatabase =
  databaseUrl !== undefined &&
  ['localhost', '127.0.0.1', '::1'].includes(databaseUrl.hostname) &&
  databaseName.toLowerCase().includes('test');

if (connectionString && !isExplicitLocalTestDatabase) {
  throw new Error(
    'MEMORY_TEST_DATABASE_URL must target a loopback database with "test" in its name',
  );
}

describe.skipIf(!isExplicitLocalTestDatabase)('PostgreSQL history pagination integration', () => {
  const pool = new Pool({ connectionString });

  afterAll(async () => {
    await pool.end();
  });

  it('uses real PostgreSQL keyset queries and rolls all synthetic schema/data back', async () => {
    const client = await pool.connect();
    let transactionStarted = false;
    try {
      const identity = await client.query<{ current_database: string }>(
        'SELECT current_database()',
      );
      if (identity.rows[0]?.current_database !== databaseName) {
        throw new Error('Connected PostgreSQL database identity does not match the test URL');
      }
      await client.query('BEGIN');
      transactionStarted = true;
      // CREATE SCHEMA (without IF NOT EXISTS) fails closed if the selected test database
      // is not empty. All DDL and fixture rows are contained in this transaction.
      await client.query('CREATE SCHEMA oicunt_memory');
      await client.query(`
        CREATE TABLE oicunt_memory.conversations (
          id VARCHAR(64) PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL,
          title VARCHAR(255), status VARCHAR(32) NOT NULL, metadata JSONB NOT NULL,
          message_count INTEGER NOT NULL, total_tokens_estimate INTEGER NOT NULL,
          created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
          last_message_at TIMESTAMPTZ, retention_expires_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ
        )
      `);
      await client.query(`
        CREATE TABLE oicunt_memory.conversation_messages (
          id VARCHAR(64) PRIMARY KEY,
          conversation_id VARCHAR(64) NOT NULL REFERENCES oicunt_memory.conversations(id) ON DELETE CASCADE,
          tenant_id VARCHAR(64) NOT NULL, turn_id VARCHAR(64) NOT NULL,
          turn_ordinal INTEGER NOT NULL, sequence_number INTEGER NOT NULL,
          role VARCHAR(32) NOT NULL, content JSONB NOT NULL, name VARCHAR(128),
          token_estimate INTEGER NOT NULL, metadata JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL,
          CONSTRAINT uq_messages_conversation_sequence UNIQUE (conversation_id, sequence_number)
        )
      `);
      await client.query(
        'CREATE INDEX idx_messages_conversation_seq_desc ON oicunt_memory.conversation_messages (conversation_id, sequence_number DESC)',
      );
      await client.query(
        'CREATE INDEX idx_conversations_tenant_updated ON oicunt_memory.conversations (tenant_id, updated_at DESC)',
      );

      const timestamp = '2026-11-28T12:00:00.123458Z';
      for (let index = 1; index <= 25; index += 1) {
        const id = `conv_${String(index).padStart(2, '0')}`;
        await client.query(
          `INSERT INTO oicunt_memory.conversations
            (id, tenant_id, user_id, title, status, metadata, message_count, total_tokens_estimate,
             created_at, updated_at, last_message_at, retention_expires_at, deleted_at)
           VALUES ($1, 'tenant-a', 'user-a', $1, 'active', '{}'::jsonb, 55, 55,
                   $2::timestamptz, $2::timestamptz, NULL, NULL, NULL)`,
          [id, timestamp],
        );
      }
      for (const [id, updatedAt] of [
        ['conv_precision_older', '2026-11-28T12:00:00.123456Z'],
        ['conv_precision_newer', '2026-11-28T12:00:00.123457Z'],
      ]) {
        await client.query(
          `INSERT INTO oicunt_memory.conversations
            (id, tenant_id, user_id, title, status, metadata, message_count, total_tokens_estimate,
             created_at, updated_at, last_message_at, retention_expires_at, deleted_at)
           VALUES ($1, 'tenant-a', 'user-a', $1, 'active', '{}'::jsonb, 0, 0,
                   $2::timestamptz, $2::timestamptz, NULL, NULL, NULL)`,
          [id, updatedAt],
        );
      }
      await client.query(
        `INSERT INTO oicunt_memory.conversations
          (id, tenant_id, user_id, title, status, metadata, message_count, total_tokens_estimate,
           created_at, updated_at, last_message_at, retention_expires_at, deleted_at)
         VALUES ('conv_private', 'tenant-a', 'user-b', 'private', 'active', '{}'::jsonb, 1, 1,
                 $1::timestamptz, $1::timestamptz, NULL, NULL, NULL)`,
        [timestamp],
      );
      await client.query(
        `INSERT INTO oicunt_memory.conversations
          (id, tenant_id, user_id, title, status, metadata, message_count, total_tokens_estimate,
           created_at, updated_at, last_message_at, retention_expires_at, deleted_at)
         VALUES ('conv_other_tenant', 'tenant-b', 'user-a', 'other tenant', 'active', '{}'::jsonb,
                 1, 1, $1::timestamptz, $1::timestamptz, NULL, NULL, NULL)`,
        [timestamp],
      );
      for (let ordinal = 1; ordinal <= 55; ordinal += 1) {
        const sequence = ordinal * 2; // Deliberate gaps exercise exact-boundary pagination.
        await client.query(
          `INSERT INTO oicunt_memory.conversation_messages
            (id, conversation_id, tenant_id, turn_id, turn_ordinal, sequence_number, role,
             content, name, token_estimate, metadata, created_at)
           VALUES ($1, 'conv_25', 'tenant-a', $2, 0, $3, 'user', $4::jsonb, NULL, 1, $5::jsonb, $6::timestamptz)`,
          [
            `msg_${sequence}`,
            `turn_${ordinal}`,
            sequence,
            JSON.stringify(`message-${ordinal}`),
            JSON.stringify({ ordinal }),
            timestamp,
          ],
        );
      }
      await client.query(
        `INSERT INTO oicunt_memory.conversation_messages
          (id, conversation_id, tenant_id, turn_id, turn_ordinal, sequence_number, role,
           content, name, token_estimate, metadata, created_at)
         VALUES ('msg_private', 'conv_private', 'tenant-a', 'turn_private', 0, 1, 'user',
                 '"private"'::jsonb, NULL, 1, '{}'::jsonb, $1::timestamptz)`,
        [timestamp],
      );
      await client.query(
        `INSERT INTO oicunt_memory.conversation_messages
          (id, conversation_id, tenant_id, turn_id, turn_ordinal, sequence_number, role,
           content, name, token_estimate, metadata, created_at)
         VALUES ('msg_other_tenant', 'conv_other_tenant', 'tenant-b', 'turn_other_tenant', 0,
                 1, 'user', '"other-tenant"'::jsonb, NULL, 1, '{}'::jsonb, $1::timestamptz)`,
        [timestamp],
      );

      const database = {
        async query<R extends QueryResultRow>(text: string, params: unknown[] = []) {
          return client.query<R>(text, params as never[]);
        },
      } as unknown as DatabasePool;
      const repository = new PostgresConversationRepository(database);

      const conversations = new ListConversationsUseCase(repository);
      const first = await conversations.execute(
        { limit: 10 },
        { tenantId: 'tenant-a', userId: 'user-a' },
      );
      expect(first.conversations.map((item) => item.id)).toEqual([
        'conv_25',
        'conv_24',
        'conv_23',
        'conv_22',
        'conv_21',
        'conv_20',
        'conv_19',
        'conv_18',
        'conv_17',
        'conv_16',
      ]);
      expect(first.total).toBe(27);
      expect(first.page?.nextCursor).toBeTruthy();
      const second = await conversations.execute(
        { limit: 10, cursor: first.page!.nextCursor! },
        { tenantId: 'tenant-a', userId: 'user-a' },
      );
      expect(second.conversations.map((item) => item.id)).toEqual([
        'conv_15',
        'conv_14',
        'conv_13',
        'conv_12',
        'conv_11',
        'conv_10',
        'conv_09',
        'conv_08',
        'conv_07',
        'conv_06',
      ]);
      expect(second.total).toBe(27);
      const otherUser = await conversations.execute(
        { limit: 10 },
        { tenantId: 'tenant-a', userId: 'user-b' },
      );
      expect(otherUser.conversations.map((item) => item.id)).toEqual(['conv_private']);
      expect(otherUser.total).toBe(1);
      const otherTenant = await conversations.execute(
        { limit: 10 },
        { tenantId: 'tenant-b', userId: 'user-a' },
      );
      expect(otherTenant.conversations.map((item) => item.id)).toEqual(['conv_other_tenant']);
      expect(otherTenant.total).toBe(1);

      const precisionPage = await conversations.execute(
        { limit: 25 },
        { tenantId: 'tenant-a', userId: 'user-a' },
      );
      expect(precisionPage.conversations).toHaveLength(25);
      expect(precisionPage.page?.nextCursor).toBeTruthy();
      const precisionContinuation = await conversations.execute(
        { limit: 10, cursor: precisionPage.page!.nextCursor! },
        { tenantId: 'tenant-a', userId: 'user-a' },
      );
      expect(precisionContinuation.conversations.map((item) => item.id)).toEqual([
        'conv_precision_newer',
        'conv_precision_older',
      ]);

      const messages = new ListMessagesUseCase(repository);
      const latest = await messages.execute(
        'conv_25',
        { latest: true },
        { tenantId: 'tenant-a', userId: 'user-a' },
      );
      expect(latest.messages).toHaveLength(50);
      expect(latest.messages[0]?.sequenceNumber).toBe(12);
      expect(latest.messages.at(-1)?.sequenceNumber).toBe(110);
      expect(latest.page?.nextBeforeSequence).toBe(12);
      const earlier = await messages.execute(
        'conv_25',
        { latest: true, beforeSequence: latest.page!.nextBeforeSequence! },
        { tenantId: 'tenant-a', userId: 'user-a' },
      );
      expect(earlier.messages.map((message) => message.sequenceNumber)).toEqual([2, 4, 6, 8, 10]);
      expect(earlier.hasMore).toBe(false);
      await expect(
        messages.execute(
          'conv_private',
          { latest: true },
          { tenantId: 'tenant-a', userId: 'user-a' },
        ),
      ).rejects.toThrow('does not own conversation');
      await expect(
        messages.execute(
          'conv_other_tenant',
          { latest: true },
          { tenantId: 'tenant-a', userId: 'user-a' },
        ),
      ).rejects.toThrow('not found');
    } finally {
      if (transactionStarted) await client.query('ROLLBACK');
      client.release();
    }
  });
});
