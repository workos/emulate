import { describe, it, expect, beforeEach } from 'bun:test';
import { createServer, type ApiKeyMap } from './index.js';
import { workosPlugin } from '../workos/index.js';
import { addErrorHook, cancelPendingDelays, getErrorHooks, removeErrorHook } from './error-hooks.js';
import type { Store } from './store.js';

const apiKeys: ApiKeyMap = { sk_test_hooks: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_hooks', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

describe('Error hooks middleware', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const result = createTestApp();
    app = result.app;
    store = result.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });

  it('returns configured error for matching route', async () => {
    addErrorHook(store, {
      method: 'POST',
      path: '/user_management/users',
      status: 422,
      body: { message: 'Validation failed', code: 'unprocessable_entity' },
    });

    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'test@example.com' }),
    });

    expect(res.status).toBe(422);
    const body = (await res.json()) as any;
    expect(body.message).toBe('Validation failed');
    expect(body.code).toBe('unprocessable_entity');
  });

  it('returns default body when no custom body is provided', async () => {
    addErrorHook(store, {
      method: 'GET',
      path: '/user_management/users',
      status: 500,
    });

    const res = await req('/user_management/users');
    expect(res.status).toBe(500);
    const body = (await res.json()) as any;
    expect(body.message).toBe('Internal Server Error');
    expect(body.code).toBe('server_error');
  });

  it('does not intercept non-matching routes', async () => {
    addErrorHook(store, {
      method: 'GET',
      path: '/user_management/users',
      status: 500,
    });

    const res = await req('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name: 'Acme' }),
    });
    expect(res.status).toBe(201);
  });

  it('does not intercept non-matching methods', async () => {
    addErrorHook(store, {
      method: 'DELETE',
      path: '/user_management/users',
      status: 500,
    });

    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'ok@example.com' }),
    });
    expect(res.status).toBe(201);
  });

  it('supports wildcard method matching', async () => {
    addErrorHook(store, {
      method: '*',
      path: '/user_management/users',
      status: 503,
    });

    const getRes = await req('/user_management/users');
    expect(getRes.status).toBe(503);

    const postRes = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(postRes.status).toBe(503);
  });

  it('supports wildcard path matching', async () => {
    addErrorHook(store, {
      method: 'GET',
      path: '/user_management/*',
      status: 500,
    });

    const res = await req('/user_management/users');
    expect(res.status).toBe(500);
  });

  it('supports catch-all path', async () => {
    addErrorHook(store, {
      method: '*',
      path: '*',
      status: 503,
    });

    const res = await req('/user_management/users');
    expect(res.status).toBe(503);
  });

  it('decrements count and removes hook when exhausted', async () => {
    addErrorHook(store, {
      method: 'POST',
      path: '/user_management/users',
      status: 500,
      count: 2,
    });

    const res1 = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'a@example.com' }),
    });
    expect(res1.status).toBe(500);

    const res2 = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'b@example.com' }),
    });
    expect(res2.status).toBe(500);

    // Third request should succeed — hook is exhausted
    const res3 = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'c@example.com' }),
    });
    expect(res3.status).toBe(201);
    expect(getErrorHooks(store)).toHaveLength(0);
  });

  it('count: 1 fires exactly once', async () => {
    addErrorHook(store, {
      method: 'GET',
      path: '/user_management/users',
      status: 500,
      count: 1,
    });

    const res1 = await req('/user_management/users');
    expect(res1.status).toBe(500);

    const res2 = await req('/user_management/users');
    expect(res2.status).toBe(200);
  });

  it('includes custom errors array in body', async () => {
    addErrorHook(store, {
      method: 'POST',
      path: '/user_management/users',
      status: 422,
      body: {
        message: 'Invalid input',
        code: 'unprocessable_entity',
        errors: [{ field: 'email', code: 'invalid', message: 'must be a valid email' }],
      },
    });

    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'bad' }),
    });
    const body = (await res.json()) as any;
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].field).toBe('email');
  });

  it('first matching hook wins', async () => {
    addErrorHook(store, { method: 'GET', path: '/user_management/users', status: 422 });
    addErrorHook(store, { method: 'GET', path: '/user_management/users', status: 500 });

    const res = await req('/user_management/users');
    expect(res.status).toBe(422);
  });
});

