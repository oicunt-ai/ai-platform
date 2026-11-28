import type { Conversation, ListConversationsQuery } from '../../domain/index.js';
import { decodeConversationCursor, InvalidRequestError } from '../../domain/index.js';
import type { ConversationRepositoryPort } from '../ports/conversation-repository.port.js';

export interface ListConversationsContext {
  readonly tenantId: string;
  readonly userId?: string | undefined;
  readonly callerServiceName?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export class ListConversationsUseCase {
  constructor(private readonly repository: ConversationRepositoryPort) {}

  public async execute(
    query: ListConversationsQuery,
    context: ListConversationsContext,
  ): Promise<{
    readonly conversations: readonly Conversation[];
    readonly total: number;
    readonly hasMore: boolean;
    readonly page?: { readonly limit: number; readonly nextCursor: string | null } | undefined;
  }> {
    if (!context.tenantId || context.tenantId.trim().length === 0) {
      throw new InvalidRequestError('Tenant ID is required');
    }

    const limit = query.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidRequestError('Conversation page limit must be an integer between 1 and 100');
    }
    if (query.cursor) decodeConversationCursor(query.cursor);
    if (query.cursor && query.order === 'asc') {
      throw new InvalidRequestError('Conversation cursor pagination requires descending order');
    }

    const effectiveUserId = context.userId ?? query.userId;

    const effectiveQuery: ListConversationsQuery = {
      ...query,
      userId: effectiveUserId,
    };

    const result = await this.repository.listConversations(
      context.tenantId,
      effectiveQuery,
      context.signal,
    );
    if ((query.limit === undefined && query.cursor === undefined) || query.order === 'asc')
      return result;

    return {
      conversations: result.conversations,
      total: result.total,
      hasMore: result.hasMore,
      page: { limit, nextCursor: result.nextCursor ?? null },
    };
  }
}
