import { VisibleText, readSseJson } from '../provider-stream.js';
import type { FinishReason, NormalizedCompletionData, StreamEvent } from '@oicunt-ai/ai-types';
import type { TokenUsage } from '@oicunt-ai/model-types';
import type {
  IProviderAdapter,
  ProviderExecutionRequest,
} from '../../../application/ports/provider-adapter.port.js';
import {
  ContentPolicyViolationError,
  ContextWindowExceededError,
  GatewayError,
  InferenceTimeoutError,
  InvalidRequestError,
  ModelUnavailableError,
  ProviderAuthenticationError,
  RequestCancelledError,
  StreamInterruptedError,
  UnsupportedCapabilityError,
  UnsupportedEffortLevelError,
} from '../../../domain/errors.js';

const api = 'https://generativelanguage.googleapis.com/v1beta';
type Part = { text?: string; thought?: boolean };
type GenerateResponse = {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  error?: { code?: number; status?: string; message?: string };
};

export async function verifyGoogleCredentials(apiKey: string): Promise<boolean> {
  try {
    const response = await fetch(api + '/models?pageSize=1', {
      headers: { 'x-goog-api-key': apiKey },
      redirect: 'error',
      signal: AbortSignal.timeout(3500),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

function count(n: number | undefined): number | undefined {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function normalizeUsage(raw?: GenerateResponse['usageMetadata']): TokenUsage {
  const prompt = count(raw?.promptTokenCount);
  const candidates = count(raw?.candidatesTokenCount);
  const thoughts = count(raw?.thoughtsTokenCount);
  const total = count(raw?.totalTokenCount);
  const output = (candidates ?? 0) + (thoughts ?? 0);
  return {
    promptTokens: prompt ?? 0,
    completionTokens:
      candidates !== undefined
        ? output
        : total !== undefined && prompt !== undefined
          ? Math.max(0, total - prompt)
          : output,
    totalTokens: total ?? (prompt ?? 0) + output,
    reasoningTokens: thoughts,
    cachedTokens: count(raw?.cachedContentTokenCount),
    usageSource:
      prompt !== undefined &&
      candidates !== undefined &&
      total !== undefined &&
      Number.isSafeInteger(output)
        ? 'provider'
        : 'unknown',
  };
}

function finish(reason: string): FinishReason {
  if (reason === 'STOP') return 'stop';
  if (reason === 'MAX_TOKENS') return 'length';
  if (
    [
      'SAFETY',
      'RECITATION',
      'BLOCKLIST',
      'PROHIBITED_CONTENT',
      'SPII',
      'LANGUAGE',
      'MODEL_ARMOR',
      'IMAGE_SAFETY',
    ].includes(reason)
  )
    return 'content_filter';
  return 'error';
}

function mapError(
  status: number,
  response: GenerateResponse | undefined,
  request: ProviderExecutionRequest,
): GatewayError {
  const { canonicalModelId: model } = request.payload;
  const {
    correlationId,
    target: { targetId },
  } = request;
  const providerError = response?.error;
  if (status === 429 || providerError?.status === 'RESOURCE_EXHAUSTED') {
    // A 429 can mean the daily project quota. Do not automatically retry.
    return new GatewayError({
      code: 'RATE_LIMIT_EXCEEDED',
      statusCode: 429,
      retryable: false,
      message: 'Google model quota or rate limit reached. Try again after the quota resets.',
      canonicalModelId: model,
      correlationId,
      targetId,
    });
  }
  if (status === 401 || status === 403 || /api key/i.test(providerError?.message ?? '')) {
    return new ProviderAuthenticationError(model, correlationId, targetId);
  }
  if (status === 404)
    return new GatewayError({
      code: 'MODEL_UNAVAILABLE',
      statusCode: 503,
      retryable: false,
      canonicalModelId: model,
      correlationId,
      targetId,
      message: 'Google model is unavailable to this project.',
    });
  if (status === 400) {
    if (
      /input token count|context (?:length|window)|too many input tokens/i.test(
        providerError?.message ?? '',
      )
    ) {
      return new ContextWindowExceededError(model, correlationId);
    }
    return new InvalidRequestError(
      model,
      'Google rejected the model request parameters.',
      correlationId,
    );
  }
  return new ModelUnavailableError(model, correlationId, targetId);
}

export class GoogleProviderAdapter implements IProviderAdapter {
  public readonly provider = 'google';

  constructor(private readonly apiKey: string) {}

  public async healthCheck(): Promise<boolean> {
    return !!this.apiKey.trim();
  }

  public async executeUnary(request: ProviderExecutionRequest): Promise<NormalizedCompletionData> {
    const start = Date.now();
    let output = '';
    let reasoning = '';
    let terminal: Extract<StreamEvent, { event: 'finish' }>['data'] | undefined;
    for await (const event of this.generate(request, false)) {
      if (event.event === 'token') output += event.data.delta;
      if (event.event === 'thinking') reasoning += event.data.delta;
      if (event.event === 'finish') terminal = event.data;
    }
    if (!terminal)
      throw new StreamInterruptedError(request.payload.canonicalModelId, request.correlationId);
    return {
      completionId: request.completionId,
      model: request.payload.canonicalModelId,
      latencyMs: Date.now() - start,
      message: {
        role: 'assistant',
        content: reasoning
          ? [
              { type: 'thinking', thinking: reasoning },
              { type: 'text', text: output },
            ]
          : output,
      },
      ...terminal,
    };
  }

  public executeStream(request: ProviderExecutionRequest): AsyncIterable<StreamEvent> {
    return this.generate(request, true);
  }

  private buildBody(request: ProviderExecutionRequest) {
    const {
      canonicalModelId: model,
      messages,
      parameters,
      exposeReasoning,
      tools,
    } = request.payload;
    const { correlationId } = request;
    const isGemma = request.target.upstreamModelId.startsWith('gemma-4-');
    if (tools?.length) throw new UnsupportedCapabilityError(model, 'tool calling', correlationId);
    if (
      parameters?.presencePenalty !== undefined ||
      parameters?.frequencyPenalty !== undefined ||
      parameters?.seed !== undefined ||
      parameters?.topK !== undefined
    ) {
      throw new InvalidRequestError(
        model,
        'This Google text adapter does not support the requested sampling parameters.',
        correlationId,
      );
    }
    const effort = request.payload.effort ?? parameters?.effort ?? (isGemma ? 'minimal' : 'low');
    const levels = isGemma ? ['minimal', 'high'] : ['low', 'medium', 'high'];
    if (!levels.includes(effort))
      throw new UnsupportedEffortLevelError(model, effort, correlationId);
    const system: Part[] = [];
    const contents: { role: 'user' | 'model'; parts: Part[] }[] = [];
    for (const message of messages) {
      const parts: Part[] = [];
      if (typeof message.content === 'string') parts.push({ text: message.content });
      else
        for (const part of message.content) {
          if (part.type === 'text') parts.push({ text: part.text });
          else if (part.type !== 'thinking')
            throw new UnsupportedCapabilityError(
              model,
              'non-text conversation content',
              correlationId,
            );
        }
      if (message.role === 'system') system.push(...parts);
      else if (message.role === 'assistant' || message.role === 'user') {
        if (parts.length)
          contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
      } else throw new UnsupportedCapabilityError(model, 'tool messages', correlationId);
    }
    return {
      contents,
      ...(system.length ? { systemInstruction: { parts: system } } : {}),
      generationConfig: {
        maxOutputTokens: parameters?.maxTokens ?? request.payload.limits.maxOutputTokens,
        temperature: parameters?.temperature,
        topP: parameters?.topP,
        stopSequences: parameters?.stopSequences,
        thinkingConfig: {
          thinkingLevel: effort.toUpperCase(),
          includeThoughts: exposeReasoning === true,
        },
      },
    };
  }

  private async *generate(
    request: ProviderExecutionRequest,
    stream: boolean,
  ): AsyncGenerator<StreamEvent> {
    const { correlationId, cancellationSignal, target } = request;
    const model = request.payload.canonicalModelId;
    if (!this.apiKey.trim())
      throw new ProviderAuthenticationError(model, correlationId, target.targetId);
    const body = this.buildBody(request);
    const timeout = AbortSignal.timeout(request.attemptTimeoutMs);
    const signal = AbortSignal.any([cancellationSignal, timeout]);
    try {
      signal.throwIfAborted();
      const endpoint =
        api +
        '/models/' +
        encodeURIComponent(target.upstreamModelId) +
        (stream ? ':streamGenerateContent?alt=sse' : ':generateContent');
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      });
      if (!response.ok)
        throw mapError(
          response.status,
          (await response.json().catch(() => undefined)) as GenerateResponse | undefined,
          request,
        );
      if (!response.body) throw new StreamInterruptedError(model, correlationId, target.targetId);
      const events = stream
        ? readSseJson<GenerateResponse>(response.body)
        : [(await response.json()) as GenerateResponse];
      const text = new VisibleText();
      let reason: string | undefined;
      let usage: GenerateResponse['usageMetadata'];
      for await (const event of events) {
        signal.throwIfAborted();
        if (event.error) throw mapError(event.error.code ?? 500, event, request);
        if (event.promptFeedback?.blockReason)
          throw new ContentPolicyViolationError(model, correlationId, target.targetId);
        const candidate = event.candidates?.[0];
        reason = candidate?.finishReason ?? reason;
        if (event.usageMetadata) usage = { ...usage, ...event.usageMetadata };
        for (const part of candidate?.content?.parts ?? []) {
          if (typeof part.text !== 'string') continue;
          if (part.thought) {
            if (request.payload.exposeReasoning === true)
              yield { event: 'thinking', data: { delta: part.text } };
          } else {
            const delta = text.push(part.text);
            if (delta) yield { event: 'token', data: { delta } };
          }
        }
      }
      signal.throwIfAborted();
      if (!reason) throw new StreamInterruptedError(model, correlationId, target.targetId);
      const tail = text.push('', true);
      if (tail) yield { event: 'token', data: { delta: tail } };
      yield {
        event: 'finish',
        data: { finishReason: finish(reason), usage: normalizeUsage(usage) },
      };
    } catch (error) {
      if (cancellationSignal.aborted) throw new RequestCancelledError(model, correlationId);
      if (timeout.aborted) throw new InferenceTimeoutError(model, correlationId, target.targetId);
      if (error instanceof GatewayError) throw error;
      if (error instanceof SyntaxError)
        throw new StreamInterruptedError(model, correlationId, target.targetId);
      throw new ModelUnavailableError(model, correlationId, target.targetId);
    }
  }
}
