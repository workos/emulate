import {
  createServer,
  type ApiKeyMap,
  addErrorHook,
  removeErrorHook,
  getErrorHooks,
  cancelPendingDelays,
  type ErrorHook,
  type ErrorHookInput,
  type Store,
  type SigningKeyOptions,
} from './core/index.js';
import { workosPlugin, seedFromConfig, type WorkOSSeedConfig } from './workos/index.js';
import { STORE_KEYS } from './workos/constants.js';
import { WEBHOOK_RETRY_CONFIG_KEY, type EventBus } from './workos/event-bus.js';
import { normalizeRedirectHosts } from './workos/helpers.js';
import { serve } from '@hono/node-server';
import { parseJsonBody } from './core/index.js';
import { normalizePublicUrl } from './public-url.js';

export interface ErrorHookSeedConfig {
  method: string;
  path: string;
  /** The status of the forced response. Omit it with `delayMs` to delay the request and let it continue. */
  status?: number;
  body?: {
    message?: string;
    code?: string;
    errors?: Array<{ field: string; code: string; message?: string }>;
  };
  count?: number;
  /** The time in milliseconds that the emulator waits before the hook answers the request. */
  delayMs?: number;
}

export interface EmulatorSeedConfig {
  apiKeys?: WorkOSSeedConfig['apiKeys'];
  organizations?: WorkOSSeedConfig['organizations'];
  users?: WorkOSSeedConfig['users'];
  connections?: WorkOSSeedConfig['connections'];
  connectedAccounts?: WorkOSSeedConfig['connectedAccounts'];
  invitations?: WorkOSSeedConfig['invitations'];
  roles?: WorkOSSeedConfig['roles'];
  permissions?: WorkOSSeedConfig['permissions'];
  webhookEndpoints?: WorkOSSeedConfig['webhookEndpoints'];
  connectApplications?: WorkOSSeedConfig['connectApplications'];
  resourceIndicators?: WorkOSSeedConfig['resourceIndicators'];
  jwtTemplate?: WorkOSSeedConfig['jwtTemplate'];
  sessionSettings?: WorkOSSeedConfig['sessionSettings'];
  passwordPolicy?: WorkOSSeedConfig['passwordPolicy'];
  multipleRoles?: WorkOSSeedConfig['multipleRoles'];
  featureFlags?: WorkOSSeedConfig['featureFlags'];
  directories?: WorkOSSeedConfig['directories'];
  agentBlueprints?: WorkOSSeedConfig['agentBlueprints'];
  errorHooks?: ErrorHookSeedConfig[];
}

