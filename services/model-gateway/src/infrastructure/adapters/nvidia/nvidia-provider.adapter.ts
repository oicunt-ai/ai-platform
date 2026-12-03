import type {
  ChatMessage,
  FinishReason,
  NormalizedCompletionData,
  StreamEvent,
} from '@oicunt-ai/ai-types';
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
import { VisibleText, readSseJson } from '../provider-stream.js';

const endpoint = 'https://integrate.api.nvidia.com/v1';
type Delta = {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
};
type NvidiaUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
};
type Envelope = {
  model?: string;
  choices?: { index?: number; delta?: Delta; message?: Delta; finish_reason?: string | null }[];
  usage?: NvidiaUsage | null;
  error?: { code?: string | number; message?: string };
};

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeUsage(raw: NvidiaUsage | undefined): TokenUsage {
  const prompt = count(raw?.prompt_tokens);
  const completion = count(raw?.completion_tokens);
  const total = count(raw?.total_tokens);
  // Only complete, provider-reported counts are eligible for token metering.
  return {
    promptTokens: prompt ?? 0,
    completionTokens: completion ?? 0,
    totalTokens: total ?? 0,
    reasoningTokens: count(raw?.completion_tokens_details?.reasoning_tokens),
    cachedTokens: count(raw?.prompt_tokens_details?.cached_tokens),
    usageSource:
      prompt !== undefined && completion !== undefined && total !== undefined
        ? 'provider'
        : 'unknown',
  };
}

function finish(reason: string): FinishReason {
  if (
    reason === 'stop' ||
    reason === 'length' ||
    reason === 'content_filter' ||
    reason === 'cancelled'
  )
    return reason;
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_calls';
  return 'error';
}

function mapError(
  status: number,
  response: Envelope | undefined,
  req: ProviderExecutionRequest,
): GatewayError {
  const {
    correlationId,
    target: { targetId },
    payload: { canonicalModelId },
  } = req;
  const code = String(response?.error?.code ?? '');
  if (status === 429 || status === 402 || /rate.limit|quota|insufficient.credits/i.test(code)) {
    return new GatewayError({
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'NVIDIA prototype request limit or quota reached.',
      statusCode: 429,
      retryable: false,
      canonicalModelId,
      correlationId,
      targetId,
    });
  }
  if (status === 401 || status === 403)
    return new ProviderAuthenticationError(canonicalModelId, correlationId, targetId);
  if (status === 404)
    return new GatewayError({
      code: 'MODEL_UNAVAILABLE',
      message: 'NVIDIA prototype model is unavailable.',
      statusCode: 503,
      retryable: false,
      canonicalModelId,
      correlationId,
      targetId,
    });
  if (status === 400 || status === 422) {
    const marker = code + ' ' + (response?.error?.message ?? '');
    if (/context.length|context.window|maximum context/i.test(marker))
      return new ContextWindowExceededError(canonicalModelId, correlationId);
    if (/content.policy|content.filter/i.test(marker))
      return new ContentPolicyViolationError(canonicalModelId, correlationId, targetId);
    return new InvalidRequestError(
      canonicalModelId,
      'NVIDIA rejected the chat request parameters.',
      correlationId,
    );
  }
  return new ModelUnavailableError(canonicalModelId, correlationId, targetId);
}

