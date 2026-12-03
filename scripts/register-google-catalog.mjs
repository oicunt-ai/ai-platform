import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createInternalServiceToken } from '../packages/internal-contracts/dist/index.js';

const models = [
  {
    upstreamModelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    description: 'Gemini 4 Hydrogen for text chat.',
    status: 'maintenance',
  },
  {
    upstreamModelId: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    description: 'Gemini 3.8 Flash for text chat.',
    status: 'maintenance',
  },
  {
    upstreamModelId: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash Lite',
    description: 'Lightweight model for everyday tasks.',
  },
  {
    upstreamModelId: 'gemma-4-31b-it',
    displayName: 'Gemma 4 31B',
    description: 'Versatile model for text generation.',
  },
  {
    upstreamModelId: 'gemma-4-26b-a4b-it',
    displayName: 'Gemma 4 26B',
    description: 'Efficient general-purpose assistance.',
  },
];
const version = 'v1.0.0';
const actorId = process.argv[2]?.trim();
const keys = process.env;
const secret = keys.MODEL_REGISTRY_INTERNAL_TOKEN ?? keys.INTERNAL_SERVICE_TOKEN;
const base = (keys.MODEL_REGISTRY_BASE_URL ?? 'http://127.0.0.1:3001') + '/internal/v1';

async function registry(method, resource, body) {
  const correlationId = randomUUID();
  const serviceName = 'ai-platform-admin';
  const token = createInternalServiceToken({
    serviceName,
    audience: 'model-registry',
    secret,
    correlationId,
  });
  const response = await fetch(base + resource, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'x-service-name': serviceName,
      'x-correlation-id': correlationId,
      'x-actor-id': actorId,
      'x-change-reason': 'Register Phase 03 Google text chat models',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (method === 'GET' && response.status === 404) return undefined;
  if (method === 'POST' && response.status === 409) return undefined;
  if (!response.ok) throw new Error(method + ' ' + resource + ' returned HTTP ' + response.status);
  return (await response.json()).data;
}

async function authorizedLimits(upstreamModelId) {
  const response = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/' + upstreamModelId,
    {
      headers: { 'x-goog-api-key': keys.GEMINI_API_KEY.trim() },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(upstreamModelId + ' metadata returned HTTP ' + response.status);
  }
  const metadata = await response.json();
  if (
    metadata.name !== 'models/' + upstreamModelId ||
    !metadata.supportedGenerationMethods?.includes('generateContent') ||
    metadata.thinking !== true ||
    !Number.isSafeInteger(metadata.inputTokenLimit) ||
    metadata.inputTokenLimit < 1 ||
    !Number.isSafeInteger(metadata.outputTokenLimit) ||
    metadata.outputTokenLimit < 1
  ) {
    throw new Error(
      upstreamModelId + ' metadata did not confirm the requested chat model and limits',
    );
  }
  return {
    contextWindowTokens: metadata.inputTokenLimit,
    maxOutputTokens: Math.min(4096, metadata.outputTokenLimit),
  };
}

async function register({ upstreamModelId, displayName, description, status }, limits) {
  const id = 'oicunt.model.google-' + upstreamModelId;
  const resource = '/models/' + id;
  const gemma = upstreamModelId.startsWith('gemma-');
  const family = gemma ? 'google-gemma' : 'google-gemini';
  const targetId = 'target-google-' + upstreamModelId + '-primary';
  const template = {
    version,
    modalities: ['text'],
    limits,
    // New registrations start with the status supported by prior provider
    // evidence. Existing versions are reconciled below without silently
    // changing their availability.
    status: status ?? 'available',
    capabilities: {
      streaming: true,
      reasoning: true,
      systemInstructions: true,
      toolCalling: false,
      structuredOutputs: false,
      vision: false,
      audioInput: false,
      audioOutput: false,
      supportedEffortLevels: gemma ? ['minimal', 'high'] : ['low', 'medium', 'high'],
      defaultEffortLevel: gemma ? 'minimal' : 'low',
    },
    pricing: { costPerMillionInputTokens: 0, costPerMillionOutputTokens: 0 },
  };
  let current = await registry('GET', resource);
  let changed = false;
  if (!current) {
    await registry('POST', '/models', {
      id,
      displayName,
      description,
      family,
      activeVersion: version,
    });
    current = await registry('GET', resource);
    changed = true;
  }
  if (current?.activeVersion !== version || current.family !== family)
    throw new Error(id + ' has conflicting canonical configuration');
  if (current.displayName !== displayName || current.description !== description) {
    await registry('PUT', resource + '/metadata', { displayName, description });
    current = await registry('GET', resource);
    changed = true;
  }
  if (current.displayName !== displayName || current.description !== description)
    throw new Error(id + ' metadata reconciliation failed');
  let registered = current.versions.find((entry) => entry.version === version);
  if (!registered) {
    await registry('POST', resource + '/versions', template);
    current = await registry('GET', resource);
    registered = current.versions.find((entry) => entry.version === version);
    changed = true;
  }
  for (const field of ['modalities', 'limits', 'capabilities', 'pricing']) {
    if (!isDeepStrictEqual(registered?.[field], template[field]))
      throw new Error(id + ' has conflicting version ' + field);
  }
  let target = current.targets.find((entry) => entry.id === targetId);
  if (!target) {
    await registry('POST', resource + '/targets', {
      id: targetId,
      modelVersionId: registered.id,
      provider: 'google',
      upstreamModelId,
      supportsStreaming: true,
      status: 'available',
    });
    current = await registry('GET', resource);
    target = current.targets.find((entry) => entry.id === targetId);
    changed = true;
  }
  if (
    target?.provider !== 'google' ||
    target.upstreamModelId !== upstreamModelId ||
    target.modelVersionId !== registered.id ||
    target.supportsStreaming !== true ||
    target.status !== 'available'
  ) {
    throw new Error(id + ' has conflicting target configuration');
  }
  console.log(id + ' ' + (changed ? 'registered' : 'already registered'));
}

try {
  if (!actorId || !secret || !keys.GEMINI_API_KEY?.trim()) {
    throw new Error('Usage: node --env-file=.env scripts/register-google-catalog.mjs <actor-id>');
  }
  // Confirm account-visible model IDs and capabilities before mutating the Registry.
  const available = await Promise.allSettled(
    models.map(({ upstreamModelId }) => authorizedLimits(upstreamModelId)),
  );
  for (const [index, model] of models.entries()) {
    const limits = available[index];
    if (limits.status === 'fulfilled') await register(model, limits.value);
    else {
      console.error(
        model.upstreamModelId +
          ' skipped: ' +
          (limits.reason instanceof Error ? limits.reason.message : 'metadata request failed'),
      );
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(
    'Registry operation failed: ' + (error instanceof Error ? error.message : 'unknown error'),
  );
  process.exitCode = 1;
}
