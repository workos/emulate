import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { createApiErrorHandler, notFound } from './error-handler.js';
import {
  listParameterViolations,
  queryPropertyName,
  strictQueryMiddleware,
  unknownQueryProperties,
  type StrictQueryRule,
} from './strict-query.js';

describe('queryPropertyName', () => {
  // What `qs.parse(query, { allowPrototypes: true })`, Express 4's extended parser, names each key.
  it.each([
    ['name', 'name'],
    ['name[]', 'name'],
    ['name[0]', 'name'],
    ['name[key]', 'name'],
    ['name[a][b]', 'name'],
    ['name[', 'name'],
    ['name.key', 'name.key'],
    ['name]', 'name]'],
    ['[name]', 'name'],
    ['[]', '0'],
    ['', undefined],
    ['__proto__', undefined],
  ])('%p names %p', (key, property) => {
    expect(queryPropertyName(key)).toBe(property);
  });
});

describe('unknownQueryProperties', () => {
  const allowed = new Set(['limit', 'ids']);

  it('reports each unknown property once, in the order it first appears', () => {
    const params = new URLSearchParams('b=1&limit=2&a[]=3&b=4&a[0]=5');
    expect(unknownQueryProperties(params, allowed)).toEqual(['b', 'a']);
  });

  it('accepts a declared property however its key is bracketed', () => {
    expect(unknownQueryProperties(new URLSearchParams('ids[]=1&ids[0]=2&ids=3&limit=4'), allowed)).toEqual([]);
  });
});

describe('listParameterViolations', () => {
  const allowed = new Set(['limit', 'order']);
  const violations = (query: string) => listParameterViolations(new URLSearchParams(query), allowed);
  const LESS = 'limit must not be less than 1';
  const GREATER = 'limit must not be greater than 100';
  const INTEGER = 'limit must be an integer number';
  const ORDER = 'order must be one of the following values: normal, desc, asc';

  // What production's `PaginationOptionsDto` answered live for each value (sandbox, 2026-12-04).
  it.each([
    ['limit=0', [LESS]],
    ['limit=-1', [LESS]],
    ['limit=101', [GREATER]],
    ['limit=1.5', [INTEGER]],
    ['limit=abc', [LESS, GREATER, INTEGER]],
    ['limit=', [LESS]],
    ['limit=5&limit=0', [LESS, GREATER, INTEGER]],
    // Bracketed keys are an array or an object once `qs` has parsed them; no scalar passes.
    ['limit[]=5', [LESS, GREATER, INTEGER]],
    ['limit[0]=5', [LESS, GREATER, INTEGER]],
    ['limit[a]=5', [LESS, GREATER, INTEGER]],
    ['limit=5&limit[]=5', [LESS, GREATER, INTEGER]],
  ])('reports %p as %p', (query, messages) => {
    expect(violations(query)).toEqual([{ field: 'limit', messages }]);
  });

  it.each(['limit=1', 'limit=100', 'limit=10', 'order=normal', 'order=desc', 'order=asc', 'before=x_1', ''])(
    'accepts %p',
    (query) => {
      expect(violations(query)).toEqual([]);
    },
  );

  it.each([
    'order=sideways',
    'order=',
    'order=DESC',
    'order=desc&order=asc',
    'order[]=desc',
    'order[0]=desc',
    'order[a]=desc',
  ])('refuses %p', (query) => {
    expect(violations(query)).toEqual([{ field: 'order', messages: [ORDER] }]);
  });

  it('reports limit before order', () => {
    expect(violations('order=sideways&limit=0')).toEqual([
      { field: 'limit', messages: [LESS] },
      { field: 'order', messages: [ORDER] },
    ]);
  });

  it('checks only the parameters the operation declares', () => {
    expect(listParameterViolations(new URLSearchParams('limit=0&order=sideways'), new Set(['ids']))).toEqual([]);
    expect(listParameterViolations(new URLSearchParams('limit=0&order=sideways'), new Set(['limit']))).toEqual([
      { field: 'limit', messages: [LESS] },
    ]);
  });
});

