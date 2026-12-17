import type { MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Store } from './store.js';

export interface ErrorHookBody {
  message?: string;
  code?: string;
  errors?: Array<{ field: string; code: string; message?: string }>;
}

export interface ErrorHook {
  id: string;
  method: string;
  path: string;
  /** The status of the forced response. A hook with no status lets the request continue. */
  status?: number;
  body?: ErrorHookBody;
  count?: number;
  /** The time in milliseconds that the emulator waits before the hook answers the request. */
  delayMs?: number;
  rateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
}

export type ErrorHookInput = Omit<ErrorHook, 'id'>;

const STORE_KEY = 'errorHooks';
const RATE_LIMIT_STORE_KEY = 'errorHookRateLimits';

/** `setTimeout` fires immediately for a delay above this value. */
const MAX_DELAY_MS = 2_147_483_647;

/** The answer for a delayed request that the emulator does not run. */
const ABANDONED_REQUEST_BODY = {
  message: 'The delayed request did not run. The client disconnected, or the emulator reset or closed.',
  code: 'service_unavailable',
};

/** The delays in flight for each store. Each entry ends one delay. */
const pendingDelays = new WeakMap<Store, Set<() => void>>();

/**
 * Ends each delay in flight for the store. The requests behind these delays do not run.
 * `reset()` and `close()` call this function. Thus a delayed request cannot change the state
 * after a reset, and cannot hold the server open.
 */
export function cancelPendingDelays(store: Store): void {
  for (const cancel of pendingDelays.get(store) ?? []) cancel();
}

/**
 * Waits for the delay of a hook. The result is `true` when the full delay elapses. The result is
 * `false` when the client disconnects first, or when `cancelPendingDelays` runs first.
 */
function waitForDelay(store: Store, delayMs: number, client: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const pending = pendingDelays.get(store) ?? new Set<() => void>();
    pendingDelays.set(store, pending);
    const finish = (elapsed: boolean) => {
      clearTimeout(timer);
      client.removeEventListener('abort', cancel);
      pending.delete(cancel);
      resolve(elapsed);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(() => finish(true), delayMs);
    client.addEventListener('abort', cancel, { once: true });
    pending.add(cancel);
    if (client.aborted) cancel();
  });
}

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

export function getErrorHooks(store: Store): ErrorHook[] {
  return store.getData<ErrorHook[]>(STORE_KEY) ?? [];
}

function getRateLimitStore(store: Store): Map<string, RateLimitEntry> {
  return store.getData<Map<string, RateLimitEntry>>(RATE_LIMIT_STORE_KEY) ?? new Map();
}

function setRateLimitStore(store: Store, rateLimits: Map<string, RateLimitEntry>): void {
  store.setData(RATE_LIMIT_STORE_KEY, rateLimits);
}

export function setErrorHooks(store: Store, hooks: ErrorHook[]): void {
  store.setData(STORE_KEY, hooks);
}

