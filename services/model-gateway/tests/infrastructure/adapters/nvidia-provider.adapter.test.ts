import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '@oicunt-ai/ai-types';
import type { ProviderExecutionRequest } from '../../../src/application/ports/provider-adapter.port.js';
import { NvidiaProviderAdapter } from '../../../src/infrastructure/adapters/nvidia/nvidia-provider.adapter.js';

const adapter = new NvidiaProviderAdapter('fixture-key');
const usage = {
  prompt_tokens: 8,
  completion_tokens: 5,
  total_tokens: 13,
  completion_tokens_details: { reasoning_tokens: 2 },
  prompt_tokens_details: { cached_tokens: 1 },
};
function request(
  upstreamModelId = 'z-ai/glm-5.3-flash',
  cancellationSignal = new AbortController().signal,
): ProviderExecutionRequest {
  const target = {
    targetId: 'nvidia-target',
    upstreamModelId,
    provider: 'nvidia',
    priority: 1,
    weight: 100,
    supportsStreaming: true,
  };
  return {
    requestId: 'request',
    correlationId: 'correlation',
    completionId: 'completion',
    target,
    cancellationSignal,
    attemptTimeoutMs: 3000,
    payload: {
      requestId: 'request',
      correlationId: 'correlation',
      canonicalModelId: 'oicunt.model.nvidia-test',
      version: 'v1.0.0',
      stream: true,
      messages: [{ role: 'user', content: 'Say hello' }],
      limits: { contextWindowTokens: 262144, maxOutputTokens: 512 },
      pricing: { costPerMillionInputTokens: 0, costPerMillionOutputTokens: 0 },
      eligibleTargets: [target],
      routingPolicy: {
        strategy: 'priority-fallback',
        maxFallbackAttempts: 1,
        requireHealthyTarget: true,
        degradationBehavior: 'fail-fast',
      },
    },
  };
}
function streamResponse(chunks: unknown[]) {
  const body =
    chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\r\n\r\n').join('') +
    'data: [DONE]\r\n\r\n';
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}
async function collect(stream: AsyncIterable<StreamEvent>) {
  const items: StreamEvent[] = [];
  for await (const item of stream) items.push(item);
  return items;
}

describe('NvidiaProviderAdapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('streams the exact prototype model, filters thinking and waits for final usage', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      streamResponse([
        {
          model: 'z-ai/glm-5.3-flash',
          choices: [{ delta: { reasoning_content: 'private', content: '<th' } }],
        },
        { choices: [{ delta: { content: 'ink>private</think>hello' }, finish_reason: 'stop' }] },
        { choices: [], usage },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await collect(adapter.executeStream(request()))).toEqual([
      { event: 'token', data: { delta: 'hello' } },
      {
        event: 'finish',
        data: {
          finishReason: 'stop',
          usage: {
            promptTokens: 8,
            completionTokens: 5,
            totalTokens: 13,
            reasoningTokens: 2,
            cachedTokens: 1,
            usageSource: 'provider',
          },
        },
      },
    ]);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(JSON.parse(options.body as string)).toMatchObject({
      model: 'z-ai/glm-5.3-flash',
      reasoning_effort: 'low',
      max_tokens: 512,
      chat_template_kwargs: { clear_thinking: true },
      stream_options: { include_usage: true },
    });
  });

  it('normalizes unary and separates reasoning on explicit opt-in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          choices: [
            { message: { content: 'hello', reasoning: 'separate' }, finish_reason: 'length' },
          ],
          usage,
        }),
      ),
    );
    const input = request('poolside/laguna-xs-2.1');
    const output = await adapter.executeUnary({
      ...input,
      payload: { ...input.payload, exposeReasoning: true },
    });
    expect(output).toMatchObject({
      model: input.payload.canonicalModelId,
      finishReason: 'length',
      message: {
        content: [
          { type: 'thinking', thinking: 'separate' },
          { type: 'text', text: 'hello' },
        ],
      },
      usage: { completionTokens: 5 },
    });
  });

  it('marks absent or incomplete token counts as unconfirmed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        streamResponse([
          {
            choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8 },
          },
        ]),
      ),
    );
    expect((await collect(adapter.executeStream(request()))).at(-1)).toMatchObject({
      event: 'finish',
      data: { usage: { usageSource: 'unknown' } },
    });
  });

  it.each([
    'data: not-json\n\n',
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
    'data: {"model":"wrong-model","choices":[{"finish_reason":"stop"}]}\n\n',
  ])('fails closed on malformed, truncated or substituted streams', async (body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })),
    );
    await expect(collect(adapter.executeStream(request()))).rejects.toMatchObject({
      code: 'STREAM_INTERRUPTED',
      retryable: false,
    });
  });

  it('propagates cancellation to fetch and reports the normalized cancellation', async () => {
    const abort = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_path: string, opts: RequestInit) =>
          new Promise((_ok, fail) =>
            opts.signal!.addEventListener('abort', () => fail(opts.signal!.reason), { once: true }),
          ),
      ),
    );
    const result = collect(adapter.executeStream(request(undefined, abort.signal)));
    abort.abort();
    await expect(result).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
  });

  it('refuses missing credentials before calling NVIDIA', async () => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    const empty = new NvidiaProviderAdapter('');
    expect(await empty.healthCheck()).toBe(false);
    await expect(empty.executeUnary(request())).rejects.toMatchObject({
      code: 'PROVIDER_AUTHENTICATION_ERROR',
    });
    expect(mock).not.toHaveBeenCalled();
  });

  it.each([
    [429, 'RATE_LIMIT_EXCEEDED', false],
    [402, 'RATE_LIMIT_EXCEEDED', false],
    [403, 'PROVIDER_AUTHENTICATION_ERROR', false],
    [503, 'MODEL_UNAVAILABLE', true],
  ] as const)(
    'normalizes HTTP %s without exposing provider messages',
    async (status, code, retryable) => {
      const mock = vi.fn(async () =>
        Response.json({ error: { message: 'provider-private' } }, { status }),
      );
      vi.stubGlobal('fetch', mock);
      const result = adapter.executeUnary(request());
      await expect(result).rejects.toMatchObject({ code, retryable });
      await expect(result).rejects.not.toThrow('provider-private');
      expect(mock).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects unsupported model-specific options before transport', async () => {
    const mock = vi.fn();
    vi.stubGlobal('fetch', mock);
    const input = request('poolside/laguna-xs-2.1');
    await expect(
      adapter.executeUnary({ ...input, payload: { ...input.payload, effort: 'low' } }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_EFFORT_LEVEL' });
    expect(mock).not.toHaveBeenCalled();
  });
});
