import { DispatchModelUseCase } from '../../../src/application/use-cases/dispatch-model.use-case.js';
import { InMemoryAdapterRegistry } from '../../../src/infrastructure/adapters/in-memory-adapter-registry.js';
import { InMemoryCircuitBreakerStore } from '../../../src/infrastructure/circuit-breaker/in-memory-circuit-breaker-store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '@oicunt-ai/ai-types';
import type { ProviderExecutionRequest } from '../../../src/application/ports/provider-adapter.port.js';
import {
  GoogleProviderAdapter,
  verifyGoogleCredentials,
} from '../../../src/infrastructure/adapters/google/google-provider.adapter.js';

const adapter = new GoogleProviderAdapter('fixture-key');
function request(
  upstreamModelId = 'gemini-4-hydrogen',
  cancellationSignal = new AbortController().signal,
): ProviderExecutionRequest {
  const target = {
    targetId: 'google-target',
    upstreamModelId,
    provider: 'google',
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
      canonicalModelId: 'oicunt.model.google-test',
      version: 'v1.0.0',
      stream: true,
      messages: [{ role: 'user', content: 'Say hello' }],
      limits: { contextWindowTokens: 128000, maxOutputTokens: 512 },
      pricing: { costPerMillionInputTokens: 0, costPerMillionOutputTokens: 0 },
      eligibleTargets: [target],
      routingPolicy: {
        strategy: 'priority-fallback',
        maxFallbackAttempts: 0,
        requireHealthyTarget: true,
        degradationBehavior: 'fail-fast',
      },
    },
  };
}
async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const items: StreamEvent[] = [];
  for await (const event of stream) items.push(event);
  return items;
}
const providerUsage = {
  promptTokenCount: 8,
  candidatesTokenCount: 3,
  thoughtsTokenCount: 4,
  totalTokenCount: 15,
  cachedContentTokenCount: 2,
};

