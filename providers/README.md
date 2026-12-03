# Provider Adapter Boundary

This directory documents the provider anti-corruption boundary used by the Model Gateway.

Model Gateway includes independent Groq, Google and NVIDIA adapters. **Groq** (`services/model-gateway/src/infrastructure/adapters/groq/`) speaks Groq's OpenAI-compatible Chat Completions API. It is registered with the Model Gateway adapter registry only when `GROQ_API_KEY` is configured; without it the gateway honestly reports not-ready and dispatch returns the existing provider-unavailable error. Future providers must be implemented behind the existing `IProviderAdapter` contract and registered the same way. Adding an adapter must not add provider logic to BILLY, Platform Gateway, AI Orchestrator, Inference, or Model Registry.

Local configuration: export `GROQ_API_KEY` in the Model Gateway process environment (the repository has no `.env` loader — a root `.env` file is not read automatically). Optional `GROQ_BASE_URL` override (default `https://api.groq.com/openai/v1`).

The boundary guarantees:

- public callers select only stable IDs in the `oicunt.model.<catalog-slug>` namespace;
- Model Registry stores the private mapping from an OICUNT model ID to provider targets and upstream model IDs;
- Model Gateway selects the registered adapter named by the resolved target;
- provider credentials and endpoints belong to the adapter's Model Gateway configuration, never Registry metadata;
- raw provider requests, responses, errors, and model identifiers never cross the adapter boundary;
- normalized streaming, cancellation, timeout, retry, error, and Usage behavior remains owned by the existing Model Gateway pipeline.

Until a provider adapter is configured, Model Gateway remains live but reports not-ready and dispatch returns the existing provider-unavailable error.

## Groq initial model

Public OICUNT model ID `oicunt.model.groq-gpt-oss-20b` maps internally to provider `groq`, upstream model `openai/gpt-oss-20b`. Registration uses the existing Registry admin API (actor-gated; no code seeds, no hardcoded aliases):

1. `POST /internal/v1/models` with `{ id: "oicunt.model.groq-gpt-oss-20b", displayName, description, family: "groq-gpt-oss", activeVersion: "v1.0.0" }`.
2. `POST /internal/v1/models/oicunt.model.groq-gpt-oss-20b/versions` with `{ version: "v1.0.0", modalities: ["text"], capabilities: { streaming, toolCalling, structuredOutputs, reasoning, vision, audioInput, audioOutput, systemInstructions, supportedEffortLevels, defaultEffortLevel }, limits: { contextWindowTokens, maxOutputTokens }, pricing, status: "available" }`.
3. `POST /internal/v1/models/oicunt.model.groq-gpt-oss-20b/targets` with `{ id, modelVersionId, provider: "groq", upstreamModelId: "openai/gpt-oss-20b", supportsStreaming: true, status: "available" }`. Never put credentials in `adapterOptions` — Registry validation rejects secret-like keys.
4. Optionally `PUT .../routing-policy` for failover strategy.

The entry becomes selectable only when the version is available/degraded **and** at least one eligible target exists; execution additionally requires the Groq adapter registered (see above), otherwise dispatch honestly reports provider-unavailable. Public catalog entries never expose the upstream model ID, endpoints, or credentials.

## Groq runtime behavior

- Unary and streaming go through `IProviderAdapter`; usage maps prompt/completion/total tokens plus `reasoningTokens`/`cachedTokens` when reported (never fabricated — absent stream usage yields zeros per existing conventions).
- Provider `reasoning` content becomes internal `thinking` parts/events; the gateway strips them unless `exposeReasoning === true`, so public responses never leak reasoning by default.
- Errors map to normalized gateway codes (401/403 → configuration error, 429 → retryable rate limit, 5xx/transport → retryable unavailable, 400 → context/policy/invalid); cancellation aborts propagate as `REQUEST_CANCELLED` without retries.

## Google Gemini and Gemma (text)

Put `GEMINI_API_KEY` in the existing ignored `ai-platform/.env` and restart with
`oicunt-dev.ps1`. The development launcher forwards that key only to Model
Gateway. The gateway authenticates a bounded Google model metadata request
before enabling the adapter; Groq remains available if that check fails.

Google's OpenAI-compatible catalog lists these models. This adapter uses
native Gemini REST for unary and SSE so Gemini and Gemma thinking settings,
structured thought parts, and provider usage are handled in one place.
BILLY uses text only. The adapter exposes structured thought summaries only
under the existing reasoning policy. Gemini uses low/medium/high effort;
Gemma uses minimal/high, with minimal disabling thinking. Each catalog entry
has one exact Google target and a 4,096-token application output cap. HTTP
429 is terminal for the current request because it can represent an exhausted
daily quota. Transient provider outages use the existing bounded retry policy.

For a local free-tier Google project, with Registry online and the AI Platform
built, run this command from `ai-platform`:

```powershell
node --env-file=.env scripts/register-google-catalog.mjs <actor-id>
```

The command verifies IDs and limits against the authenticated native metadata
API before creating entries through the signed Registry API. It resumes
partial registrations and rejects conflicting versions or targets. The five
models are Gemini 4 Hydrogen, Gemini 3.8 Flash, Gemini 3.5 Flash Lite,
Gemma 4 31B and Gemma 4 26B. New entries for Gemini 4 Hydrogen and Gemini 3.8
Flash start in maintenance based on prior provider HTTP 503 responses; the
three selectable Google entries start available. Existing version status is
preserved on reruns. Registry pricing is recorded for the free tier; the
Google project controls billing and quota enforcement.

## NVIDIA NIM (free prototypes, text)

Set `NVIDIA_API_KEY` in the existing ignored `ai-platform/.env`. The local
launcher forwards it to Model Gateway only. The adapter uses NVIDIA's
OpenAI-compatible `https://integrate.api.nvidia.com/v1` endpoint. It does not
select partner or paid endpoints. It maps provider usage and finish reasons,
separates reasoning from output, and leaves missing usage unconfirmed. Quota
exhaustion stops the current request without retry or fallback.

With the Registry running and AI Platform built, register the requested
entries as maintenance first. Supply only exact upstream IDs whose free
prototype streams you have verified to make them selectable. The script
checks the authenticated catalog on each run, preserves existing configuration,
and keeps models absent from that catalog in maintenance.

```powershell
node --env-file=.env scripts/register-nvidia-catalog.mjs <actor-id> poolside/laguna-xs-2.1
```

The configured text catalog entries have a 4,096-token application output
cap. GLM supports low/high/max reasoning effort; Laguna and Kimi use provider
defaults. The adapter does not advertise tools, structured output or visual
and audio inputs. NVIDIA's [prototype model pages](https://build.nvidia.com/models)
cover endpoint eligibility and the [NIM reference](https://docs.api.nvidia.com/nim/reference/llm-apis)
covers the wire protocol.
