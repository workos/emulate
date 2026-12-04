import type { MiddlewareHandler } from 'hono';
import { NestValidationError, validationFailed, WorkOSApiError } from './error-handler.js';

/**
 * Which of production's validation pipes guards the operation's query, and so how a failure is
 * reported. The first two answer 422 with `message: 'Validation failed'`:
 *
 * - `validation` (the API's `ValidationPipe`): `errors: [{ field, code: '<constraint message>' }]`
 *   and no top-level `code`.
 * - `validation_with_error_code` (`ValidationWithErrorCodePipe`): `code:
 *   'invalid_request_parameters'` and `errors: [{ code: '<field>_<rule>', message }]`.
 * - `nest` (Nest's stock `ValidationPipe` from `@nestjs/common`): 400 `{ message: [<one line per
 *   failed constraint>], error: 'Bad Request' }`, no `code`.
 */
export type StrictQueryPipe = 'validation' | 'validation_with_error_code' | 'nest';

/** An operation whose query production validates. */
export interface StrictQueryRule {
  method: string;
  /** The path as an OpenAPI template: `/organizations/{organizationId}/groups`. */
  path: string;
  allowed: readonly string[];
  pipe: StrictQueryPipe;
  /**
   * Whether a parameter outside `allowed` is refused (production's `forbidNonWhitelisted`).
   * Defaults to `true`. A pipe without it still validates the values of the declared parameters.
   */
  forbidNonWhitelisted?: boolean;
}

/**
 * The property a query key names once production has parsed the query. Production parses with
 * `qs` (Express's extended parser), so `name[]=`, `name[0]=` and `name[key]=` all name the
 * property `name`, a key that opens with a bracket names what the bracket holds, and a key that
 * is empty or `__proto__` names nothing.
 */
export function queryPropertyName(key: string): string | undefined {
  if (key === '') return undefined;
  const bracket = key.indexOf('[');
  let name = bracket === -1 ? key : key.slice(0, bracket);
  if (bracket === 0) {
    const close = key.indexOf(']');
    name = close === -1 ? key : key.slice(1, close) || '0';
  }
  return name === '__proto__' ? undefined : name;
}

/** The properties of a query that `allowed` does not list, each once, in the order they first appear. */
export function unknownQueryProperties(params: URLSearchParams, allowed: ReadonlySet<string>): string[] {
  const unknown = new Set<string>();
  for (const key of params.keys()) {
    const name = queryPropertyName(key);
    if (name !== undefined && !allowed.has(name)) unknown.add(name);
  }
  return [...unknown];
}

/** A declared list parameter whose value fails production's pagination DTO. */
export interface ListParameterViolation {
  field: 'limit' | 'order';
  /** Every failed constraint's message, in the order production reports them. */
  messages: string[];
}

const PAGINATION_ORDERS = ['normal', 'desc', 'asc'];

/**
 * The value production's parser gives a query property, or `undefined` when the query has no key
 * naming it. A single plain key is a string; a repeated key or any bracketed key (`name[]=`,
 * `name[0]=`, `name[key]=`) is an array or object under `qs`, which no scalar constraint accepts,
 * so it comes back as `null`.
 */
function queryPropertyValue(params: URLSearchParams, name: string): string | null | undefined {
  let value: string | null | undefined;
  for (const [key, raw] of params) {
    if (queryPropertyName(key) !== name) continue;
    if (key !== name || value !== undefined) return null;
    value = raw;
  }
  return value;
}

/**
 * What production's `PaginationOptionsDto` refuses in `limit` and `order`, for the operations that
 * declare them: `limit` is `@IsInt() @MaxPaginationLimit(100) @Min(1)` after `Type(() => Number)`,
 * and `order` is `@IsEnum(PaginationOrder)`. The value is coerced the way class-transformer does
 * (`Number(value)`), so an empty or non-numeric `limit` fails every constraint, as a repeated or
 * bracketed `limit` key does (`qs` makes those an array or an object). Constraint messages come
 * in the order production emits them: minimum, maximum, integer.
 */
