# Memory history pagination integration

The public contract and compatibility guarantees are defined by the Platform Gateway in [`history-pagination.md`](../../../platform/docs/contracts/history-pagination.md). This note records the AI Platform service-boundary mapping used by Phase 05B.1.

## Internal path

The Orchestrator accepts only normalized history parameters on its signed resource routes and forwards them through `HttpMemoryClient` without changing authenticated tenant/user headers or the internal service token:

- `GET /internal/v1/orchestrator/conversations?limit=20&cursor=...`
- `GET /internal/v1/orchestrator/conversations/{conversationId}/messages?latest=true&limit=50&beforeSequence=...`

Memory validates pagination again at its HTTP boundary. The conversation cursor is a bounded base64url JSON keyset cursor (`v=1`, `kind=conversations`, exact UTC timestamp to microseconds, unique conversation ID). Message continuation is an exclusive positive sequence number and is meaningful only for the route's conversation. These cursors are not credentials; Memory repeats tenant scoping and conversation ownership validation on every request.

Memory's legacy calls with no new page options retain the existing list window, ascending message order, and response fields. Latest-page mode queries descending sequence order with `limit + 1` rows, then returns the selected page in chronological order. `nextBeforeSequence` comes from the actual first returned row, so sequence gaps do not cause arithmetic assumptions.

## Persistence

The messages query uses the existing `(conversation_id, sequence_number DESC)` index and SQL predicates for conversation, tenant and exclusive sequence. The existing unique conversation ID key and `(tenant_id, updated_at DESC)` index cover the conversation keyset's tenant/time prefix; the query adds ID as the timestamp tie-break. No migration is currently required. Validate the query plan against production-like cardinality before rollout; add a composite index only if measured plans justify it.

`tests/integration/postgres-history-pagination.test.ts` runs the same repository/use-case queries through the installed `pg` driver when `MEMORY_TEST_DATABASE_URL` explicitly points to a loopback database whose name contains `test`. It creates a previously absent `oicunt_memory` schema and synthetic rows inside one transaction and always rolls back. The suite fails closed if the schema already exists. Without that explicit isolated database, this integration test is skipped; recording-pool SQL tests and in-memory service tests remain active.

Conversation pagination is live keyset pagination, not a cross-request snapshot. Updates can move a row across a cursor. Consumers should deduplicate by ID and refresh the first page after updates. Message sequence boundaries remain stable under newer appends, although deletion can shorten earlier pages.

## Correlation limits

Persisted message `id`, `turnId`, `sequenceNumber`, and existing `metadata` are preserved. Completion persistence currently stores request/turn/completion metadata, but the existing BILLY reconciliation contract does not supply a guaranteed completion correlation identifier for every interrupted outcome. A missing row from a page marked incomplete is not evidence that a message was not persisted. This pagination change does not change SSE, commit timing, cancellation guarantees, or usage accounting.