export interface EmulatorOptions {
  port?: number;
  /** Maximum requests per API key in each 60-second window; defaults to 1,000. */
  requestsPerMinute?: number;
  /**
   * Network interface to bind to. Defaults to `localhost`, which keeps the
   * emulator's unauthenticated endpoints reachable only from the local
   * machine. Set to `0.0.0.0` (or a specific interface) to intentionally
   * expose the emulator to other hosts on the network.
   */
  hostname?: string;
  seed?: EmulatorSeedConfig;
  /**
   * Base the `iss` claim is built from, and the base of the OIDC issuer discovery advertises.
   * Defaults to `publicUrl`, or else the emulator's own URL, which changes with the port. Pin it
   * to the URL your real WorkOS environment issues from so a verifier comparing `iss` against a
   * constant needs no test-only branch. The verifier must still fetch JWKS from the emulator.
   *
   * Not the whole claim: an AuthKit access token carries `{issuer}/user_management/{client_id}`,
   * as production does. Only the M2M, SSO, widget and OAuth-server (`/oauth2/token`) tokens carry
   * the bare value, and the latter's discovery documents advertise it as `issuer`.
   */
  issuer?: string;
  /**
   * The URL a browser or another service reaches the emulator at, when that is not the one it
   * binds to: a container behind a proxy or an ingress, say. Every link the emulator mints —
   * `password_reset_url`, `accept_invitation_url`, the device `verification_uri`, the SSO
   * `logout_url` — is built from it instead of `http://localhost:{port}`, and so is the default
   * `iss` (`issuer` still wins). Must be an absolute http(s) URL; a trailing slash is dropped. A
   * path is kept, and a proxy serving the emulator under it must strip it before forwarding.
   * `Emulator.url` stays the bound URL.
   */
  publicUrl?: string;
  /**
   * Pinned RSA signing key. By default the emulator generates one at startup, so its JWKS
   * — and every token signed against it — is invalidated by a restart. Pin the key to keep
   * the JWKS stable across restarts, to share one key between several emulator instances,
   * or to pre-sign tokens offline with the same key the emulator verifies.
   */
  signingKey?: SigningKeyOptions;
  /**
   * Extra hosts a `redirect_uri` (or a session logout `return_to`) may point at. The emulator
   * refuses to redirect anywhere else so it cannot be used as an open redirect; `localhost`,
   * `127.0.0.1` and `[::1]` are always allowed. Add the production-like hostnames your test
   * environment fakes — `['app.example.test']` — or a subdomain wildcard
   * (`['*.example.test']`). `['*']` allows any host, which turns the check off entirely.
   */
  allowedRedirectHosts?: string[];
  /**
   * Serve login pages from the authorize endpoints instead of redirecting straight back with a
   * code, for browser-driven tests. `true` serves the email-only page. `{ password: true }` also
   * asks for a password after the email, as hosted AuthKit does. `{ hideAccounts: true }` leaves
   * the account list off the email page. `{ rememberBrowser: true }` keeps a browser signed in
   * after a login. `{ skipOrganizationSelection: true }` leaves the organization choice to the
   * code exchange. See `InteractiveAuthOptions`.
   */
  interactiveAuth?: boolean | InteractiveAuthOptions;
  /**
   * How webhook deliveries are retried. A delivery that fails (no 2xx within 5 seconds) is retried
   * `maxRetries` times, waiting `initialDelayMs` before the first retry and multiplying the wait by
   * `backoffMultiplier` up to `maxDelayMs`. By default the emulator retries 3 times, starting at 1 s
   * and doubling up to 10 s. Production retries with backoff for about three days. Raise `maxRetries`
   * and `maxDelayMs` to model a receiver that recovers late. Omitted fields keep their defaults.
   * Inspect failures with `getDeadLetterQueue()`. Both `close()` and `reset()` cancel pending retries.
   */
  webhookRetryConfig?: {
    maxRetries?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    backoffMultiplier?: number;
  };
  webhookDebugMode?: boolean;
}

export interface InteractiveAuthOptions {
  /**
   * Ask for the password after the email step, on its own page, before any organization
   * selection. Every user is asked, as hosted AuthKit asks without revealing whether the account
   * has a password; a user without one cannot sign in this way, and any password fails as a wrong
   * one does. Off by default, because the one-step email page is what existing browser suites
   * were written against.
   */
  password?: boolean;
  /**
   * Leave the "Pick an account" list off the AuthKit email page, so it shows only the email field,
   * as hosted AuthKit does. Typing an address signs in exactly as before. For an instance shared
   * by many people or holding many users, where the list is long and shows every address to every
   * visitor. Off by default.
   */
  hideAccounts?: boolean;
  /**
   * Keep a browser signed in after an AuthKit login, as hosted AuthKit does: its next request to
   * `/user_management/authorize` returns a code without the login page, until a session from that
   * browser is logged out, revoked or expired. Off by default, because existing browser suites
   * expect the login page on every request.
   */
  rememberBrowser?: boolean;
  /**
   * Leave the organization page out of the AuthKit sign-in. A user in several organizations gets a
   * code with no organization, and its exchange answers `organization_selection_required`, as a
   * headless sign-in does, so the client chooses the organization itself. A sign-in from
   * `/oauth2/authorize` keeps the page, because `/oauth2/token` has no selection step. Off by
   * default, because the page is what hosted AuthKit shows and what existing suites expect.
   */
  skipOrganizationSelection?: boolean;
}

export interface WebhookDeadLetter {
  endpointId: string;
  endpointUrl: string;
  eventId: string;
  event: string;
  error: string;
}