describe('Error hook delays', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const result = createTestApp();
    app = result.app;
    store = result.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const createUser = (init?: RequestInit) =>
    req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'slow@example.com' }), ...init });
  const userCount = async () => ((await (await req('/user_management/users')).json()) as any).data.length;

  /** A timer can fire a fraction of a millisecond early against `performance.now()`. */
  const TIMER_SLACK_MS = 5;
  const timed = async (request: Response | Promise<Response>) => {
    const start = performance.now();
    const res = await request;
    return { res, elapsed: performance.now() - start };
  };

  it('delays the request and lets the route answer when the hook has no status', async () => {
    addErrorHook(store, { method: 'POST', path: '/user_management/users', delayMs: 60 });

    const { res, elapsed } = await timed(createUser());

    expect(res.status).toBe(201);
    expect(elapsed).toBeGreaterThanOrEqual(60 - TIMER_SLACK_MS);
    expect(await userCount()).toBe(1);
  });

  it('delays the forced response when the hook has a status', async () => {
    addErrorHook(store, { method: 'GET', path: '/user_management/users', status: 503, delayMs: 60 });

    const { res, elapsed } = await timed(req('/user_management/users'));

    expect(res.status).toBe(503);
    expect(((await res.json()) as any).code).toBe('service_unavailable');
    expect(elapsed).toBeGreaterThanOrEqual(60 - TIMER_SLACK_MS);
  });

  it('removes a delay hook when its count is exhausted', async () => {
    addErrorHook(store, { method: 'GET', path: '/user_management/users', delayMs: 20, count: 1 });

    expect((await req('/user_management/users')).status).toBe(200);
    expect(getErrorHooks(store)).toHaveLength(0);
  });

  it('uses count in the order of arrival for requests in flight together', async () => {
    addErrorHook(store, { method: 'GET', path: '/user_management/users', status: 503, delayMs: 40, count: 1 });

    const [first, second] = await Promise.all([req('/user_management/users'), req('/user_management/users')]);

    expect(first.status).toBe(503);
    expect(second.status).toBe(200);
  });

  it('lets a delay hook win over a later error hook', async () => {
    addErrorHook(store, { method: 'GET', path: '/user_management/users', delayMs: 10 });
    addErrorHook(store, { method: 'GET', path: '/user_management/users', status: 500 });

    expect((await req('/user_management/users')).status).toBe(200);
  });

  it('does not run the request when the client disconnects during the delay', async () => {
    addErrorHook(store, { method: 'POST', path: '/user_management/users', delayMs: 10_000 });
    const client = new AbortController();

    const pending = timed(createUser({ signal: client.signal }));
    client.abort();
    const { res, elapsed } = await pending;

    expect(res.status).toBe(503);
    expect(elapsed).toBeLessThan(5_000);
    removeErrorHook(store, getErrorHooks(store)[0].id);
    expect(await userCount()).toBe(0);
  });

  it('does not run the request when the delay is canceled', async () => {
    addErrorHook(store, { method: 'POST', path: '/user_management/users', delayMs: 10_000, count: 1 });

    const pending = timed(createUser());
    // The hook removes itself when the request reaches it, immediately before the delay starts.
    while (getErrorHooks(store).length > 0) await new Promise((resolve) => setTimeout(resolve, 1));
    cancelPendingDelays(store);
    const { res, elapsed } = await pending;

    expect(res.status).toBe(503);
    expect(((await res.json()) as any).code).toBe('service_unavailable');
    expect(elapsed).toBeLessThan(5_000);
    expect(await userCount()).toBe(0);
  });

  it('requires a status or a delay', () => {
    expect(() => addErrorHook(store, { method: 'GET', path: '/test' })).toThrow(
      'Error hook validation failed: status or delayMs is required',
    );
  });

  it('refuses a delay that is not a number of milliseconds in range', () => {
    const message = 'Error hook validation failed: delayMs must be a number from 0 to 2147483647 if provided';
    for (const delayMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, '100', null]) {
      expect(() => addErrorHook(store, { method: 'GET', path: '/test', status: 500, delayMs: delayMs as any })).toThrow(
        message,
      );
    }
  });
});

describe('Error hooks CRUD helpers', () => {
  let store: Store;

  beforeEach(() => {
    const result = createTestApp();
    store = result.store;
  });

  it('adds and lists hooks', () => {
    const hook = addErrorHook(store, { method: 'GET', path: '/test', status: 500 });
    expect(hook.id).toMatch(/^hook_/);
    expect(getErrorHooks(store)).toHaveLength(1);
  });

  it('removes a hook by id', () => {
    const hook = addErrorHook(store, { method: 'GET', path: '/test', status: 500 });
    expect(removeErrorHook(store, hook.id)).toBe(true);
    expect(getErrorHooks(store)).toHaveLength(0);
  });

  it('returns false when removing non-existent hook', () => {
    expect(removeErrorHook(store, 'hook_nonexistent')).toBe(false);
  });

  it('clears hooks on store reset', () => {
    addErrorHook(store, { method: 'GET', path: '/test', status: 500 });
    store.reset();
    expect(getErrorHooks(store)).toHaveLength(0);
  });
});
