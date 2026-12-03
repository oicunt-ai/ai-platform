# OICUNT AI Platform

OICUNT AI Platform is the AI execution layer behind BILLY. The current BILLY runtime uses the five services below; other agent, MCP, document and embedding components in this repository are extensions and are not part of BILLY's core chat path. The application has been verified locally, not publicly deployed.

## Core chat path

```text
BILLY BFF -> Platform Gateway -> AI Orchestrator
                                  |-> Model Registry
                                  |-> Memory
                                  |-> Inference -> Model Gateway -> provider
                                                    |
                                                    +-> durable outbox -> RabbitMQ -> Platform Usage
```

| Service         | Responsibility                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Model Registry  | Canonical model IDs, capabilities, availability and provider targets                                                                 |
| AI Orchestrator | Resolves a model, hydrates conversation context, coordinates the turn and persists checkpoints with model attribution                |
| Inference       | Executes the resolved AI request within the configured budget                                                                        |
| Model Gateway   | Dispatches to a credentialed provider adapter, normalizes responses, applies timeout/retry/circuit-breaker policy and captures usage |
| Memory          | Tenant-scoped conversation and message persistence with history pagination                                                           |

Provider keys are passed only to the Model Gateway process. The provider adapter boundary contains vendor request parameters, unary and streaming transports, usage and finish-reason normalization, and error mapping. Streaming cancellation propagates through the request chain. Reasoning is hidden unless explicitly permitted; raw thinking delimiters are filtered before visible output. The Model Gateway records provider-reported usage in a durable outbox, which can drain after RabbitMQ recovers. Missing measurements are marked unknown rather than presented as measured tokens.

## Current model catalog

The Registry dynamically exposes available models to BILLY. These seven models were live verified in earlier local integration phases. Availability remains subject to provider access and free-tier quotas.

| Provider   | Selectable model      | Upstream ID            |
| ---------- | --------------------- | ---------------------- |
| Groq       | GPT-OSS 20B           | openai/gpt-oss-20b     |
| Groq       | GPT-OSS 120B          | openai/gpt-oss-120b    |
| Groq       | Qwen 3.8 27B          | qwen/qwen3.8-27b       |
| Google     | Gemini 3.5 Flash Lite | gemini-3.5-flash-lite  |
| Google     | Gemma 4 31B           | gemma-4-31b-it         |
| Google     | Gemma 4 26B           | gemma-4-26b-a4b-it     |
| NVIDIA NIM | Laguna XS 2.1         | poolside/laguna-xs-2.1 |

Maintenance entries cannot be selected for new execution: Gemini 4 Hydrogen and Gemini 3.8 Flash returned provider HTTP 503 in the prior live checks; GLM 5.3 Flash timed out in direct prototype streaming checks; Kimi K2.6 was absent from the authenticated NVIDIA catalog. Maintenance status is preserved pending new evidence. No fallback silently substitutes a different canonical model. See [provider operations](providers/README.md) for signed, repeatable registration.

## Local development

Keep platform, ai-platform and billy as sibling directories. Use Node.js, pnpm, Docker Desktop, the existing PostgreSQL/RabbitMQ Compose configuration, and this repository's ignored .env file. The launcher source is tracked at billy/scripts/oicunt-dev.ps1 and must be copied into the parent OICUNT directory before use. It starts the existing service scripts, checks readiness and owns the process trees; startup does not run migrations, seed data or register models. Provider keys belong only in ai-platform/.env. See billy/docs/local-startup.md for prerequisites, migrations and registration commands. Do not commit credentials.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm type-check
pnpm lint
pnpm test
pnpm format:check
```

CI uses the same checks and a pinned Platform Gateway dependency for the cross-repository integration test. See [.github/workflows/ci.yml](.github/workflows/ci.yml), [architecture](docs/architecture.md) and [development](docs/development.md).