describe('GoogleProviderAdapter through Model Gateway dispatch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(['unary', 'stream'] as const)(
    'does not retry or fall back on Google quota exhaustion in %s dispatch',
    async (mode) => {
      const fetchMock = vi.fn(async () =>
        Response.json({ error: { status: 'RESOURCE_EXHAUSTED' } }, { status: 429 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const adapterRegistry = new InMemoryAdapterRegistry();
      adapterRegistry.register(adapter);
      const dispatch = new DispatchModelUseCase({
        adapterRegistry,
        circuitBreakerStore: new InMemoryCircuitBreakerStore(),
      });
      const { payload, target } = request();
      const routed = {
        ...payload,
        stream: mode === 'stream',
        eligibleTargets: [target, { ...target, targetId: 'second', priority: 2 }],
        routingPolicy: { ...payload.routingPolicy, maxFallbackAttempts: 2 },
      };

      if (mode === 'stream') {
        const events = await collect(dispatch.executeStream(routed));
        expect(events).toMatchObject([{ event: 'error', data: { code: 'RATE_LIMIT_EXCEEDED' } }]);
      } else {
        await expect(dispatch.executeUnary(routed)).rejects.toMatchObject({
          code: 'RATE_LIMIT_EXCEEDED',
          statusCode: 429,
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

describe('GoogleProviderAdapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses the exact native Gemini model and attributes unary output, finish and reported tokens', async () => {
    const fetchMock = vi.fn(async (_path: string, _options: RequestInit) =>
      Response.json({
        candidates: [
          {
            content: { parts: [{ thought: true, text: 'private' }, { text: 'hello' }] },
            finishReason: 'MAX_TOKENS',
          },
        ],
        usageMetadata: providerUsage,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const input = request();
    const result = await adapter.executeUnary(input);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent',
    );
    expect(options.headers).toMatchObject({ 'x-goog-api-key': 'fixture-key' });
    expect(JSON.parse(options.body as string).generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'LOW',
      includeThoughts: false,
    });
    expect(result).toMatchObject({
      model: input.payload.canonicalModelId,
      finishReason: 'length',
      message: { content: 'hello' },
      usage: {
        promptTokens: 8,
        completionTokens: 7,
        totalTokens: 15,
        cachedTokens: 2,
        reasoningTokens: 4,
        usageSource: 'provider',
      },
    });
  });

  it('does not certify usage with a missing candidate count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 8, totalTokenCount: 15 },
        }),
      ),
    );
    const result = await adapter.executeUnary(request());
    expect(result.usage.usageSource).toBe('unknown');
  });

  it('maps Gemma thinking toggles and filters fragmented raw markup plus native thoughts', async () => {
    const payloads = [
      { candidates: [{ content: { parts: [{ text: '<|chan' }] } }] },
      {
        candidates: [
          {
            content: {
              parts: [{ text: 'nel>thought\nsecret <chan' }, { thought: true, text: 'private' }],
            },
          },
        ],
      },
      {
        candidates: [{ content: { parts: [{ text: 'nel|>hello' }] }, finishReason: 'STOP' }],
        usageMetadata: providerUsage,
      },
    ];
    const fetchMock = vi.fn(
      async (_path: string, _options: RequestInit) =>
        new Response(payloads.map((x) => 'data: ' + JSON.stringify(x) + '\r\n\r\n').join('')),
    );
    vi.stubGlobal('fetch', fetchMock);
    const items = await collect(adapter.executeStream(request('gemma-4-31b-it')));
    expect(fetchMock.mock.calls[0]![0]).toContain('gemma-4-31b-it:streamGenerateContent?alt=sse');
    expect(
      JSON.parse(fetchMock.mock.calls[0]![1].body as string).generationConfig.thinkingConfig,
    ).toEqual({ thinkingLevel: 'MINIMAL', includeThoughts: false });
    expect(items).toMatchObject([
      { event: 'token', data: { delta: 'hello' } },
      { event: 'finish', data: { finishReason: 'stop', usage: { totalTokens: 15 } } },
    ]);
  });

  it('does not retry quota responses or forward upstream messages', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(
        { error: { status: 'RESOURCE_EXHAUSTED', message: 'private provider quota details' } },
        { status: 429 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(collect(adapter.executeStream(request()))).rejects.toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, 'INVALID_REQUEST'],
    [403, 'PROVIDER_AUTHENTICATION_ERROR'],
    [503, 'MODEL_UNAVAILABLE'],
  ] as const)('normalizes HTTP %s', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ error: { message: 'private provider error' } }, { status }),
      ),
    );
    await expect(adapter.executeUnary(request())).rejects.toMatchObject({ code });
  });

  it('rejects an unsupported Gemma effort and unsupported sampling without calling Google', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const input = request('gemma-4-26b-a4b-it');
    await expect(
      adapter.executeUnary({ ...input, payload: { ...input.payload, effort: 'medium' } }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_EFFORT_LEVEL' });
    await expect(
      adapter.executeUnary({ ...input, payload: { ...input.payload, parameters: { seed: 1 } } }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes cancellation to native fetch and normalizes the abort', async () => {
    const abort = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, options: RequestInit) =>
          new Promise((_resolve, reject) =>
            options.signal!.addEventListener('abort', () => reject(options.signal!.reason), {
              once: true,
            }),
          ),
      ),
    );
    const work = collect(adapter.executeStream(request(undefined, abort.signal)));
    abort.abort();
    await expect(work).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
  });

  it('refuses missing credentials and fails credential checks closed', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const missing = new GoogleProviderAdapter('');
    await expect(missing.healthCheck()).resolves.toBe(false);
    await expect(missing.executeUnary(request())).rejects.toMatchObject({
      code: 'PROVIDER_AUTHENTICATION_ERROR',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(verifyGoogleCredentials('wrong-key')).resolves.toBe(false);
  });
});
