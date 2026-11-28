import type { ConversationMessage, ListMessagesQuery } from '../../domain/index.js';
import {
  ConversationDeletedError,
  ConversationNotFoundError,
  InvalidRequestError,
  UserMismatchError,
} from '../../domain/index.js';
import type { ConversationRepositoryPort } from '../ports/conversation-repository.port.js';

export interface ListMessagesContext {
  readonly tenantId: string;
  readonly userId?: string | undefined;
  readonly callerServiceName?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export class ListMessagesUseCase {
  constructor(private readonly repository: ConversationRepositoryPort) {}

  public async execute(
    conversationId: string,
    query: ListMessagesQuery,
    context: ListMessagesContext,
  ): Promise<{
    readonly messages: readonly ConversationMessage[];
    readonly hasMore: boolean;
    readonly page?:
      { readonly limit: number; readonly nextBeforeSequence: number | null } | undefined;
  }> {
    if (!context.tenantId || context.tenantId.trim().length === 0) {
      throw new InvalidRequestError('Tenant ID is required');
    }
    if (!conversationId || conversationId.trim().length === 0) {
      throw new InvalidRequestError('Conversation ID is required');
    }

    const conversation = await this.repository.getConversationById(
      context.tenantId,
      conversationId,
      context.signal,
    );

    if (!conversation) {
      throw new ConversationNotFoundError(conversationId);
    }

    if (conversation.status === 'deleted') {
      throw new ConversationDeletedError(conversationId);
    }

    if (context.userId && conversation.userId !== context.userId) {
      throw new UserMismatchError(
        `User '${context.userId}' does not own conversation '${conversationId}'`,
      );
    }

    if (query.latest && query.afterSequence !== undefined) {
      throw new InvalidRequestError('Latest message pagination cannot use afterSequence');
    }
    const limit = query.limit ?? 50;
    if (query.latest && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
      throw new InvalidRequestError('Message page limit must be an integer between 1 and 100');
    }

    const effectiveQuery: ListMessagesQuery = {
      ...query,
      limit: Math.min(100, Math.max(1, limit)),
    };

    const result = await this.repository.listMessages(
      context.tenantId,
      conversationId,
      effectiveQuery,
      context.signal,
    );
    if (!query.latest) return result;

    const messages = [...result.messages].reverse();
    return {
      messages,
      hasMore: result.hasMore,
      page: {
        limit,
        nextBeforeSequence: result.hasMore ? (messages[0]?.sequenceNumber ?? null) : null,
      },
    };
  }
}