export function addErrorHook(store: Store, input: ErrorHookInput): ErrorHook {
  // Validate error hook input
  if (!input.method || typeof input.method !== 'string') {
    throw new Error('Error hook validation failed: method is required and must be a string');
  }
  if (!input.path || typeof input.path !== 'string') {
    throw new Error('Error hook validation failed: path is required and must be a string');
  }
  if (input.status === undefined && input.delayMs === undefined) {
    throw new Error('Error hook validation failed: status or delayMs is required');
  }
  if (
    input.status !== undefined &&
    (typeof input.status !== 'number' || !(input.status >= 100 && input.status <= 599))
  ) {
    throw new Error('Error hook validation failed: status must be a valid HTTP status code (100-599) if provided');
  }
  if (
    input.delayMs !== undefined &&
    (typeof input.delayMs !== 'number' || !(input.delayMs >= 0 && input.delayMs <= MAX_DELAY_MS))
  ) {
    throw new Error(`Error hook validation failed: delayMs must be a number from 0 to ${MAX_DELAY_MS} if provided`);
  }
  if (input.body && typeof input.body !== 'object') {
    throw new Error('Error hook validation failed: body must be an object if provided');
  }
  if (input.count !== undefined && (typeof input.count !== 'number' || input.count < 0)) {
    throw new Error('Error hook validation failed: count must be a non-negative number if provided');
  }
  if (input.rateLimit) {
    if (typeof input.rateLimit !== 'object') {
      throw new Error('Error hook validation failed: rateLimit must be an object if provided');
    }
    if (typeof input.rateLimit.maxRequests !== 'number' || input.rateLimit.maxRequests <= 0) {
      throw new Error('Error hook validation failed: rateLimit.maxRequests must be a positive number');
    }
    if (typeof input.rateLimit.windowMs !== 'number' || input.rateLimit.windowMs <= 0) {
      throw new Error('Error hook validation failed: rateLimit.windowMs must be a positive number');
    }
  }

  const hooks = getErrorHooks(store);
  const hook: ErrorHook = {
    id: `hook_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
    ...input,
  };
  hooks.push(hook);
  setErrorHooks(store, hooks);
  return hook;
}

export function removeErrorHook(store: Store, id: string): boolean {
  const hooks = getErrorHooks(store);
  const idx = hooks.findIndex((h) => h.id === id);
  if (idx === -1) return false;
  hooks.splice(idx, 1);
  setErrorHooks(store, hooks);
  return true;
}

function matchPath(pattern: string, requestPath: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2);
    return requestPath === prefix || requestPath.startsWith(prefix + '/');
  }
  return pattern === requestPath;
}

function matchMethod(pattern: string, method: string): boolean {
  return pattern === '*' || pattern.toUpperCase() === method.toUpperCase();
}

function defaultBody(status: number): Record<string, unknown> {
  const bodies: Record<number, { message: string; code: string }> = {
    400: { message: 'Bad Request', code: 'bad_request' },
    401: { message: 'Unauthorized', code: 'unauthorized' },
    403: { message: 'Forbidden', code: 'forbidden' },
    404: { message: 'Not Found', code: 'not_found' },
    409: { message: 'Conflict', code: 'conflict' },
    422: { message: 'Unprocessable Entity', code: 'unprocessable_entity' },
    429: { message: 'Too Many Requests', code: 'rate_limit_exceeded' },
    500: { message: 'Internal Server Error', code: 'server_error' },
    503: { message: 'Service Unavailable', code: 'service_unavailable' },
  };
  return bodies[status] ?? { message: `Error ${status}`, code: 'error' };
}

export function errorHooksMiddleware(store: Store): MiddlewareHandler {
  return async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/_emulate/')) return next();

    const hooks = getErrorHooks(store);
    const rateLimits = getRateLimitStore(store);
    const now = Date.now();

    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i];
      if (matchMethod(hook.method, c.req.method) && matchPath(hook.path, path)) {
        // The hook selects its answer before the delay. Thus requests in flight together use
        // `count` and `rateLimit` in the order of their arrival.
        let forced: { body: ErrorHookBody | Record<string, unknown>; status: number } | undefined;

        // Check rate limiting if configured
        if (hook.rateLimit) {
          const key = `${hook.id}:${path}`;
          const entry = rateLimits.get(key);

          if (entry && now < entry.resetTime) {
            entry.count++;
            if (entry.count > hook.rateLimit.maxRequests) {
              // Rate limit exceeded, return 429
              forced = {
                body: {
                  message: 'Rate limit exceeded',
                  code: 'rate_limit_exceeded',
                  retry_after: Math.ceil((entry.resetTime - now) / 1000),
                },
                status: 429,
              };
            }
          } else {
            // Reset or create new entry
            rateLimits.set(key, {
              count: 1,
              resetTime: now + hook.rateLimit.windowMs,
            });
          }
          setRateLimitStore(store, rateLimits);
        }

        if (!forced) {
          if (hook.count !== undefined) {
            hook.count--;
            if (hook.count <= 0) {
              hooks.splice(i, 1);
            }
            setErrorHooks(store, hooks);
          }
          if (hook.status !== undefined) {
            forced = { body: hook.body ?? defaultBody(hook.status), status: hook.status };
          }
        }

        if (hook.delayMs && !(await waitForDelay(store, hook.delayMs, c.req.raw.signal))) {
          // `Connection: close` releases the socket with this answer. An idle keep-alive socket
          // holds `close()` open until its timeout.
          return c.json(ABANDONED_REQUEST_BODY, 503, { Connection: 'close' });
        }

        // A hook with no status only delays the request. The route answers it.
        if (!forced) return next();
        return c.json(forced.body, forced.status as ContentfulStatusCode);
      }
    }

    await next();
  };
}
