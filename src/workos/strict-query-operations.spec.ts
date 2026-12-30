import { describe, it, expect, beforeEach } from 'bun:test';
import { createServer, type ApiKeyMap } from '../core/index.js';
import { workosPlugin } from './index.js';
import { QUERY_PARAMETERS, type QueryOperation } from './generated/query-params.js';
import { QUERY_PARAMETER_OVERRIDES, STRICT_QUERY_OPERATIONS, strictQueryRules } from './strict-query-operations.js';

const apiKeys: ApiKeyMap = { sk_test_query: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_query', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

const rules = strictQueryRules();
/** A rule's path with every parameter filled by an id nothing in a fresh store answers to. */
const concretePath = (path: string) => path.replace(/\{[^}]+\}/g, 'missing_01');
const shapeOf = (path: string) => path.replace(/\{[^}]+\}|:[A-Za-z_]+/g, '{}');

describe('Unknown query parameters', () => {
  let app: ReturnType<typeof createTestApp>['app'];

  beforeEach(() => {
    app = createTestApp().app;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  it('polices only operations the emulator serves', () => {
    const served = new Set(app.routes.map((route) => `${route.method} ${shapeOf(route.path)}`));
    const unserved = rules.filter((rule) => !served.has(`${rule.method} ${shapeOf(rule.path)}`));
    expect(unserved.map((rule) => `${rule.method} ${rule.path}`)).toEqual([]);
  });

  it('names a production controller and DTO for every operation', () => {
    for (const [operation, source] of Object.entries(STRICT_QUERY_OPERATIONS)) {
      expect(`${operation}: ${source.controller}`).toMatch(/: \S+\.controller\.ts$/);
      expect(source.dto).not.toBe('');
    }
  });

  it('overrides only operations in the table, with parameters the spec really leaves out or lists', () => {
    for (const [operation, override] of Object.entries(QUERY_PARAMETER_OVERRIDES)) {
      expect(Object.keys(STRICT_QUERY_OPERATIONS)).toContain(operation);
      const declared: readonly string[] = QUERY_PARAMETERS[operation as QueryOperation];
      for (const name of override.add ?? []) expect(declared).not.toContain(name);
      for (const name of override.remove ?? []) expect(declared).toContain(name);
    }
  });

  // The paths name nothing that exists, so each of these is also the ordering production has:
  // its pipe refuses the query before the handler can look anything up.
  it.each(
    rules
      .filter((rule) => rule.pipe === 'validation' && rule.forbidNonWhitelisted !== false)
      .map((rule) => [rule.method, rule.path] as const),
  )('422s an unknown parameter on %s %s', async (method, path) => {
    const res = await req(`${concretePath(path)}?unsupported=value&also[]=one&also[]=two`, { method });
    expect(res.status).toBe(422);
    expect(await json(res)).toEqual({
      message: 'Validation failed',
      errors: [
        { field: 'unsupported', code: 'property unsupported should not exist' },
        { field: 'also', code: 'property also should not exist' },
      ],
    });
  });

  it.each(
    rules.filter((rule) => rule.pipe === 'validation_with_error_code').map((rule) => [rule.method, rule.path] as const),
  )('422s an unknown parameter on %s %s under the error-code pipe', async (method, path) => {
    const res = await req(`${concretePath(path)}?unsupported=value`, { method });
    expect(res.status).toBe(422);
    expect(await json(res)).toEqual({
      message: 'Validation failed',
      code: 'invalid_request_parameters',
      errors: [{ code: 'unsupported_not_supported', message: 'property unsupported should not exist' }],
    });
  });

  it.each(rules.filter((rule) => rule.pipe === 'nest').map((rule) => [rule.method, rule.path] as const))(
    "400s an unknown parameter on %s %s under Nest's stock pipe",
    async (method, path) => {
      const res = await req(`${concretePath(path)}?unsupported=value`, { method });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        message: ['property unsupported should not exist'],
        error: 'Bad Request',
      });
    },
  );

  // Every operation that declares `limit` holds it to production's pagination DTO, in the body
  // its pipe renders. `limit=abc` fails all three constraints: the 422 pipes report the first,
  // Nest's stock pipe every one.
  it.each(
    rules.filter((rule) => rule.allowed.includes('limit')).map((rule) => [rule.method, rule.path, rule.pipe] as const),
  )('refuses limit=0 and limit=abc on %s %s (%s pipe)', async (method, path, pipe) => {
    const zero = await req(`${concretePath(path)}?limit=0`, { method });
    const abc = await req(`${concretePath(path)}?limit=abc`, { method });
    if (pipe === 'nest') {
      expect(zero.status).toBe(400);
      expect(await json(zero)).toEqual({ message: ['limit must not be less than 1'], error: 'Bad Request' });
      expect(await json(abc)).toEqual({
        message: [
          'limit must not be less than 1',
          'limit must not be greater than 100',
          'limit must be an integer number',
        ],
        error: 'Bad Request',
      });
    } else if (pipe === 'validation_with_error_code') {
      expect(zero.status).toBe(422);
      expect(await json(zero)).toEqual({
        message: 'Validation failed',
        code: 'invalid_request_parameters',
        errors: [{ code: 'limit_required', message: 'limit must not be less than 1' }],
      });
      expect((await json(abc)).errors).toEqual([{ code: 'limit_required', message: 'limit must not be less than 1' }]);
    } else {
      expect(zero.status).toBe(422);
      expect(await json(zero)).toEqual({
        message: 'Validation failed',
        errors: [{ field: 'limit', code: 'limit must not be less than 1' }],
      });
      expect((await json(abc)).errors).toEqual([{ field: 'limit', code: 'limit must not be less than 1' }]);
    }
  });

  it.each(
    rules.filter((rule) => rule.allowed.includes('order')).map((rule) => [rule.method, rule.path, rule.pipe] as const),
  )('refuses order=sideways and takes order=normal on %s %s (%s pipe)', async (method, path, pipe) => {
    const bad = await req(`${concretePath(path)}?order=sideways`, { method });
    const message = 'order must be one of the following values: normal, desc, asc';
    expect(bad.status).toBe(pipe === 'nest' ? 400 : 422);
    expect(JSON.stringify(await json(bad))).toContain(message);
    const normal = await req(`${concretePath(path)}?order=normal`, { method });
    expect(await normal.text()).not.toContain(message);
  });

  it('pages a list with order=normal from newest to oldest through before', async () => {
    const ids: string[] = [];
    for (const name of ['Oldest', 'Middle', 'Newest']) {
      ids.push((await json(await req('/organizations', { method: 'POST', body: JSON.stringify({ name }) }))).id);
    }
    const [oldest, middle, newest] = ids;

    const page = await json(await req('/organizations?order=normal&limit=2'));
    expect(page.data.map((org: any) => org.id)).toEqual([newest, middle]);
    expect(page.list_metadata).toEqual({ before: middle, after: null });

    const next = await json(await req(`/organizations?order=normal&limit=2&before=${middle}`));
    expect(next.data.map((org: any) => org.id)).toEqual([oldest]);
    expect(next.list_metadata).toEqual({ before: null, after: oldest });
  });

  it.each(rules.map((rule) => [rule.method, rule.path, rule.allowed] as const))(
    'takes every declared parameter on %s %s',
    async (method, path, allowed) => {
      const query = allowed.map((name) => `${name}=1`).join('&');
      const res = await req(`${concretePath(path)}?${query}`, { method });
      // Whatever the route makes of the values, it is not this refusal.
      expect(await res.text()).not.toContain('should not exist');
    },
  );

  it('still answers 401 first when the request is not authenticated', async () => {
    const res = await app.request('/organizations/missing_01/groups/missing_01/organization-memberships?unsupported=1');
    expect(res.status).toBe(401);
  });

  it('answers 422 where the same path without the parameter is a 404', async () => {
    const path = '/organizations/missing_01/groups/missing_01/organization-memberships';
    expect((await req(path)).status).toBe(404);
    expect((await req(`${path}?unsupported=1`)).status).toBe(422);

    const org = await json(await req('/organizations', { method: 'POST', body: JSON.stringify({ name: 'Acme' }) }));
    const groupless = `/organizations/${org.id}/groups/missing_01/organization-memberships`;
    expect((await req(groupless)).status).toBe(404);
    expect((await req(`${groupless}?unsupported=1`)).status).toBe(422);
  });

  it("takes a parameter production's DTO declares and the spec leaves out", async () => {
    expect(QUERY_PARAMETERS['GET /connections']).not.toContain('external_id');
    const res = await req('/connections?external_id=ext_1');
    expect(res.status).toBe(200);
  });

  it('ignores unknown parameters, but still checks limit, on an operation whose pipe has no whitelist', async () => {
    // organization-api-keys.controller.ts pipes this query through `new ValidationPipe()`, with no whitelist.
    const org = await json(await req('/organizations', { method: 'POST', body: JSON.stringify({ name: 'Acme' }) }));
    const res = await req(`/organizations/${org.id}/api_keys?unsupported=1`);
    expect(res.status).toBe(200);

    const bad = await req(`/organizations/${org.id}/api_keys?unsupported=1&limit=0`);
    expect(bad.status).toBe(422);
    expect(await json(bad)).toEqual({
      message: 'Validation failed',
      errors: [{ field: 'limit', code: 'limit must not be less than 1' }],
    });
  });
});
