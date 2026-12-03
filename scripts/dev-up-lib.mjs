/**
 * Pure, testable core of the AI Platform development launcher.
 *
 * This module performs no I/O of its own: spawning, probing, sleeping, and
 * logging are injected by the caller (`scripts/dev-up.mjs` in production,
 * fakes in tests). It never prints or returns secret values; environment
 * mappings carry values opaquely and only variable *names* appear in
 * messages.
 */
import net from 'node:net';

export const LOOPBACK_HOST = '127.0.0.1';
export const HEALTH_PATH = '/healthz';
export const READY_PATH = '/readyz';

/**
 * The five development services in dependency order. Nothing else may be
 * started by the launcher: Platform Usage (auto-migrates) and the Platform
 * Gateway (separate repository) are deliberately absent.
 */
export const DEV_SERVICES = Object.freeze([
  {
    name: 'registry',
    packageDir: 'services/model-registry',
    entry: 'dist/start.js',
    port: 3001,
    database: 'oicunt_ai',
  },
  {
    name: 'model-gateway',
    packageDir: 'services/model-gateway',
    entry: 'dist/start.js',
    port: 3002,
    providerPassthrough: true,
  },
  {
    name: 'memory',
    packageDir: 'services/memory',
    entry: 'dist/start.js',
    port: 3005,
    database: 'oicunt_memory',
  },
  {
    name: 'inference',
    packageDir: 'services/inference',
    entry: 'dist/start.js',
    port: 3004,
    gatewayUrl: true,
  },
  {
    name: 'orchestrator',
    packageDir: 'services/ai-orchestrator',
    entry: 'dist/start.js',
    port: 3003,
    registryUrls: true,
  },
]);

export function serviceBaseUrl(port) {
  return `http://${LOOPBACK_HOST}:${port}`;
}

export function healthUrl(port) {
  return `${serviceBaseUrl(port)}${HEALTH_PATH}`;
}

export function readyUrl(port) {
  return `${serviceBaseUrl(port)}${READY_PATH}`;
}

/** Minimal KEY=VALUE parsing. Process environment always wins at merge time. */
export function parseDotEnv(text) {
  const env = {};
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim().replace(/\r$/, '');
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    env[key] = line.slice(eq + 1).trim();
  }
  return env;
}

export const REQUIRED_ENV = Object.freeze([
  'INTERNAL_SERVICE_TOKEN',
  'DATABASE_HOST',
  'DATABASE_PORT',
  'DATABASE_USER',
  'DATABASE_PASSWORD',
]);

export function missingEnv(env, names = REQUIRED_ENV) {
  return names.filter((name) => env[name] === undefined || String(env[name]).trim() === '');
}

/**
 * Internal-token names read by the five services. Registry and Memory have
 * no shared-token fallback in their own configs, so the launcher maps the
 * shared development value onto their pair-specific names explicitly.
 */
export const TOKEN_NAMES = Object.freeze([
  'INTERNAL_SERVICE_TOKEN',
  'INTERNAL_SERVICE_SECRET',
  'INTERNAL_AUTH_TOKEN',
  'MODEL_REGISTRY_INTERNAL_TOKEN',
  'MODEL_GATEWAY_INTERNAL_TOKEN',
  'INFERENCE_INTERNAL_TOKEN',
  'MEMORY_INTERNAL_TOKEN',
  'AI_ORCHESTRATOR_INTERNAL_TOKEN',
]);

/**
 * Model Gateway metering settings forwarded verbatim from the merged
 * launcher environment. Presence-only forwarding: a configured value is
 * passed through untouched (including an explicit 'false'), an absent
 * value is never invented, so gateway defaults keep applying.
 */
export const MODEL_GATEWAY_METERING_KEYS = Object.freeze([
  'ENABLE_USAGE_PUBLISHING',
  'OUTBOX_DB_HOST',
  'OUTBOX_DB_PORT',
  'OUTBOX_DB_NAME',
  'OUTBOX_DB_USER',
  'OUTBOX_DB_PASSWORD',
  'METERING_CAPTURE_TIMEOUT_MS',
  'METERING_CAPTURE_CHECK_INTERVAL_MS',
  'OUTBOX_DRAIN_BATCH_SIZE',
  'OUTBOX_DRAIN_CONCURRENCY',
  'OUTBOX_DRAIN_MAX_ATTEMPTS',
  'OUTBOX_DRAIN_BASE_DELAY_MS',
  'OUTBOX_DRAIN_MAX_DELAY_MS',
  'OUTBOX_DRAIN_LEASE_MS',
  'OUTBOX_DRAIN_POLL_MS',
  'METERING_PUBLISH_CONFIRM_TIMEOUT_MS',
  'METERING_RECONNECT_INITIAL_MS',
  'METERING_RECONNECT_MAX_MS',
  'USAGE_RABBITMQ_EXCHANGE',
  'MAX_ATTEMPTS_PER_TARGET',
  'MAX_TOTAL_EXECUTION_ATTEMPTS',
  'MAX_FALLBACK_ATTEMPTS',
]);