export interface Emulator {
  /** The URL the emulator is bound to. */
  url: string;
  /** The `publicUrl` option as links are built from it, when one was given. */
  publicUrl?: string;
  port: number;
  apiKey: string;
  store: Store;
  close(): Promise<void>;
  reset(): void;
  addErrorHook(hook: ErrorHookInput): ErrorHook;
  removeErrorHook(id: string): boolean;
  listErrorHooks(): ErrorHook[];
  /** Snapshot of the last 100 webhook deliveries that exhausted their retries, oldest first. */
  getDeadLetterQueue(): WebhookDeadLetter[];
  /** Forget recorded failures without interrupting pending deliveries. Reset and close also clear them. */
  clearDeadLetterQueue(): void;
}

export async function createEmulator(options: EmulatorOptions = {}): Promise<Emulator> {
  const port = options.port ?? 4100;
  // Falsy (including an empty string) falls back to the loopback default rather than
  // binding all interfaces, so a stray `--host=` can't silently re-expose the server.
  const hostname = options.hostname || '127.0.0.1';
  // Validated before anything binds, so a bad value fails the boot without holding the port.
  const publicUrl = options.publicUrl === undefined ? undefined : normalizePublicUrl(options.publicUrl, 'publicUrl');

  // `apiKeys` may be the legacy auth allow-list map or an array of API key resources.
  // - map form: use it as the allow-list.
  // - array form: start empty; seedFromConfig adds those keys into this same map. We must
  //   NOT seed the well-known `sk_test_default` here, or it would authenticate protected
  //   routes (and surface as `emulator.apiKey`) even when the user pinned their own keys.
  // - neither: fall back to the default convenience key.
  const seedApiKeys = options.seed?.apiKeys;
  const apiKeys: ApiKeyMap = Array.isArray(seedApiKeys)
    ? {}
    : (seedApiKeys ?? { sk_test_default: { environment: 'test' } });
  // The initial allow-list, before array-form keys are seeded into it. reset() restores
  // the captured `apiKeys` object to this state (see below).
  const initialApiKeys: ApiKeyMap = { ...apiKeys };

  const { app, store, jwt, ctx } = createServer(workosPlugin, {
    port,
    requestsPerMinute: options.requestsPerMinute,
    baseUrl: publicUrl,
    apiKeys,
    issuer: options.issuer,
    signingKey: options.signingKey,
  });
  ctx.publicUrl = publicUrl;

  validateWebhookRetryConfig(options.webhookRetryConfig);
  // Taken now, because store.reset() drops the store's reference to it, and close() after a
  // reset still has to cancel its retries.
  const eventBus = store.getData<EventBus>(STORE_KEYS.eventBus);

  // Normalized here so a malformed host fails at startup instead of never matching a request.
  const allowedRedirectHosts = normalizeRedirectHosts(options.allowedRedirectHosts ?? []);

  // store.reset() drops every data entry, so anything set from `options` has to be re-applied
  // from reset() as well. Kept in one place because the failure is silent otherwise: an option
  // set here and not restored there simply stops taking effect after the first reset.
  const applyOptionData = () => {
    if (options.interactiveAuth) {
      store.setData(STORE_KEYS.interactiveAuth, true);
      if (typeof options.interactiveAuth === 'object' && options.interactiveAuth.password) {
        store.setData(STORE_KEYS.interactivePassword, true);
      }
      if (typeof options.interactiveAuth === 'object' && options.interactiveAuth.hideAccounts) {
        store.setData(STORE_KEYS.interactiveHideAccounts, true);
      }
      if (typeof options.interactiveAuth === 'object' && options.interactiveAuth.rememberBrowser) {
        store.setData(STORE_KEYS.interactiveRememberBrowser, true);
      }
      if (typeof options.interactiveAuth === 'object' && options.interactiveAuth.skipOrganizationSelection) {
        store.setData(STORE_KEYS.interactiveSkipOrganizationSelection, true);
      }
    }
    if (allowedRedirectHosts.length > 0) store.setData(STORE_KEYS.allowedRedirectHosts, allowedRedirectHosts);
    if (options.webhookRetryConfig) store.setData(WEBHOOK_RETRY_CONFIG_KEY, options.webhookRetryConfig);
    if (options.webhookDebugMode) store.setData('webhookDebugMode', true);
  };
  applyOptionData();

  // Health check endpoint
  app.get('/health', (c) => c.json({ status: 'ok' }));

  // Error hooks management endpoints
  app.get('/_emulate/hooks', (c) => c.json(getErrorHooks(store)));

  app.post('/_emulate/hooks', async (c) => {
    const body = await parseJsonBody(c);
    const method = body.method as string | undefined;
    const path = body.path as string | undefined;
    const status = body.status as number | undefined;
    const delayMs = body.delayMs as number | undefined;
    if (!method || !path || (!status && delayMs === undefined)) {
      return c.json({ message: 'method, path, and status or delayMs are required', code: 'bad_request' }, 400);
    }
    try {
      const hook = addErrorHook(store, {
        method,
        path,
        status,
        body: body.body as ErrorHookInput['body'],
        count: body.count as number | undefined,
        delayMs,
      });
      return c.json(hook, 201);
    } catch (error) {
      // `addErrorHook` throws only for a hook that fails validation.
      return c.json({ message: (error as Error).message, code: 'bad_request' }, 400);
    }
  });

  app.delete('/_emulate/hooks/:id', (c) => {
    const removed = removeErrorHook(store, c.req.param('id'));
    if (!removed) return c.json({ message: 'Hook not found', code: 'not_found' }, 404);
    return c.body(null, 204);
  });

  const seedErrorHooks = () => {
    if (options.seed?.errorHooks) {
      for (const hook of options.seed.errorHooks) {
        addErrorHook(store, hook);
      }
    }
  };

  const seedFn = (seedBaseUrl: string) => {
    workosPlugin.seed?.(store, seedBaseUrl);
    if (options.seed) {
      seedFromConfig(store, seedBaseUrl, options.seed);
    }
    seedErrorHooks();
  };

  // Seeding runs after bind (below) so URLs baked into seeded records — invitation
  // accept_invitation_urls — use the actual bound port instead of the pre-bind localhost:0.

  // Passing an explicit `hostname` makes `listen()` asynchronous, so we await the
  // listening callback (important for port: 0) and reject if the bind fails.
  const listen = (hn: string, p: number): Promise<ReturnType<typeof serve>> =>
    new Promise((resolve, reject) => {
      const server = serve({ fetch: app.fetch, port: p, hostname: hn }, () => resolve(server));
      server.once('error', reject);
    });

  const httpServer = await listen(hostname, port);

  // Resolve actual port (important for port: 0)
  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://localhost:${actualPort}`;

  // The advertised URL is `localhost`, which dual-stack hosts may resolve to either
  // `127.0.0.1` or `::1`. Binding a single loopback family would leave the URL
  // unreachable on the other. When using the default loopback (no explicit hostname),
  // also listen on IPv6 loopback so `localhost` works regardless of resolution order,
  // without exposing the server beyond loopback. Best-effort: ignore failures (e.g. no
  // IPv6 support, or the port already taken on `::1`).
  const secondaryServer =
    !options.hostname && hostname === '127.0.0.1' ? await listen('::1', actualPort).catch(() => undefined) : undefined;

  // The base every link is minted from: the public URL when one was given, otherwise the bound
  // URL (which matters when port: 0).
  const linkBaseUrl = publicUrl ?? url;

  // Update JWT issuer to reflect that base. A pinned issuer is left alone — the whole point is
  // that it does not move with the port.
  if (!options.issuer) jwt.issuer = linkBaseUrl;

  const closeServers = (): Promise<void> => {
    const closeOne = (server: ReturnType<typeof serve>) =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    const servers = secondaryServer ? [httpServer, secondaryServer] : [httpServer];
    return Promise.all(servers.map(closeOne)).then(() => undefined);
  };

  // Reflect the link base on the route context too (matters when port: 0), so per-request
  // URLs like the device verification_uri and SSO logout_url resolve to a reachable address
  // instead of the pre-bind http://localhost:0. Seed afterward so seeded invitation
  // accept_invitation_urls are baked with the same base as well.
  ctx.baseUrl = linkBaseUrl;
  try {
    seedFn(linkBaseUrl);
  } catch (error) {
    // The listeners are already bound, and the caller never receives the `close()` that
    // would release them: a seed that fails the boot must not leave the port held by a
    // half-seeded emulator, or the retry on the same port fails with EADDRINUSE.
    await closeServers().catch(() => undefined);
    throw error;
  }

  const primaryApiKey = Object.keys(apiKeys)[0];

  return {
    url,
    ...(publicUrl ? { publicUrl } : {}),
    port: actualPort,
    apiKey: primaryApiKey,
    store,
    reset() {
      console.warn(
        '⚠️  EventBus reset limitation: Route-level authentication events (authentication.*_succeeded/failed) will not work after reset(). ' +
          'Resource lifecycle events (user.created, organization.created, etc.) will still work. ' +
          'If you need authentication events after reset, create a new emulator instance instead.',
      );
      cancelPendingDelays(store);
      eventBus?.cancelPendingDeliveries();
      eventBus?.clearDeadLetterQueue();
      store.reset();
      // store.reset() drops the apiKeyMap data entry, but the auth middleware still holds
      // the original `apiKeys` object by reference. Restore that same object in place (to
      // its pre-seed state) and re-register it, so re-seeded array-form keys land in the
      // map the middleware reads — keeping real-request auth and /api_keys/validations in
      // sync rather than splitting across two divergent maps.
      for (const key of Object.keys(apiKeys)) delete apiKeys[key];
      Object.assign(apiKeys, initialApiKeys);
      store.setData(STORE_KEYS.apiKeyMap, apiKeys);
      applyOptionData();
      seedFn(linkBaseUrl);
      // Note: EventBus is not re-registered after reset because Hono's router
      // cannot be modified after it's built. Route-level authentication events
      // will not work after reset. This is acceptable for test scenarios where
      // reset is primarily used, but not for production use.
    },
    close() {
      // A delay in flight holds its connection open, and `server.close()` waits for it.
      cancelPendingDelays(store);
      // A webhook retry waiting out its backoff holds a timer that would outlive the server, and a
      // request the server is still finishing could start a new delivery: stop them for good.
      eventBus?.stopDeliveries();
      eventBus?.clearDeadLetterQueue();
      return closeServers();
    },
    addErrorHook(hook: ErrorHookInput): ErrorHook {
      return addErrorHook(store, hook);
    },
    removeErrorHook(id: string): boolean {
      return removeErrorHook(store, id);
    },
    listErrorHooks(): ErrorHook[] {
      return getErrorHooks(store);
    },
    getDeadLetterQueue() {
      return (eventBus?.getDeadLetterQueue() ?? []).map(({ endpoint, event, error }) => ({
        endpointId: endpoint.id,
        endpointUrl: endpoint.endpoint_url,
        eventId: event.id,
        event: event.event,
        error: error.message,
      }));
    },
    clearDeadLetterQueue() {
      eventBus?.clearDeadLetterQueue();
    },
  };
}

/** `setTimeout` fires at once for a delay above this value, so a longer backoff would not wait at all. */
const MAX_TIMER_MS = 2_147_483_647;

/** Fail at startup on a retry setting the bus could not honour, rather than at the first failed delivery. */
function validateWebhookRetryConfig(config: EmulatorOptions['webhookRetryConfig']): void {
  if (!config) return;
  const { maxRetries, initialDelayMs, maxDelayMs, backoffMultiplier } = config;
  if (maxRetries !== undefined && (!Number.isSafeInteger(maxRetries) || maxRetries < 0)) {
    throw new RangeError('webhookRetryConfig.maxRetries must be a non-negative integer');
  }
  for (const [name, value] of [
    ['initialDelayMs', initialDelayMs],
    ['maxDelayMs', maxDelayMs],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMER_MS)) {
      throw new RangeError(`webhookRetryConfig.${name} must be an integer from 0 to ${MAX_TIMER_MS}`);
    }
  }
  if (backoffMultiplier !== undefined && (!Number.isFinite(backoffMultiplier) || backoffMultiplier < 1)) {
    throw new RangeError('webhookRetryConfig.backoffMultiplier must be a number of at least 1');
  }
}
