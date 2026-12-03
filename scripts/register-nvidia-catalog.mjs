import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createInternalServiceToken } from '../packages/internal-contracts/dist/index.js';

const definitions = [
  {
    model: 'z-ai/glm-5.3-flash',
    slug: 'glm-5.3-flash',
    name: 'GLM 5.3 Flash',
    description: 'GLM 5.3 Flash via the NVIDIA prototype endpoint.',
    context: 1048576,
  },
  {
    model: 'moonshotai/kimi-k2.6',
    slug: 'kimi-k2.6',
    name: 'Kimi K2.6',
    description: 'Kimi K2.6 via the NVIDIA prototype endpoint.',
    context: 262144,
  },
  {
    model: 'poolside/laguna-xs-2.1',
    slug: 'laguna-xs-2.1',
    name: 'Laguna XS 2.1',
    description: 'Software development and text assistance.',
    context: 262144,
  },
];
const [actorId, ...verified] = process.argv.slice(2);
const apiKey = process.env.NVIDIA_API_KEY?.trim();
const secret = process.env.MODEL_REGISTRY_INTERNAL_TOKEN ?? process.env.INTERNAL_SERVICE_TOKEN;
const version = 'v1.0.0';
const base = (process.env.MODEL_REGISTRY_BASE_URL ?? 'http://127.0.0.1:3001') + '/internal/v1';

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
      'x-change-reason': 'Phase 04 NVIDIA free prototype catalog reconciliation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (method === 'GET' && response.status === 404) return undefined;
  if (method === 'POST' && response.status === 409) return undefined;
  if (!response.ok) throw new Error(method + ' ' + resource + ' returned HTTP ' + response.status);
  return (await response.json()).data;
}

async function register(definition, listed) {
  const { model, slug, name, description, context } = definition;
  const id = 'oicunt.model.nvidia-' + slug;
  const resource = '/models/' + id;
  const targetId = 'target-nvidia-' + slug + '-primary';
  const caps = {
    streaming: true,
    reasoning: true,
    systemInstructions: true,
    toolCalling: false,
    structuredOutputs: false,
    vision: false,
    audioInput: false,
    audioOutput: false,
    ...(slug === 'glm-5.3-flash'
      ? { supportedEffortLevels: ['low', 'high', 'max'], defaultEffortLevel: 'low' }
      : {}),
  };
  const template = {
    version,
    status: 'maintenance',
    modalities: ['text'],
    capabilities: caps,
    limits: { contextWindowTokens: context, maxOutputTokens: 4096 },
    pricing: { costPerMillionInputTokens: 0, costPerMillionOutputTokens: 0 },
  };
  let entry = await registry('GET', resource);
  if (!entry) {
    await registry('POST', '/models', {
      id,
      displayName: name,
      description,
      family: 'nvidia-nim',
      activeVersion: version,
    });
    entry = await registry('GET', resource);
  }
  if (entry?.family !== 'nvidia-nim' || entry.activeVersion !== version)
    throw new Error(id + ' has conflicting canonical configuration');
  if (entry.displayName !== name || entry.description !== description) {
    await registry('PUT', resource + '/metadata', { displayName: name, description });
    entry = await registry('GET', resource);
  }
  if (entry.displayName !== name || entry.description !== description)
    throw new Error(id + ' metadata reconciliation failed');
  if (!entry.versions.some((v) => v.version === version)) {
    await registry('POST', resource + '/versions', template);
    entry = await registry('GET', resource);
  }
  const current = entry.versions.find((v) => v.version === version);
  for (const field of ['modalities', 'capabilities', 'limits', 'pricing']) {
    if (!isDeepStrictEqual(current?.[field], template[field]))
      throw new Error(id + ' has conflicting version ' + field);
  }
  if (!entry.targets.some((t) => t.id === targetId)) {
    await registry('POST', resource + '/targets', {
      id: targetId,
      modelVersionId: current.id,
      provider: 'nvidia',
      upstreamModelId: model,
      supportsStreaming: true,
      status: 'available',
    });
    entry = await registry('GET', resource);
  }
  const target = entry.targets.find((t) => t.id === targetId);
  if (
    target?.provider !== 'nvidia' ||
    target.upstreamModelId !== model ||
    target.modelVersionId !== current.id ||
    !target.supportsStreaming
  ) {
    throw new Error(id + ' has conflicting target configuration');
  }
  let desired = current.status;
  if (!listed && current.status !== 'deprecated') desired = 'maintenance';
  if (
    listed &&
    verified.includes(model) &&
    current.status === 'maintenance' &&
    target.status === 'available'
  )
    desired = 'available';
  if (desired !== current.status) {
    await registry('PUT', resource + '/versions/' + version + '/status', { status: desired });
  }
  console.log(id + ' ' + desired + (listed ? '' : ' (absent from authenticated catalog)'));
}

try {
  if (
    !actorId ||
    !secret ||
    !apiKey ||
    verified.some((id) => !definitions.some((d) => d.model === id))
  ) {
    throw new Error(
      'Usage: node --env-file=.env scripts/register-nvidia-catalog.mjs <actor-id> [verified-upstream-id ...]',
    );
  }
  const response = await fetch('https://integrate.api.nvidia.com/v1/models', {
    headers: { authorization: 'Bearer ' + apiKey },
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('NVIDIA model catalog returned HTTP ' + response.status);
  const catalog = await response.json();
  if (!Array.isArray(catalog.data)) throw new Error('NVIDIA model catalog was malformed');
  const listed = new Set(catalog.data.map((x) => x.id));
  for (const definition of definitions) await register(definition, listed.has(definition.model));
} catch (error) {
  console.error(
    'NVIDIA registration failed: ' + (error instanceof Error ? error.message : 'unknown error'),
  );
  process.exitCode = 1;
}
