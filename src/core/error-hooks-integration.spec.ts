/**
 * Integration tests for error hooks with actual API failures
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { createEmulator, type Emulator } from '../index.js';

describe('Error Hooks Integration Tests', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({ port: 0 });
  });

  afterAll(async () => {
    await emulator.close();
  });

  it('should return 422 error when error hook is configured', async () => {
    const hook = emulator.addErrorHook({
      method: 'POST',
      path: '/user_management/users',
      status: 422,
      body: {
        message: 'Validation failed',
        code: 'unprocessable_entity',
        errors: [{ field: 'email', code: 'invalid', message: 'must be a valid email' }],
      },
    });

    const res = await fetch(`${emulator.url}/user_management/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ email: 'test@example.com' }),
    });

    expect(res.status).toBe(422);
    const data = (await res.json()) as any;
    expect(data.message).toBe('Validation failed');
    expect(data.code).toBe('unprocessable_entity');
    expect(data.errors).toHaveLength(1);
    expect(data.errors[0].field).toBe('email');

    emulator.removeErrorHook(hook.id);
  });

  it('should return 500 error for configured path', async () => {
    const hook = emulator.addErrorHook({
      method: 'GET',
      path: '/organizations',
      status: 500,
    });

    const res = await fetch(`${emulator.url}/organizations`, {
      headers: { Authorization: `Bearer ${emulator.apiKey}` },
    });

    expect(res.status).toBe(500);
    const data = (await res.json()) as any;
    expect(data.message).toBe('Internal Server Error');
    expect(data.code).toBe('server_error');

    emulator.removeErrorHook(hook.id);
  });

  it('should respect count parameter and auto-remove hook', async () => {
    emulator.addErrorHook({
      method: 'POST',
      path: '/organizations',
      status: 503,
      count: 2, // Fail first 2 requests
    });

    // First request should fail
    const res1 = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test Org' }),
    });
    expect(res1.status).toBe(503);

    // Second request should fail
    const res2 = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test Org' }),
    });
    expect(res2.status).toBe(503);

    // Third request should succeed (hook auto-removed)
    const res3 = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test Org' }),
    });
    expect(res3.status).toBe(201);
  });

  it('should match wildcard paths', async () => {
    const hook = emulator.addErrorHook({
      method: '*',
      path: '/user_management/*',
      status: 429,
    });

    const res = await fetch(`${emulator.url}/user_management/users`, {
      headers: { Authorization: `Bearer ${emulator.apiKey}` },
    });

    expect(res.status).toBe(429);

    emulator.removeErrorHook(hook.id);
  });

  it('should match wildcard methods', async () => {
    const hook = emulator.addErrorHook({
      method: '*',
      path: '/organizations',
      status: 403,
    });

    const getRes = await fetch(`${emulator.url}/organizations`, {
      headers: { Authorization: `Bearer ${emulator.apiKey}` },
    });
    expect(getRes.status).toBe(403);

    const postRes = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test' }),
    });
    expect(postRes.status).toBe(403);

    emulator.removeErrorHook(hook.id);
  });

  it('should validate error hook payloads', () => {
    expect(() => {
      emulator.addErrorHook({
        method: '' as any, // Invalid method
        path: '/test',
        status: 500,
      });
    }).toThrow('Error hook validation failed: method is required and must be a string');

    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '' as any, // Invalid path
        status: 500,
      });
    }).toThrow('Error hook validation failed: path is required and must be a string');

    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '/test',
        status: 700 as any, // Invalid status
      });
    }).toThrow('Error hook validation failed: status must be a valid HTTP status code');

    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '/test',
        status: 500,
        body: 'invalid' as any, // Invalid body
      });
    }).toThrow('Error hook validation failed: body must be an object if provided');

    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '/test',
        status: 500,
        count: -1, // Invalid count
      });
    }).toThrow('Error hook validation failed: count must be a non-negative number if provided');
  });

  it('should apply rate limiting to error hooks', async () => {
    const hook = emulator.addErrorHook({
      method: 'POST',
      path: '/organizations',
      status: 503,
      rateLimit: {
        maxRequests: 3,
        windowMs: 1000, // 1 second window
      },
    });

    // First 3 requests should trigger the error hook
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${emulator.url}/organizations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${emulator.apiKey}`,
        },
        body: JSON.stringify({ name: `Test Org ${i}` }),
      });
      expect(res.status).toBe(503);
    }

    // 4th request should hit rate limit and return 429
    const res4 = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test Org 4' }),
    });
    expect(res4.status).toBe(429);
    const data = (await res4.json()) as any;
    expect(data.code).toBe('rate_limit_exceeded');
    expect(data.retry_after).toBeGreaterThan(0);

    emulator.removeErrorHook(hook.id);
  });

  it('should validate rate limit configuration', () => {
    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '/test',
        status: 500,
        rateLimit: 'invalid' as any,
      });
    }).toThrow('Error hook validation failed: rateLimit must be an object if provided');

    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '/test',
        status: 500,
        rateLimit: {
          maxRequests: 0, // Invalid
          windowMs: 1000,
        },
      });
    }).toThrow('Error hook validation failed: rateLimit.maxRequests must be a positive number');

    expect(() => {
      emulator.addErrorHook({
        method: 'POST',
        path: '/test',
        status: 500,
        rateLimit: {
          maxRequests: 10,
          windowMs: 0, // Invalid
        },
      });
    }).toThrow('Error hook validation failed: rateLimit.windowMs must be a positive number');
  });

  it('should allow normal operation after removing error hook', async () => {
    const hook = emulator.addErrorHook({
      method: 'POST',
      path: '/organizations',
      status: 500,
    });

    const res1 = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test Org' }),
    });
    expect(res1.status).toBe(500);

    emulator.removeErrorHook(hook.id);

    const res2 = await fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${emulator.apiKey}`,
      },
      body: JSON.stringify({ name: 'Test Org' }),
    });
    expect(res2.status).toBe(201);
  });

  it('should list all active error hooks', async () => {
    const hook1 = emulator.addErrorHook({
      method: 'POST',
      path: '/test1',
      status: 500,
    });

    const hook2 = emulator.addErrorHook({
      method: 'GET',
      path: '/test2',
      status: 404,
    });

    const hooks = emulator.listErrorHooks();
    expect(hooks).toHaveLength(2);
    expect(hooks.some((h) => h.id === hook1.id)).toBe(true);
    expect(hooks.some((h) => h.id === hook2.id)).toBe(true);

    emulator.removeErrorHook(hook1.id);
    emulator.removeErrorHook(hook2.id);
  });
});

describe('Error hook delays over HTTP', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      seed: { errorHooks: [{ method: 'POST', path: '/oauth2/token', delayMs: 80 }] },
    });
  });

  afterAll(async () => {
    await emulator.close();
  });

  const auth = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` });
  const organizationCount = async () =>
    ((await (await fetch(`${emulator.url}/organizations`, { headers: auth() })).json()) as any).data.length;

  it('delays a seeded route and lets the route answer', async () => {
    expect(emulator.listErrorHooks()).toMatchObject([{ method: 'POST', path: '/oauth2/token', delayMs: 80 }]);

    const start = performance.now();
    const res = await fetch(`${emulator.url}/oauth2/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'client_unknown' }),
    });
    const elapsed = performance.now() - start;

    // The token route answers, not the hook: an unknown client is its `invalid_client`.
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).error).toBe('invalid_client');
    expect(elapsed).toBeGreaterThanOrEqual(75);
  });

  it('adds a delay hook through the runtime API', async () => {
    const res = await fetch(`${emulator.url}/_emulate/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'GET', path: '/organizations', delayMs: 30, count: 1 }),
    });

    expect(res.status).toBe(201);
    const hook = (await res.json()) as any;
    expect(hook).toMatchObject({ method: 'GET', path: '/organizations', delayMs: 30, count: 1 });
    expect(hook.status).toBeUndefined();

    emulator.removeErrorHook(hook.id);
  });

  it('refuses an invalid hook through the runtime API with a 400', async () => {
    const post = (body: unknown) =>
      fetch(`${emulator.url}/_emulate/hooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    const neither = await post({ method: 'GET', path: '/organizations' });
    expect(neither.status).toBe(400);
    expect(((await neither.json()) as any).message).toBe('method, path, and status or delayMs are required');

    const negative = await post({ method: 'GET', path: '/organizations', delayMs: -5 });
    expect(negative.status).toBe(400);
    expect(((await negative.json()) as any).message).toContain('delayMs must be a number from 0 to');
  });

  it('does not run the request when the client disconnects during the delay', async () => {
    const hook = emulator.addErrorHook({ method: 'POST', path: '/organizations', delayMs: 300 });
    const before = await organizationCount();

    const request = fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ name: 'Abandoned Org' }),
      signal: AbortSignal.timeout(50),
    });
    await expect(request).rejects.toThrow();

    // Wait past the end of the delay. A request that still ran creates the organization by then.
    await new Promise((resolve) => setTimeout(resolve, 450));
    emulator.removeErrorHook(hook.id);
    expect(await organizationCount()).toBe(before);
  });

  it('ends the delays in flight on reset and does not run their requests', async () => {
    emulator.addErrorHook({ method: 'POST', path: '/organizations', delayMs: 30_000 });

    const request = fetch(`${emulator.url}/organizations`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ name: 'Org From Before The Reset' }),
    });
    // Give the request time to reach the hook.
    await new Promise((resolve) => setTimeout(resolve, 100));
    emulator.reset();

    const res = await request;
    expect(res.status).toBe(503);
    expect(await organizationCount()).toBe(0);
  });

  it('ends the delays in flight on close', async () => {
    const other = await createEmulator({ port: 0 });
    other.addErrorHook({ method: 'GET', path: '/organizations', delayMs: 30_000 });

    const request = fetch(`${other.url}/organizations`, { headers: { Authorization: `Bearer ${other.apiKey}` } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const start = performance.now();
    await other.close();

    // Without the cancel, `close()` waits for the full delay and then for the keep-alive timeout.
    expect(performance.now() - start).toBeLessThan(2_000);
    expect((await request).status).toBe(503);
  });
});
