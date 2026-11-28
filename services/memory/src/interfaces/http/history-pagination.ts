import { decodeConversationCursor, InvalidRequestError } from '../../domain/index.js';

function single(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  if (values.length > 1)
    throw new InvalidRequestError(`Query parameter '${name}' must appear once`);
  return values[0];
}

export function decodeConversationId(segment: string): string {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    throw new InvalidRequestError('Invalid conversation identifier');
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new InvalidRequestError('Invalid conversation identifier');
  }
  return id;
}

function positiveInteger(value: string | undefined, name: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidRequestError(`Invalid '${name}' query parameter`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new InvalidRequestError(`'${name}' must be between 1 and ${max}`);
  }
  return parsed;
}

export function parseConversationListPagination(params: URLSearchParams): {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
} {
  for (const key of params.keys()) {
    if (!['userId', 'status', 'limit', 'cursor', 'order'].includes(key)) {
      throw new InvalidRequestError(`Unsupported conversation query parameter '${key}'`);
    }
  }
  const limit = positiveInteger(single(params, 'limit'), 'limit', 100);
  const cursor = single(params, 'cursor');
  if (cursor !== undefined) decodeConversationCursor(cursor);
  return { ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }) };
}

export function parseLatestMessagePagination(params: URLSearchParams): {
  readonly latest: boolean;
  readonly limit?: number | undefined;
  readonly beforeSequence?: number | undefined;
} {
  for (const key of params.keys()) {
    if (!['latest', 'afterSequence', 'beforeSequence', 'limit', 'order'].includes(key)) {
      throw new InvalidRequestError(`Unsupported message query parameter '${key}'`);
    }
  }
  const latest = single(params, 'latest');
  if (latest === undefined) return { latest: false };
  if (latest !== 'true') throw new InvalidRequestError("'latest' must be 'true'");
  if (params.has('afterSequence') || params.has('order')) {
    throw new InvalidRequestError("'latest' cannot be combined with legacy ordering parameters");
  }
  const limit = positiveInteger(single(params, 'limit'), 'limit', 100) ?? 50;
  const beforeSequence = positiveInteger(
    single(params, 'beforeSequence'),
    'beforeSequence',
    2_147_483_647,
  );
  return {
    latest: true,
    limit,
    ...(beforeSequence === undefined ? {} : { beforeSequence }),
  };
}