export function listParameterViolations(
  params: URLSearchParams,
  allowed: ReadonlySet<string>,
): ListParameterViolation[] {
  const violations: ListParameterViolation[] = [];
  const limitValue = allowed.has('limit') ? queryPropertyValue(params, 'limit') : undefined;
  if (limitValue !== undefined) {
    const limit = limitValue === null ? Number.NaN : Number(limitValue);
    const messages: string[] = [];
    if (!(limit >= 1)) messages.push('limit must not be less than 1');
    if (!(limit <= 100)) messages.push('limit must not be greater than 100');
    if (!Number.isInteger(limit)) messages.push('limit must be an integer number');
    if (messages.length > 0) violations.push({ field: 'limit', messages });
  }
  const orderValue = allowed.has('order') ? queryPropertyValue(params, 'order') : undefined;
  if (orderValue !== undefined && (orderValue === null || !PAGINATION_ORDERS.includes(orderValue))) {
    violations.push({
      field: 'order',
      messages: [`order must be one of the following values: ${PAGINATION_ORDERS.join(', ')}`],
    });
  }
  return violations;
}

/**
 * Renders what the pipe reports: unknown properties first, as class-validator's whitelist pass
 * runs before the constraints, then the declared fields in DTO order. The API's two pipes keep one
 * message per field, the first constraint that failed; Nest's stock pipe lists them all.
 */
function queryValidationError(
  pipe: StrictQueryPipe,
  unknown: string[],
  violations: ListParameterViolation[],
): WorkOSApiError {
  const unknownMessage = (field: string) => `property ${field} should not exist`;
  if (pipe === 'nest') {
    return new NestValidationError([...unknown.map(unknownMessage), ...violations.flatMap((v) => v.messages)]);
  }
  if (pipe === 'validation_with_error_code') {
    return new WorkOSApiError(422, 'Validation failed', 'invalid_request_parameters', [
      ...unknown.map((field) => ({ code: `${field}_not_supported`, message: unknownMessage(field) })),
      ...violations.map((v) => ({ code: `${v.field}_required`, message: v.messages[0] })),
    ]);
  }
  return validationFailed([
    ...unknown.map((field) => ({ field, code: unknownMessage(field) })),
    ...violations.map((v) => ({ field: v.field, code: v.messages[0] })),
  ]);
}

/**
 * Validates the query of the operations in `rules` the way production's query pipe does: a
 * parameter the operation does not declare is refused where the pipe runs under
 * `forbidNonWhitelisted`, and a `limit` or `order` the operation declares is held to the
 * pagination DTO's bounds. Register it after authentication and before the routes: production's
 * guards run before its pipes and its pipes before the handler, so a bad credential is still a
 * 401, while a bad query is a 4xx even when the path names something that does not exist. The
 * values of the other declared parameters are not checked here.
 */
export function strictQueryMiddleware(rules: readonly StrictQueryRule[]): MiddlewareHandler {
  interface Compiled {
    pattern: RegExp;
    allowed: ReadonlySet<string>;
    pipe: StrictQueryPipe;
    forbidNonWhitelisted: boolean;
  }
  const byMethod = new Map<string, Compiled[]>();
  for (const rule of rules) {
    const source = rule.path
      .split(/\{[^}]+\}/)
      .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]+');
    const method = rule.method.toUpperCase();
    const compiled = byMethod.get(method) ?? [];
    compiled.push({
      pattern: new RegExp(`^${source}$`),
      allowed: new Set(rule.allowed),
      pipe: rule.pipe,
      forbidNonWhitelisted: rule.forbidNonWhitelisted ?? true,
    });
    byMethod.set(method, compiled);
  }

  return async (c, next) => {
    const url = new URL(c.req.url);
    const rule = url.search ? byMethod.get(c.req.method)?.find(({ pattern }) => pattern.test(url.pathname)) : undefined;
    if (rule) {
      const unknown = rule.forbidNonWhitelisted ? unknownQueryProperties(url.searchParams, rule.allowed) : [];
      const violations = listParameterViolations(url.searchParams, rule.allowed);
      if (unknown.length > 0 || violations.length > 0) throw queryValidationError(rule.pipe, unknown, violations);
    }
    await next();
  };
}