describe('strictQueryMiddleware', () => {
  const rules: StrictQueryRule[] = [
    { method: 'GET', path: '/things/{thingId}/parts', allowed: ['limit'], pipe: 'validation' },
    { method: 'GET', path: '/coded', allowed: ['limit'], pipe: 'validation_with_error_code' },
    { method: 'GET', path: '/stock', allowed: ['limit', 'order'], pipe: 'nest' },
    { method: 'GET', path: '/loose', allowed: ['limit'], pipe: 'validation', forbidNonWhitelisted: false },
  ];

  function createApp() {
    const app = new Hono();
    app.onError(createApiErrorHandler());
    app.use('*', strictQueryMiddleware(rules));
    app.get('/things/:id/parts', (c) => {
      if (c.req.param('id') === 'missing') throw notFound('Thing', 'missing');
      return c.json({ ok: true });
    });
    app.post('/things/:id/parts', (c) => c.json({ ok: true }));
    app.get('/things/:id', (c) => c.json({ ok: true }));
    app.get('/coded', (c) => c.json({ ok: true }));
    app.get('/stock', (c) => c.json({ ok: true }));
    app.get('/loose', (c) => c.json({ ok: true }));
    return app;
  }

  it("answers production's ValidationPipe body for an unknown parameter", async () => {
    const res = await createApp().request('/things/t_1/parts?limit=1&extra=1&other[]=2');
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      message: 'Validation failed',
      errors: [
        { field: 'extra', code: 'property extra should not exist' },
        { field: 'other', code: 'property other should not exist' },
      ],
    });
  });

  it("answers production's ValidationWithErrorCodePipe body where the rule names that pipe", async () => {
    const res = await createApp().request('/coded?extra=1');
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      message: 'Validation failed',
      code: 'invalid_request_parameters',
      errors: [{ code: 'extra_not_supported', message: 'property extra should not exist' }],
    });
  });

  it('refuses before the handler runs, so ahead of its not-found', async () => {
    const app = createApp();
    expect((await app.request('/things/missing/parts')).status).toBe(404);
    expect((await app.request('/things/missing/parts?extra=1')).status).toBe(422);
  });

  it('lets a request through when every parameter is declared, or there are none', async () => {
    const app = createApp();
    expect((await app.request('/things/t_1/parts')).status).toBe(200);
    expect((await app.request('/things/t_1/parts?limit=5')).status).toBe(200);
  });

  it('holds a bracketed limit or order to the same constraints as a plain one', async () => {
    const app = createApp();
    const res = await app.request('/stock?limit[]=0&order[]=sideways');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      message: [
        'limit must not be less than 1',
        'limit must not be greater than 100',
        'limit must be an integer number',
        'order must be one of the following values: normal, desc, asc',
      ],
      error: 'Bad Request',
    });
    expect((await app.request('/things/t_1/parts?limit[]=5')).status).toBe(422);
  });

  it('leaves other methods and other paths alone', async () => {
    const app = createApp();
    expect((await app.request('/things/t_1/parts?extra=1', { method: 'POST' })).status).toBe(200);
    expect((await app.request('/things/t_1?extra=1')).status).toBe(200);
  });

  it("answers production's ValidationPipe body for a bad limit, unknown parameters first, one constraint per field", async () => {
    const app = createApp();
    const res = await app.request('/things/t_1/parts?limit=0');
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      message: 'Validation failed',
      errors: [{ field: 'limit', code: 'limit must not be less than 1' }],
    });

    const mixed = await app.request('/things/t_1/parts?limit=abc&extra=1');
    expect(mixed.status).toBe(422);
    expect(await mixed.json()).toEqual({
      message: 'Validation failed',
      errors: [
        { field: 'extra', code: 'property extra should not exist' },
        { field: 'limit', code: 'limit must not be less than 1' },
      ],
    });
  });

  it("answers production's ValidationWithErrorCodePipe body for a bad limit", async () => {
    const res = await createApp().request('/coded?limit=101');
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      message: 'Validation failed',
      code: 'invalid_request_parameters',
      errors: [{ code: 'limit_required', message: 'limit must not be greater than 100' }],
    });
  });

  it("answers Nest's stock ValidationPipe 400 with every failed constraint where the rule names that pipe", async () => {
    const app = createApp();
    const res = await app.request('/stock?bogus=1&limit=abc&order=sideways');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      message: [
        'property bogus should not exist',
        'limit must not be less than 1',
        'limit must not be greater than 100',
        'limit must be an integer number',
        'order must be one of the following values: normal, desc, asc',
      ],
      error: 'Bad Request',
    });
    expect((await app.request('/stock?limit=100&order=normal')).status).toBe(200);
  });

  it('checks values but lets unknown parameters through where the pipe has no whitelist', async () => {
    const app = createApp();
    expect((await app.request('/loose?bogus=1&limit=50')).status).toBe(200);
    const res = await app.request('/loose?bogus=1&limit=0');
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      message: 'Validation failed',
      errors: [{ field: 'limit', code: 'limit must not be less than 1' }],
    });
  });
});
