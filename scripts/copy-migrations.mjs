import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Copies authoritative SQL migrations into each service's build output so
 * the standalone migrate commands work from a clean checkout after a build.
 * The per-service build scripts do the same when run directly; this keeps
 * the root `pnpm build` (the documented command) equally self-contained.
 */
const rootDir = process.cwd();
const services = ['model-registry', 'model-gateway', 'memory'];

for (const service of services) {
  const source = resolve(rootDir, 'services', service, 'src/infrastructure/database/migrations');
  if (!existsSync(source)) {
    continue;
  }
  const destination = resolve(
    rootDir,
    'services',
    service,
    'dist/infrastructure/database/migrations',
  );
  mkdirSync(destination, { recursive: true });
  cpSync(source, destination, { recursive: true });
  console.log(`Copied migration SQL for ${service}.`);
}