export function resolveTokenEnv(env) {
  const shared = env['INTERNAL_SERVICE_TOKEN'];
  if (shared === undefined || String(shared).trim() === '') {
    return { ok: false, missing: ['INTERNAL_SERVICE_TOKEN'] };
  }
  const mapping = {};
  for (const name of TOKEN_NAMES) {
    mapping[name] = env[name] ?? shared;
  }
  return { ok: true, mapping };
}

/**
 * Build the exact child environment overlay for one service from the real
 * service contracts. Only contract-known variables are set; everything
 * else stays as the operator exported it.
 */
export function buildChildEnv(spec, ctx) {
  const env = ctx.env;
  const overlay = {
    PORT: String(spec.port),
    HOST: LOOPBACK_HOST,
    NODE_ENV: env['NODE_ENV'] && env['NODE_ENV'] !== '' ? env['NODE_ENV'] : 'development',
  };
  Object.assign(overlay, ctx.tokens);
  if (spec.database !== undefined) {
    overlay['DATABASE_HOST'] = env['DATABASE_HOST'];
    overlay['DATABASE_PORT'] = env['DATABASE_PORT'];
    overlay['DATABASE_USER'] = env['DATABASE_USER'];
    overlay['DATABASE_PASSWORD'] = env['DATABASE_PASSWORD'];
    overlay['DATABASE_NAME'] = spec.database;
  }
  if (spec.gatewayUrl === true) {
    overlay['MODEL_GATEWAY_BASE_URL'] = env['MODEL_GATEWAY_BASE_URL'] ?? serviceBaseUrl(3002);
  }
  if (spec.registryUrls === true) {
    overlay['MODEL_REGISTRY_BASE_URL'] = env['MODEL_REGISTRY_BASE_URL'] ?? serviceBaseUrl(3001);
    overlay['INFERENCE_BASE_URL'] = env['INFERENCE_BASE_URL'] ?? serviceBaseUrl(3004);
    overlay['MEMORY_BASE_URL'] = env['MEMORY_BASE_URL'] ?? serviceBaseUrl(3005);
  }
  if (spec.providerPassthrough === true) {
    for (const name of [
      'GROQ_API_KEY',
      'GROQ_BASE_URL',
      'GEMINI_API_KEY',
      'NVIDIA_API_KEY',
      'RABBITMQ_URL',
    ]) {
      if (env[name] !== undefined) {
        overlay[name] = env[name];
      }
    }
  }
  if (spec.name === 'model-gateway') {
    // Model Gateway metering contract: forward explicitly configured
    // metering settings so the child honors the merged launcher
    // environment (.env file with process-environment precedence). Only
    // set values are forwarded — absent settings stay absent so gateway
    // defaults (publishing disabled) keep applying.
    for (const name of MODEL_GATEWAY_METERING_KEYS) {
      if (env[name] !== undefined) {
        overlay[name] = env[name];
      }
    }
  }
  if (env['LOG_LEVEL'] !== undefined) {
    overlay['LOG_LEVEL'] = env['LOG_LEVEL'];
  }
  return overlay;
}

