import type { UnitOfWorkPort } from '../../application/ports/unit-of-work.port.js';
import type { DatabasePool } from './connection.js';

/**
 * Runs a unit of work in one PostgreSQL transaction.
 *
 * Repository writes issued inside the work share the transaction's client
 * (see `DatabasePool.withTransaction`), so any failure — including an audit
 * insert — rolls back every write made by the unit of work.
 */
export class PostgresUnitOfWork implements UnitOfWorkPort {
  constructor(private readonly db: DatabasePool) {}

  public async run<T>(work: () => Promise<T>): Promise<T> {
    return this.db.withTransaction(async () => work());
  }
}

/**
 * Unit of work for in-memory storage, which has no transaction to join.
 * Runs the work exactly once and propagates any failure.
 */
export class PassthroughUnitOfWork implements UnitOfWorkPort {
  public async run<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }
}
