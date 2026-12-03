import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createInternalServiceToken } from '../packages/internal-contracts/dist/index.js';

const version = 'v1.0.0';
const models = [
  {
    slug: 'groq-gpt-oss-120b',
    displayName: 'GPT-OSS 120B',
    description: 'Advanced reasoning and problem-solving.',
    family: 'groq-gpt-oss',
    upstreamModelId: 'openai/gpt-oss-120b',
    systemInstructions: true,
    defaultEffortLevel: 'low',
    pricing: { costPerMillionInputTokens: 0.15, costPerMillionOutputTokens: 0.6 },
  },
  {
    slug: 'groq-gpt-oss-20b',
    displayName: 'GPT-OSS 20B',
    description: 'Fast general-purpose assistance.',
    family: 'groq-gpt-oss',
    upstreamModelId: 'openai/gpt-oss-20b',
    systemInstructions: true,
    toolCalling: true,
    structuredOutputs: true,
    defaultEffortLevel: 'medium',
    maxOutputTokens: 65536,
    pricing: {
      costPerMillionInputTokens: 0.075,
      costPerMillionCachedTokens: 0.0375,
      costPerMillionOutputTokens: 0.3,
    },
  },
  {
    slug: 'groq-qwen3.8-27b',
    displayName: 'Qwen 3.8 27B',
    description: 'Reasoning, coding and general assistance.',
    family: 'groq-qwen',
    upstreamModelId: 'qwen/qwen3.8-27b',
    systemInstructions: false,
    defaultEffortLevel: 'low',
    pricing: { costPerMillionInputTokens: 0.8, costPerMillionOutputTokens: 4 },
  },
];

const actorId = process.argv[2]?.trim();
const secret = process.env.MODEL_REGISTRY_INTERNAL_TOKEN ?? process.env.INTERNAL_SERVICE_TOKEN;
const serviceName = 'ai-platform-admin';
const base = (process.env.MODEL_REGISTRY_BASE_URL ?? 'http://127.0.0.1:3001') + '/internal/v1';

async function request(method, resource, body) {
  const correlationId = randomUUID();
  const token = createInternalServiceToken({
    serviceName,
    audience: 'model-registry',
    secret,
    correlationId,
  });
  const response = await fetch(base + resource, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'x-service-name': serviceName,
      'x-correlation-id': correlationId,
      'x-actor-id': actorId,
      'x-change-reason': 'Register Phase 02 Groq text chat models',
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (
    (method === 'GET' && response.status === 404) ||
    (method === 'POST' && response.status === 409)
  )
    return undefined;
  if (!response.ok) throw new Error(method + ' ' + resource + ' returned HTTP ' + response.status);
  return (await response.json()).data;
}

async function register(model) {
  const id = 'oicunt.model.' + model.slug;
  const resource = '/models/' + id;
  let current = await request('GET', resource);
  let changed = false;
  if (!current) {
    await request('POST', '/models', {
      id,
      displayName: model.displayName,
      description: model.description,
      family: model.family,
      activeVersion: version,
    });
    current = await request('GET', resource);
    changed = true;
  }
  if (current?.activeVersion !== version || current.family !== model.family) {
    throw new Error(id + ' has conflicting canonical configuration');
  }
  if (current.displayName !== model.displayName || current.description !== model.description) {
    await request('PUT', resource + '/metadata', {
      displayName: model.displayName,
      description: model.description,
    });
    current = await request('GET', resource);
    changed = true;
  }
  if (current.displayName !== model.displayName || current.description !== model.description) {
    throw new Error(id + ' metadata reconciliation failed');
  }
  const template = {
    version,
    modalities: ['text'],
    capabilities: {
      streaming: true,
      reasoning: true,
      systemInstructions: model.systemInstructions,
      toolCalling: model.toolCalling ?? false,
      structuredOutputs: model.structuredOutputs ?? false,
      vision: false,
      audioInput: false,
      audioOutput: false,
      supportedEffortLevels: ['low', 'medium', 'high'],
      defaultEffortLevel: model.defaultEffortLevel,
    },
    // Keep the default completion budget below the provider maximum on the free tier.
    limits: { contextWindowTokens: 131072, maxOutputTokens: model.maxOutputTokens ?? 4096 },
    pricing: model.pricing,
    status: 'available',
  };
  let registered = current.versions.find((entry) => entry.version === version);
  if (!registered) {
    await request('POST', resource + '/versions', template);
    current = await request('GET', resource);
    registered = current.versions.find((entry) => entry.version === version);
    changed = true;
  }
  for (const field of ['modalities', 'capabilities', 'limits', 'pricing', 'status']) {
    if (!isDeepStrictEqual(registered?.[field], template[field])) {
      throw new Error(id + ' has conflicting version ' + field);
    }
  }
  const targetId = 'target-' + model.slug + '-primary';
  let target = current.targets.find((entry) => entry.id === targetId);
  if (!target) {
    await request('POST', resource + '/targets', {
      id: targetId,
      modelVersionId: registered.id,
      provider: 'groq',
      upstreamModelId: model.upstreamModelId,
      supportsStreaming: true,
      status: 'available',
    });
    current = await request('GET', resource);
    target = current.targets.find((entry) => entry.id === targetId);
    changed = true;
  }
  if (
    target?.provider !== 'groq' ||
    target.upstreamModelId !== model.upstreamModelId ||
    target.modelVersionId !== registered.id ||
    target.supportsStreaming !== true ||
    target.status !== 'available'
  ) {
    throw new Error(id + ' has conflicting target configuration');
  }
  console.log(id + ' ' + (changed ? 'registered' : 'already registered'));
}

try {
  if (!actorId || !secret) {
    throw new Error('Usage: node --env-file=.env scripts/register-groq-catalog.mjs <actor-id>');
  }
  for (const model of models) await register(model);
} catch (error) {
  console.error(
    'Registry operation failed: ' + (error instanceof Error ? error.message : 'unknown error'),
  );
  process.exitCode = 1;
}