export class NvidiaProviderAdapter implements IProviderAdapter {
  public readonly provider = 'nvidia';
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
    const content: ChatMessage['content'] = reasoning
      ? [
          { type: 'thinking', thinking: reasoning },
          { type: 'text', text: output },
        ]
      : output;
    return {
      ...terminal,
      completionId: request.completionId,
      model: request.payload.canonicalModelId,
      latencyMs: Date.now() - start,
      message: { role: 'assistant', content },
    };
  }

  public executeStream(request: ProviderExecutionRequest): AsyncIterable<StreamEvent> {
    return this.generate(request, true);
  }

  private buildBody(req: ProviderExecutionRequest, stream: boolean) {
    const { canonicalModelId, messages, parameters, tools, limits } = req.payload;
    const {
      correlationId,
      target: { upstreamModelId: model },
    } = req;
    const glm = model === 'z-ai/glm-5.3-flash';
    if (tools?.length)
      throw new UnsupportedCapabilityError(canonicalModelId, 'tool calling', correlationId);
    const effort = req.payload.effort ?? parameters?.effort;
    if (effort && (!glm || !['low', 'high', 'max'].includes(effort))) {
      throw new UnsupportedEffortLevelError(canonicalModelId, effort, correlationId);
    }
    if (
      parameters?.topK !== undefined ||
      (!glm &&
        (parameters?.seed !== undefined ||
          parameters?.frequencyPenalty !== undefined ||
          parameters?.presencePenalty !== undefined))
    ) {
      throw new InvalidRequestError(
        canonicalModelId,
        'The NVIDIA model does not support the requested sampling parameters.',
        correlationId,
      );
    }
    const wireMessages = messages.map((message) => {
      if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'system') {
        throw new UnsupportedCapabilityError(canonicalModelId, 'tool messages', correlationId);
      }
      const content =
        typeof message.content === 'string'
          ? message.content
          : message.content
              .map((part) => {
                if (part.type === 'text') return part.text;
                if (part.type === 'thinking') return '';
                throw new UnsupportedCapabilityError(
                  canonicalModelId,
                  'non-text conversation content',
                  correlationId,
                );
              })
              .join('');
      return { role: message.role, content };
    });
    return {
      model,
      messages: wireMessages,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      max_tokens: parameters?.maxTokens ?? limits.maxOutputTokens,
      temperature: parameters?.temperature,
      top_p: parameters?.topP,
      stop: parameters?.stopSequences,
      seed: parameters?.seed,
      frequency_penalty: parameters?.frequencyPenalty,
      presence_penalty: parameters?.presencePenalty,
      ...(glm
        ? { reasoning_effort: effort ?? 'low', chat_template_kwargs: { clear_thinking: true } }
        : {}),
    };
  }

  private async *generate(
    req: ProviderExecutionRequest,
    stream: boolean,
  ): AsyncGenerator<StreamEvent> {
    const { correlationId, cancellationSignal, target } = req;
    const model = req.payload.canonicalModelId;
    if (!this.apiKey.trim())
      throw new ProviderAuthenticationError(model, correlationId, target.targetId);
    const body = this.buildBody(req, stream);
    const timeout = AbortSignal.timeout(req.attemptTimeoutMs);
    const signal = AbortSignal.any([cancellationSignal, timeout]);
    try {
      signal.throwIfAborted();
      const response = await fetch(endpoint + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        signal,
        body: JSON.stringify(body),
        headers: {
          authorization: 'Bearer ' + this.apiKey,
          'Content-Type': 'application/json',
          accept: stream ? 'text/event-stream' : 'application/json',
        },
      });
      if (!response.ok) {
        throw mapError(
          response.status,
          (await response.json().catch(() => undefined)) as Envelope | undefined,
          req,
        );
      }
      if (
        !response.body ||
        (stream && !response.headers.get('content-type')?.includes('text/event-stream'))
      ) {
        throw new StreamInterruptedError(model, correlationId, target.targetId);
      }
      const events = stream
        ? readSseJson<Envelope>(response.body)
        : [(await response.json()) as Envelope];
      let reason: string | undefined;
      let usage: NvidiaUsage | undefined;
      const text = new VisibleText();
      for await (const event of events) {
        signal.throwIfAborted();
        if (
          !event ||
          typeof event !== 'object' ||
          (event.model && event.model !== target.upstreamModelId) ||
          (!Array.isArray(event.choices) && !event.usage && !event.error)
        ) {
          throw new StreamInterruptedError(model, correlationId, target.targetId);
        }
        if (event.error) throw mapError(Number(event.error.code) || 500, event, req);
        if (event.usage) usage = { ...usage, ...event.usage };
        const choice = event.choices?.[0];
        if (choice?.finish_reason) reason = choice.finish_reason;
        const part = stream ? choice?.delta : choice?.message;
        const reasoning = part?.reasoning_content ?? part?.reasoning;
        if (req.payload.exposeReasoning === true && typeof reasoning === 'string' && reasoning) {
          yield { event: 'thinking', data: { delta: reasoning } };
        }
        if (typeof part?.content === 'string') {
          const delta = text.push(part.content);
          if (delta) yield { event: 'token', data: { delta } };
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
