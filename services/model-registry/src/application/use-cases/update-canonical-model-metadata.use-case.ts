import type { UpdateCanonicalModelMetadataDto } from '../dtos/catalog.dto.js';
import type { CanonicalModelDetailDto } from '../dtos/catalog.dto.js';
import type { ModelRepositoryPort } from '../ports/model-repository.port.js';
import type { AuditRepositoryPort } from '../ports/audit-repository.port.js';
import type { ModelCachePort } from '../ports/model-cache.port.js';
import type { UnitOfWorkPort } from '../ports/unit-of-work.port.js';
import { AuditEvent, CanonicalModel, ModelNotFoundError } from '../../domain/index.js';

/**
 * Updates only the public display name and description of an existing
 * canonical model. Versions, targets, pricing, routing and availability are
 * intentionally untouched.
 */
export class UpdateCanonicalModelMetadataUseCase {
  constructor(
    private readonly modelRepository: ModelRepositoryPort,
    private readonly auditRepository: AuditRepositoryPort,
    private readonly cache: ModelCachePort,
    private readonly unitOfWork: UnitOfWorkPort,
  ) {}

  public async execute(dto: UpdateCanonicalModelMetadataDto): Promise<CanonicalModelDetailDto> {
    const model = await this.modelRepository.findById(dto.canonicalModelId);
    if (!model) {
      throw new ModelNotFoundError(dto.canonicalModelId);
    }

    const displayName = typeof dto.displayName === 'string' ? dto.displayName.trim() : '';
    const description = typeof dto.description === 'string' ? dto.description.trim() : '';

    // Validate before the no-op comparison so invalid values are rejected even
    // when they happen to match previously stored data.
    model.validateMetadata(displayName, description);

    if (model.displayName === displayName && model.description === description) {
      return this.toDetail(model);
    }

    const beforeState = model.toJSON() as unknown as Record<string, unknown>;
    const expectedVersionLock = model.versionLock;

    model.updateMetadata(displayName, description);
    model.incrementVersionLock();

    const auditEvent = new AuditEvent({
      entityType: 'canonical_model',
      entityId: model.id,
      action: 'UPDATE',
      actorId: dto.actorId,
      correlationId: dto.correlationId,
      reason: dto.reason,
      beforeState,
      afterState: model.toJSON() as unknown as Record<string, unknown>,
    });

    // The metadata row and its audit record commit together: an audit failure
    // rolls the metadata update back instead of leaving an unaudited mutation.
    await this.unitOfWork.run(async () => {
      await this.modelRepository.updateMetadata(model, expectedVersionLock);
      await this.auditRepository.append(auditEvent);
    });

    // Invalidate only after the transaction commits, so a failed write cannot
    // evict a cache entry that still matches the persisted state.
    await this.cache.invalidateModel(model.id);

    return this.toDetail(model);
  }

  private toDetail(model: CanonicalModel): CanonicalModelDetailDto {
    return {
      id: model.id,
      displayName: model.displayName,
      description: model.description,
      family: model.family,
      activeVersion: model.activeVersion,
      versionLock: model.versionLock,
      versions: model.getVersions().map((version) => version.toJSON()),
      targets: model.getTargets().map((target) => target.toJSON()),
      routingPolicy: model.routingPolicy.toJSON(),
      aliases: model.getAliases().map((alias) => alias.toJSON()),
      createdAt: model.createdAt,
      updatedAt: model.updatedAt,
    };
  }
}
