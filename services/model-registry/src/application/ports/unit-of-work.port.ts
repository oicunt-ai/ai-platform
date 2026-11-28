/**
 * Application-level transaction boundary.
 *
 * Use cases that must commit more than one repository write atomically wrap
 * those writes in a single `run()` call. Implementations backed by a real
 * database execute the work in one transaction and roll back every write when
 * the work throws; implementations without transactional storage simply run
 * the work once.
 */
export interface UnitOfWorkPort {
  run<T>(work: () => Promise<T>): Promise<T>;
}
