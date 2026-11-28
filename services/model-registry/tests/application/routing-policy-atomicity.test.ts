/**
 * Focused regression tests for the routing-policy audit defect.
 *
 * Before the fix the aggregate save committed on its own and the audit append
 * ran afterwards, so an audit insert failure left the policy updated without
 * an audit record. These tests prove that both writes now share one unit of
 * work, that the composite audit entity id is no longer constrained to 64
 * characters, and that an audit failure rolls the policy update back.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditRepositoryPort } from '../../src/application/ports/audit-repository.port.js';
import type { UnitOfWorkPort } from '../../src/application/ports/unit-of-work.port.js';
import type { AuditEntityType, AuditEvent } from '../../src/domain/index.js';
import {
  CreateCanonicalModelUseCase,
  UpdateRoutingPolicyUseCase,
} from '../../src/application/use-cases/index.js';
import { InMemoryModelCache } from '../../src/infrastructure/cache/in-memory-model-cache.js';
import { InMemoryAuditRepository } from '../../src/infrastructure/repositories/in-memory-audit.repository.js';
import { InMemoryModelRepository } from '../../src/infrastructure/repositories/in-memory-model.repository.js';

const MODEL_ID = 'oicunt.model.groq-gpt-oss-20b';

/**
 * Snapshot-and-restore unit of work: mirrors the production rollback contract
 * for storage that has no real transaction.
 */
class SnapshottingUnitOfWork implements UnitOfWorkPort {
  constructor(
    private readonly models: InMemoryModelRepository,
    private readonly audits: InMemoryAuditRepository,
  ) {}

  public async run<T>(work: () => Promise<T>): Promise<T> {
    const modelSnapshot = await this.models.listAll();
    const auditSnapshot = await this.audits.listRecent(Number.MAX_SAFE_INTEGER);
    try {
      return await work();
    } catch (error) {
      this.models.clear();
      for (const model of modelSnapshot) {
        await this.models.save(model);
      }
      this.audits.clear();
      for (const event of [...auditSnapshot].reverse()) {
        await this.audits.append(event);
      }
      throw error;
    }
  }
}

/** Audit repository whose next append can be forced to fail. */
class ToggleAuditRepository implements AuditRepositoryPort {
  public failNextAppend = false;

  constructor(private readonly inner: InMemoryAuditRepository) {}

  public async append(event: AuditEvent): Promise<void> {
    if (this.failNextAppend) {
      throw new Error('audit insert failed');
    }
    return this.inner.append(event);
  }

  public async listByEntity(
    entityType: AuditEntityType,
    entityId: string,
  ): Promise<readonly AuditEvent[]> {
    return this.inner.listByEntity(entityType, entityId);
  }

  public async listRecent(limit?: number): Promise<readonly AuditEvent[]> {
    return this.inner.listRecent(limit);
  }
}

describe('UpdateRoutingPolicyUseCase audit atomicity', () => {
  let modelRepo: InMemoryModelRepository;
  let auditRepo: InMemoryAuditRepository;
  let auditGate: ToggleAuditRepository;
  let cache: InMemoryModelCache;
  let unitOfWork: SnapshottingUnitOfWork;

  beforeEach(async () => {
    modelRepo = new InMemoryModelRepository();
    auditRepo = new InMemoryAuditRepository();
    auditGate = new ToggleAuditRepository(auditRepo);
    cache = new InMemoryModelCache();
    unitOfWork = new SnapshottingUnitOfWork(modelRepo, auditRepo);

    const createModel = new CreateCanonicalModelUseCase(modelRepo, auditGate, cache);
    await createModel.execute({
      id: MODEL_ID,
      displayName: 'Groq GPT-OSS 20B',
      description: 'Fast general-purpose chat model',
      activeVersion: 'v1.0.0',
      actorId: 'admin-1',
      correlationId: 'trace-create',
    });
  });

  it('records an UPDATE audit event whose composite entity id exceeds 64 characters', async () => {
    const useCase = new UpdateRoutingPolicyUseCase(modelRepo, auditGate, cache, unitOfWork);
    const runSpy = vi.spyOn(unitOfWork, 'run');

    await useCase.execute({
      canonicalModelId: MODEL_ID,
      strategy: 'weighted-round-robin',
      maxFallbackAttempts: 5,
      actorId: 'ops-bot',
      correlationId: 'trace-update',
    });

    expect(runSpy).toHaveBeenCalledTimes(1);

    const events = await auditRepo.listRecent(10);
    const policyEvent = events.find((event) => event.entityType === 'routing_policy');
    expect(policyEvent).toBeDefined();
    expect(policyEvent?.action).toBe('UPDATE');
    expect(policyEvent?.entityId.startsWith(`${MODEL_ID}:`)).toBe(true);
    // 30-char canonical id + ':' + 36-char UUID = 67 characters.
    expect(policyEvent?.entityId.length).toBeGreaterThan(64);
    expect(policyEvent?.afterState['strategy']).toBe('weighted-round-robin');

    const model = await modelRepo.findById(MODEL_ID);
    expect(model?.routingPolicy.strategy).toBe('weighted-round-robin');
    expect(model?.routingPolicy.maxFallbackAttempts).toBe(5);
  });

  it('rolls the routing-policy update back when the audit append fails', async () => {
    const useCase = new UpdateRoutingPolicyUseCase(modelRepo, auditGate, cache, unitOfWork);
    const invalidateSpy = vi.spyOn(cache, 'invalidateModel');
    const before = await modelRepo.findById(MODEL_ID);
    expect(before).not.toBeNull();

    auditGate.failNextAppend = true;

    await expect(
      useCase.execute({
        canonicalModelId: MODEL_ID,
        strategy: 'lowest-latency',
        maxFallbackAttempts: 9,
        actorId: 'ops-bot',
        correlationId: 'trace-failure',
      }),
    ).rejects.toThrow('audit insert failed');

    const after = await modelRepo.findById(MODEL_ID);
    expect(after?.routingPolicy.strategy).toBe(before?.routingPolicy.strategy);
    expect(after?.routingPolicy.maxFallbackAttempts).toBe(
      before?.routingPolicy.maxFallbackAttempts,
    );
    expect(after?.versionLock).toBe(before?.versionLock);

    const policyEvents = (await auditRepo.listRecent(10)).filter(
      (event) => event.entityType === 'routing_policy',
    );
    expect(policyEvents).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});