/** Raw TCP open check. No data is sent. */
export function checkTcpOpen(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      finish(false);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    socket.on('connect', () => {
      clearTimeout(timer);
      socket.end();
      finish(true);
    });
    socket.on('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

/** Single HTTP probe returning the status code, or null when unreachable. */
export async function probeOnce(url, options = {}) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  try {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.status;
  } catch {
    return null;
  }
}

/**
 * Poll `check` until it returns non-null, the optional `isAlive` fails, or
 * the budget expires. Time comes from the injectable `now` so tests run
 * without real waiting.
 */
export async function waitFor(options) {
  const { check, sleep, timeoutMs, intervalMs = 1000, isAlive = null, now = Date.now } = options;
  const start = now();
  for (;;) {
    if (isAlive !== null && !isAlive()) {
      return { ok: false, reason: 'exited' };
    }
    const value = await check();
    if (value !== null && value !== undefined) {
      return { ok: true, value };
    }
    if (now() - start >= timeoutMs) {
      return { ok: false, reason: 'timeout' };
    }
    await sleep(intervalMs);
  }
}

/** Split a child output chunk into prefixed complete lines, carrying partials. */
export function prefixLines(service, chunk, carry = '') {
  const text = `${carry}${String(chunk)}`;
  const parts = text.split('\n');
  const nextCarry = parts.pop() ?? '';
  return {
    lines: parts.map((line) => `[${service}] ${line.replace(/\r$/, '')}`),
    carry: nextCarry,
  };
}

export function shutdownOrder(records) {
  return [...records].reverse();
}

export function formatMissingEnv(names) {
  return (
    `dev-up: missing required environment: ${names.join(', ')}. ` +
    `Copy .env.example to .env and set each value (never commit secrets).`
  );
}

export function formatPortConflict(spec, health) {
  const detail = health === null ? 'not responding' : `healthz ${health}`;
  return (
    `dev-up: port ${spec.port} for ${spec.name} is already occupied (${detail}). ` +
    `Stop the existing process or free the port; refusing to start duplicates.`
  );
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Start every service in order with readiness gating. Throws after
 * cleaning up already-started children. Dependencies are injected so
 * tests can drive the full sequence with fakes:
 * spawn(spec, env), checkPort(port), probe(url), sleep(ms), log(line),
 * now(), timeouts {health, ready}, intervalMs.
 */
export function childHasExited(child) {
  return child.exitCode != null || child.signalCode != null;
}

export async function startAll(deps, ctx) {
  const services = deps.services ?? DEV_SERVICES;
  const started = [];
  const fail = async (message) => {
    const error = new Error(message);
    await shutdownAll(started, deps);
    throw error;
  };
  for (const spec of services) {
    let occupied;
    try {
      occupied = await deps.checkPort(spec.port);
    } catch {
      occupied = false;
    }
    if (occupied) {
      const health = await deps.probe(healthUrl(spec.port));
      await fail(formatPortConflict(spec, health));
    }
    let child;
    try {
      child = await deps.spawn(spec, buildChildEnv(spec, ctx));
    } catch (error) {
      await fail(`dev-up: failed to spawn ${spec.name}: ${describeError(error)}`);
    }
    started.push({ spec, child });
    const alive = () => !childHasExited(child);
    const healthy = await waitFor({
      check: async () => {
        const status = await deps.probe(healthUrl(spec.port));
        return status === 200 ? true : null;
      },
      sleep: deps.sleep,
      timeoutMs: deps.timeouts.health,
      intervalMs: deps.intervalMs,
      isAlive: alive,
      now: deps.now,
    });
    if (!healthy.ok) {
      await fail(
        healthy.reason === 'exited'
          ? `dev-up: ${spec.name} exited during startup`
          : `dev-up: ${spec.name} never became healthy on port ${spec.port}`,
      );
    }
    const ready = await waitFor({
      check: async () => {
        const status = await deps.probe(readyUrl(spec.port));
        return status === 200 ? true : null;
      },
      sleep: deps.sleep,
      timeoutMs: deps.timeouts.ready,
      intervalMs: deps.intervalMs,
      isAlive: alive,
      now: deps.now,
    });
    if (!ready.ok) {
      await fail(
        ready.reason === 'exited'
          ? `dev-up: ${spec.name} exited during startup`
          : `dev-up: ${spec.name} never became ready on port ${spec.port}`,
      );
    }
    deps.log(`[dev-up] ${spec.name} ready on port ${spec.port} (pid ${child.pid ?? '?'})`);
  }
  return started;
}

/**
 * Stop started services in reverse dependency order with a bounded
 * graceful wait; force-kill stragglers and report them. Never touches
 * processes it did not start.
 *
 * On Windows a console Ctrl+C/Ctrl+Break is delivered to every process
 * sharing the console, so an attached child begins its own shutdown before
 * this function runs. `waitForSelfExit` lets that shutdown finish instead of
 * replacing it with an immediate TerminateProcess; only a child that ignores
 * the console event for the whole grace period is force-killed.
 */
export async function shutdownAll(records, deps) {
  const graceMs = deps.graceMs ?? 10000;
  const waitForSelfExit = deps.waitForSelfExit === true;
  for (const { spec, child } of shutdownOrder(records)) {
    if (childHasExited(child)) {
      continue;
    }
    if (!waitForSelfExit) {
      try {
        child.kill('SIGTERM');
      } catch {
        continue;
      }
    }
    const stopped = await waitFor({
      check: async () => (childHasExited(child) ? true : null),
      sleep: deps.sleep,
      timeoutMs: graceMs,
      intervalMs: 250,
      now: deps.now,
    });
    if (!stopped.ok) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone; fall through to the report.
      }
      deps.log(`[dev-up] ${spec.name} (pid ${child.pid ?? '?'}) did not stop, sent SIGKILL`);
    } else {
      deps.log(`[dev-up] ${spec.name} stopped`);
    }
  }
}

/**
 * Attach unexpected-death supervision to running children. Returns a
 * detach function. The callback decides the response (the CLI performs
 * controlled cleanup); nothing is restarted, ever.
 */
export function watchChildren(records, onDeath) {
  const attached = [];
  for (const { spec, child } of records) {
    if (typeof child.on !== 'function') {
      continue;
    }
    const handler = (code, signal) => onDeath(spec, code, signal);
    child.on('exit', handler);
    attached.push([child, handler]);
  }
  return () => {
    for (const [child, handler] of attached) {
      if (typeof child.off === 'function') {
        child.off('exit', handler);
      }
    }
  };
}
