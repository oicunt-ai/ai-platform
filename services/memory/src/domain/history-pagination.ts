import { InvalidRequestError } from './errors.js';

export interface ConversationCursor {
  readonly updatedAt: string;
  readonly id: string;
}

const CURSOR_MAX_BYTES = 256;
const TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/;

export function normalizeConversationTimestamp(value: string): string {
  const match = TIMESTAMP_PATTERN.exec(value);
  const parsed = Date.parse(value);
  if (
    !match ||
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 19) !== match[1]
  ) {
    throw new InvalidRequestError('Invalid conversation cursor timestamp');
  }
  return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

export function encodeConversationCursor(updatedAt: string, id: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new InvalidRequestError('Invalid conversation cursor ID');
  }
  const payload = JSON.stringify({
    v: 1,
    kind: 'conversations',
    updatedAt: normalizeConversationTimestamp(updatedAt),
    id,
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  if (Buffer.byteLength(payload) > CURSOR_MAX_BYTES) {
    throw new InvalidRequestError('Conversation cursor is too large');
  }
  return encoded;
}

export function decodeConversationCursor(cursor: string): ConversationCursor {
  if (!/^[A-Za-z0-9_-]{1,342}$/.test(cursor)) {
    throw new InvalidRequestError('Invalid conversation cursor');
  }

  let raw: string;
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    if (bytes.length > CURSOR_MAX_BYTES || bytes.toString('base64url') !== cursor) {
      throw new Error('Invalid encoding');
    }
    raw = bytes.toString('utf8');
  } catch {
    throw new InvalidRequestError('Invalid conversation cursor');
  }

  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const payload = value as Record<string, unknown>;
    if (
      Object.keys(payload).sort().join(',') !== 'id,kind,updatedAt,v' ||
      payload['v'] !== 1 ||
      payload['kind'] !== 'conversations' ||
      typeof payload['id'] !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(payload['id']) ||
      typeof payload['updatedAt'] !== 'string'
    ) {
      throw new Error();
    }
    return { id: payload['id'], updatedAt: normalizeConversationTimestamp(payload['updatedAt']) };
  } catch {
    throw new InvalidRequestError('Invalid conversation cursor');
  }
}
