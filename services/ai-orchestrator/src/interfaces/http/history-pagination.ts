import { InvalidRequestError } from '../../domain/errors.js';

function single(params: URLSearchParams, name: string): string | undefined {
  const values = params.getAll(name);
  if (values.length > 1)
    throw new InvalidRequestError(`Query parameter '${name}' must appear once`);
  return values[0];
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

function validateConversationCursor(cursor: string): void {
  if (!/^[A-Za-z0-9_-]{1,342}$/.test(cursor)) {
    throw new InvalidRequestError('Invalid conversation cursor');
  }
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.length > 256 || bytes.toString('base64url') !== cursor) throw new Error();
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const payload = value as Record<string, unknown>;
    if (
      Object.keys(payload).sort().join(',') !== 'id,kind,updatedAt,v' ||
      payload['v'] !== 1 ||
      payload['kind'] !== 'conversations' ||
      typeof payload['id'] !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(payload['id']) ||
      typeof payload['updatedAt'] !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(payload['updatedAt']) ||
      !Number.isFinite(Date.parse(payload['updatedAt'])) ||
      new Date(Date.parse(payload['updatedAt'])).toISOString().slice(0, 19) !==
        payload['updatedAt'].slice(0, 19)
    ) {
      throw new Error();
    }
  } catch {
    throw new InvalidRequestError('Invalid conversation cursor');
  }
}

export function parseConversationListQuery(params: URLSearchParams): {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
} {
  for (const key of params.keys()) {
    if (key !== 'limit' && key !== 'cursor') {
      throw new InvalidRequestError(`Unsupported conversation query parameter '${key}'`);
    }
  }
  const limit = positiveInteger(single(params, 'limit'), 'limit', 100);
  const cursor = single(params, 'cursor');
  if (cursor !== undefined) validateConversationCursor(cursor);
  return { ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }) };
}

export function parseMessageListQuery(params: URLSearchParams): {
  readonly latest: boolean;
  readonly limit?: number | undefined;
  readonly beforeSequence?: number | undefined;
} | null {
  if ([...params.keys()].length === 0) return null;
  for (const key of params.keys()) {
    if (key !== 'latest' && key !== 'limit' && key !== 'beforeSequence') {
      throw new InvalidRequestError(`Unsupported message query parameter '${key}'`);
    }
  }
  const latest = single(params, 'latest');
  if (latest !== 'true')
    throw new InvalidRequestError("'latest=true' is required for message pagination");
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
