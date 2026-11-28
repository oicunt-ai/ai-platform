import { describe, expect, it } from 'vitest';
import {
  decodeConversationCursor,
  encodeConversationCursor,
  type Conversation,
} from '../../../src/domain/index.js';
import { ListConversationsUseCase } from '../../../src/application/use-cases/list-conversations.use-case.js';
import { ListMessagesUseCase } from '../../../src/application/use-cases/list-messages.use-case.js';
import { InMemoryConversationRepository } from '../../../src/infrastructure/repositories/in-memory-conversation.repository.js';

const context = { tenantId: 'tenant-a', userId: 'user-a' };

function conversation(id: string, userId = 'user-a'): Conversation {
  return {
    id,
    tenantId: 'tenant-a',
    userId,
    title: id,
    status: 'active',
    metadata: {},
    messageCount: 0,
    totalTokensEstimate: 0,
    createdAt: '2026-11-28T12:00:00.000Z',
    updatedAt: '2026-11-28T12:00:00.000Z',
    lastMessageAt: null,
    retentionExpiresAt: null,
    deletedAt: null,
  };
}

describe('Memory history pagination', () => {
  it('preserves the legacy 20 conversation default and paginates equal timestamps without gaps', async () => {
    const repository = new InMemoryConversationRepository();
    for (let index = 1; index <= 25; index += 1) {
      await repository.createConversation(conversation(`conv_${String(index).padStart(2, '0')}`));
    }
    await repository.createConversation(conversation('conv_00_private', 'user-b'));
    const useCase = new ListConversationsUseCase(repository);

    const legacy = await useCase.execute({}, context);
    expect(legacy.conversations).toHaveLength(20);
    expect(legacy).not.toHaveProperty('page');

    const first = await useCase.execute({ limit: 10 }, context);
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
    expect(first.total).toBe(25);
    expect(first.hasMore).toBe(true);
    expect(first.page?.nextCursor).toBeTruthy();

    const second = await useCase.execute({ limit: 10, cursor: first.page!.nextCursor! }, context);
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
    expect(second.total).toBe(25);
    expect(
      new Set([...first.conversations, ...second.conversations].map((item) => item.id)).size,
    ).toBe(20);

    const otherUser = await useCase.execute(
      { limit: 10, cursor: first.page!.nextCursor! },
      { tenantId: 'tenant-a', userId: 'user-b' },
    );
    expect(otherUser.conversations.map((item) => item.id)).toEqual(['conv_00_private']);
    expect(otherUser.total).toBe(1);
    const otherTenant = await useCase.execute(
      { limit: 10, cursor: first.page!.nextCursor! },
      { tenantId: 'tenant-b', userId: 'user-a' },
    );
    expect(otherTenant.conversations).toEqual([]);
  });

  it('returns newest 50 messages, then pages older with exclusive sequence boundaries despite appends', async () => {
    const repository = new InMemoryConversationRepository();
    await repository.createConversation(conversation('conv_messages'));
    await repository.appendMessages(
      'tenant-a',
      'conv_messages',
      'turn_many',
      Array.from({ length: 105 }, (_, index) => ({
        role: 'user' as const,
        content: `message-${index + 1}`,
      })),
    );
    const useCase = new ListMessagesUseCase(repository);

    const newest = await useCase.execute('conv_messages', { latest: true }, context);
    expect(newest.messages).toHaveLength(50);
    expect(newest.messages[0]?.sequenceNumber).toBe(56);
    expect(newest.messages.at(-1)?.sequenceNumber).toBe(105);
    expect(newest.page).toEqual({ limit: 50, nextBeforeSequence: 56 });

    await repository.appendMessages('tenant-a', 'conv_messages', 'turn_new', [
      { role: 'assistant', content: 'new message' },
    ]);
    const earlier = await useCase.execute(
      'conv_messages',
      { latest: true, beforeSequence: newest.page!.nextBeforeSequence! },
      context,
    );
    expect(earlier.messages.map((item) => item.sequenceNumber)).toEqual(
      Array.from({ length: 50 }, (_, index) => index + 6),
    );
    expect(earlier.page?.nextBeforeSequence).toBe(6);

    const oldest = await useCase.execute(
      'conv_messages',
      { latest: true, beforeSequence: earlier.page!.nextBeforeSequence! },
      context,
    );
    expect(oldest.messages.map((item) => item.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(oldest.hasMore).toBe(false);
    expect(oldest.page?.nextBeforeSequence).toBeNull();
  });

  it('documents live keyset behavior when a later conversation update moves across the cursor', async () => {
    const repository = new InMemoryConversationRepository();
    const orderedConversations: Array<[string, string]> = [
      ['conv_newest', '2026-11-28T12:00:03.000Z'],
      ['conv_middle', '2026-11-28T12:00:02.000Z'],
      ['conv_oldest', '2026-11-28T12:00:01.000Z'],
    ];
    for (const [id, updatedAt] of orderedConversations) {
      await repository.createConversation({ ...conversation(id), updatedAt });
    }
    const useCase = new ListConversationsUseCase(repository);
    const first = await useCase.execute({ limit: 1 }, context);
    expect(first.conversations[0]?.id).toBe('conv_newest');

    await repository.updateConversation('tenant-a', 'conv_oldest', {
      title: 'updated while paging',
    });
    const continuation = await useCase.execute(
      { limit: 2, cursor: first.page!.nextCursor! },
      context,
    );
    expect(continuation.conversations.map((item) => item.id)).toEqual(['conv_middle']);

    const refreshed = await useCase.execute({ limit: 1 }, context);
    expect(refreshed.conversations[0]?.id).toBe('conv_oldest');
  });

  it('handles empty and exactly-full message pages accurately', async () => {
    const repository = new InMemoryConversationRepository();
    await repository.createConversation(conversation('conv_empty'));
    await repository.createConversation(conversation('conv_exact'));
    await repository.appendMessages(
      'tenant-a',
      'conv_exact',
      'turn_exact',
      Array.from({ length: 50 }, (_, index) => ({ role: 'user' as const, content: `${index}` })),
    );
    const useCase = new ListMessagesUseCase(repository);

    const empty = await useCase.execute('conv_empty', { latest: true }, context);
    expect(empty).toMatchObject({
      messages: [],
      hasMore: false,
      page: { limit: 50, nextBeforeSequence: null },
    });
    const exact = await useCase.execute('conv_exact', { latest: true }, context);
    expect(exact.messages).toHaveLength(50);
    expect(exact.hasMore).toBe(false);
    expect(exact.page?.nextBeforeSequence).toBeNull();
  });

  it('uses the actual first sequence as continuation when stored sequences have gaps', async () => {
    const useCase = new ListMessagesUseCase({
      getConversationById: async () => conversation('conv_gaps'),
      listMessages: async () => ({
        messages: [
          {
            id: 'm12',
            conversationId: 'conv_gaps',
            tenantId: 'tenant-a',
            turnId: 't',
            sequenceNumber: 12,
            role: 'user',
            content: '12',
            name: null,
            tokenEstimate: 1,
            metadata: {},
            createdAt: '2026-01-01T00:00:00Z',
          },
          {
            id: 'm5',
            conversationId: 'conv_gaps',
            tenantId: 'tenant-a',
            turnId: 't',
            sequenceNumber: 5,
            role: 'user',
            content: '5',
            name: null,
            tokenEstimate: 1,
            metadata: {},
            createdAt: '2026-01-01T00:00:00Z',
          },
          {
            id: 'm2',
            conversationId: 'conv_gaps',
            tenantId: 'tenant-a',
            turnId: 't',
            sequenceNumber: 2,
            role: 'user',
            content: '2',
            name: null,
            tokenEstimate: 1,
            metadata: {},
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        hasMore: true,
      }),
    } as unknown as ConstructorParameters<typeof ListMessagesUseCase>[0]);
    const page = await useCase.execute('conv_gaps', { latest: true, limit: 3 }, context);
    expect(page.messages.map((item) => item.sequenceNumber)).toEqual([2, 5, 12]);
    expect(page.page?.nextBeforeSequence).toBe(2);
  });

  it('rejects invalid limits, incompatible direction and malformed or cross-kind cursors', async () => {
    const repository = new InMemoryConversationRepository();
    await repository.createConversation(conversation('conv_invalid'));
    const conversations = new ListConversationsUseCase(repository);
    const messages = new ListMessagesUseCase(repository);
    await expect(conversations.execute({ limit: 0 }, context)).rejects.toThrow('between 1 and 100');
    await expect(
      conversations.execute({ cursor: 'eyJraW5kIjoibWVzc2FnZXMifQ' }, context),
    ).rejects.toThrow('Invalid conversation cursor');
    await expect(
      messages.execute('conv_invalid', { latest: true, limit: 101 }, context),
    ).rejects.toThrow('between 1 and 100');
    await expect(
      messages.execute('conv_invalid', { latest: true, afterSequence: 4 }, context),
    ).rejects.toThrow('cannot use afterSequence');
    expect(() => decodeConversationCursor('not-a-cursor')).toThrow('Invalid conversation cursor');
    const invalidIdCursor = Buffer.from(
      JSON.stringify({
        v: 1,
        kind: 'conversations',
        updatedAt: '2026-01-01T00:00:00.000000Z',
        id: '../conversation',
      }),
    ).toString('base64url');
    expect(() => decodeConversationCursor(invalidIdCursor)).toThrow('Invalid conversation cursor');
    expect(() => encodeConversationCursor('2026-11-28T12:00:00.123456Z', '../bad-id')).toThrow(
      'Invalid conversation cursor ID',
    );
    const preciseCursor = encodeConversationCursor('2026-11-28T12:00:00.123456Z', 'conv_precise');
    expect(decodeConversationCursor(preciseCursor).updatedAt).toBe(
      '2026-11-28T12:00:00.123456Z',
    );
    expect(encodeConversationCursor('2026-11-28T12:00:00.123Z', 'conv_1')).toBeTruthy();
  });

  it('keeps cross-user messages denied before applying any cursor', async () => {
    const repository = new InMemoryConversationRepository();
    await repository.createConversation(conversation('conv_private', 'user-b'));
    await repository.appendMessages('tenant-a', 'conv_private', 'turn-b', [
      { role: 'user', content: 'private' },
    ]);
    await expect(
      new ListMessagesUseCase(repository).execute('conv_private', { latest: true }, context),
    ).rejects.toThrow('does not own conversation');
  });
});
