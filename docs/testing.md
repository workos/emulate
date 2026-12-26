# Testing with the emulator

Driving the emulator from a test suite: starting it from Node, pointing other languages' SDKs at
it, receiving webhooks, forcing failures with error hooks, and serving a real login page for
browser tests.

## Programmatic API (Node.js)

```ts
import { createEmulator } from '@workos/emulate';

const emulator = await createEmulator({
  port: 0,
  seed: {
    users: [{ email: 'test@example.com', password: 'secret' }],
  },
});

const res = await fetch(`${emulator.url}/user_management/users`, {
  headers: { Authorization: `Bearer ${emulator.apiKey}` },
});

emulator.reset();
await emulator.close();
```

The emulator's request budget defaults to 1,000 per API key in each 60-second window. Larger
integration suites that share an API key can set `requestsPerMinute` to a positive safe integer,
for example `createEmulator({ port: 0, requestsPerMinute: 10_000 })`. The full configured budget is
accepted, so a budget of 1 allows one request before HTTP 429 responses with `Retry-After`. The
last accepted request has `X-RateLimit-Remaining: 0`; the budget resets 60 seconds after the first
request in the window. Anonymous requests share a separate budget.

From the CLI, `--requests-per-minute 10000` sets the same budget, and
`WORKOS_EMULATE_REQUESTS_PER_MINUTE=10000` is the environment equivalent, for a compose file or the
Docker image. The flag wins over the environment.

### ⚠️ Important: EventBus Reset Limitation

The `reset()` method clears all data and re-seeds from the original config, but **route-level authentication events will not work after reset**. This is because Hono's router cannot be modified after it's built, so the EventBus cannot be re-registered with the collection hooks.

This limitation is acceptable for test scenarios where `reset()` is primarily used to clean up state between tests, but it means:

- After calling `reset()`, authentication events (`authentication.*_succeeded`, `authentication.*_failed`) will not be emitted
- Resource lifecycle events (user.created, organization.created, etc.) will still work
- If you need authentication events after reset, you must create a new emulator instance

```ts
const emulator = await createEmulator({ port: 0 });

// First run: authentication events work
await fetch(`${emulator.url}/user_management/authenticate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    client_id: 'client_test',
    client_secret: emulator.apiKey,
    grant_type: 'password',
    email: 'test@example.com',
    password: 'secret',
  }),
});
// authentication.password_succeeded webhook is delivered

emulator.reset();

// Second run: authentication events DO NOT work
await fetch(`${emulator.url}/user_management/authenticate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    client_id: 'client_test',
    client_secret: emulator.apiKey,
    grant_type: 'password',
    email: 'test@example.com',
    password: 'secret',
  }),
});
// NO authentication.password_succeeded webhook is delivered

// Solution: create a new emulator instance if you need authentication events
await emulator.close();
const newEmulator = await createEmulator({ port: 0 });
```

## Using from Any Language

The emulator is a plain HTTP server, so any language can use it — just point your WorkOS SDK's base URL at the emulator instead of `https://api.workos.com`.

Start the emulator in the background (or in a separate terminal):

```bash
workos-emulate --port 4100 --seed workos-emulate.config.yaml
```

### Python

```python
import workos

workos.api_key = "sk_test_default"
workos.base_url = "http://localhost:4100"  # ← emulator

# Use the SDK as normal — requests hit the emulator
user = workos.client.user_management.create_user(email="alice@example.com")

# Add an error hook at runtime to test failure handling
import requests

requests.post("http://localhost:4100/_emulate/hooks", json={
    "method": "POST",
    "path": "/user_management/users",
    "status": 422,
    "body": {"message": "Validation failed", "code": "unprocessable_entity"},
})

# Now this call returns a 422 — test your error handling
try:
    workos.client.user_management.create_user(email="bob@example.com")
except Exception as e:
    print(f"Handled error: {e}")
```

### PHP

```php
use WorkOS\WorkOS;

$workos = new WorkOS(
    apiKey: 'sk_test_default',
    baseUrl: 'http://localhost:4100', // ← emulator
);

// Use the SDK as normal
$user = $workos->userManagement()->createUser(email: 'alice@example.com');

// Add an error hook at runtime
$ch = curl_init('http://localhost:4100/_emulate/hooks');
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_HTTPHEADER => ['Content-Type: application/json'],
    CURLOPT_POSTFIELDS => json_encode([
        'method' => 'POST',
        'path' => '/user_management/users',
        'status' => 500,
    ]),
    CURLOPT_RETURNTRANSFER => true,
]);
curl_exec($ch);
curl_close($ch);

// Now user creation returns a 500 — test your error handling
try {
    $workos->userManagement()->createUser(email: 'bob@example.com');
} catch (\Exception $e) {
    echo "Handled error: " . $e->getMessage();
}
```

The same pattern works for any language with a WorkOS SDK (Ruby, Go, Java, etc.) — override the base URL and use the `/_emulate/hooks` HTTP API to manage error hooks from your test setup.

## Testing Your Login Flow End-to-End

The emulator implements the full [workos.com/docs](https://workos.com/docs) login story: every resource creation and authentication outcome fires a signed webhook, with event names and payload shapes generated from the WorkOS OpenAPI spec. You can run your app's entire login flow — hosted authorize, callback, token exchange, webhook handling — against the emulator without touching the real API.

### 1. Register a webhook endpoint

Seed it (an empty `events` list subscribes to everything):

```yaml
webhookEndpoints:
  - endpoint_url: http://localhost:5005/webhooks
    secret: whsec_test # optional; generated if omitted
    events: []
    status: enabled # optional; `enabled` or `disabled`
```

Pin `secret` when your consumer verifies signatures, so the secret is in its environment before
anything talks to the emulator; a generated one is only discoverable through `GET /webhook_endpoints`.

Or register at runtime:

```bash
curl -X POST http://localhost:4100/webhook_endpoints \
  -H "Authorization: Bearer sk_test_default" \
  -H "Content-Type: application/json" \
  -d '{"endpoint_url":"http://localhost:5005/webhooks","events":["user.created","session.created"]}'
```

The API holds a request to what production holds it to: `endpoint_url` must be an HTTPS URL
(422 `invalid_url`), `events` must name at least one event from the subscribable catalog (422
`invalid_request_parameters`, with an `unknown_event_type` item per bad name), a URL another
endpoint already uses is a 409 `duplicate_endpoint`, and the signing secret is generated — a
`secret` in the body is ignored, as is `enabled`. `PATCH /webhook_endpoints/:id` takes
`endpoint_url`, `events` and `status` (`enabled` or `disabled`) under the same rules. One
deliberate, emulator-only relaxation: a plain `http://` URL is accepted when its host is a
loopback address (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), since a receiver on this
machine is the whole point and rarely has a certificate. Any other `http://` receiver, a pinned
`secret`, and the catch-all empty `events` list are seed-only: the seed is where the emulator
holds state the real API would never let you create.

### 2. Walk the login flow

Point your SDK's base URL at the emulator and follow the AuthKit quickstart exactly as documented:

1. **Create a user** — `POST /user_management/users` → a `user.created` webhook arrives.
2. **Redirect to AuthKit** — send the browser to `GET /user_management/authorize?redirect_uri=...&state=...`. By default the emulator immediately redirects back to your callback with a `code`; with `--interactive` it serves a real login page first.
3. **Exchange the code** — your callback calls `POST /user_management/authenticate` with `grant_type=authorization_code`. You get back the user, `access_token`, and `refresh_token` — and `session.created` plus `authentication.oauth_succeeded` webhooks arrive (`authentication.password_succeeded` instead, when the [interactive password page](#requiring-a-password) checked the login, or the event of the gate that page cleared last).
4. **Other methods work the same way** — password, Magic Auth, email verification, MFA, and SSO logins all emit their spec-named `authentication.*_succeeded` events; failed attempts emit `authentication.*_failed` with an `error: { code, message }` object.

Codes that WorkOS would deliver by email are delivered to you in the webhook payload instead: `magic_auth.created` carries the Magic Auth `code`, `password_reset.created` carries the reset `password_reset_token` (and the `password_reset_url` built around it), and `email_verification.created` carries the verification `code`. Your test can drive the whole flow from webhooks alone — see `src/e2e.spec.ts` for a complete worked example.

### 3. Verify signatures

Webhooks are signed exactly like production WorkOS: `WorkOS-Signature: t=<timestamp>, v1=<hmac>` where the HMAC-SHA256 is computed over `"{timestamp}.{body}"` with the endpoint's secret. The official SDKs' `webhooks.constructEvent` verifies them unchanged.

### Emitted events

Authentication events carry the spec payload `{ type, status, user_id, email, ip_address, user_agent }` (plus `error` on failures and `sso` details on SSO events).

| Trigger                                | Events                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Login success (per method)             | `authentication.{oauth,password,magic_auth,email_verification,mfa,sso}_succeeded`                                                                                  |
| Login failure (bad/expired credential) | `authentication.{oauth,password,magic_auth,email_verification,mfa,sso}_failed`                                                                                     |
| Sessions                               | `session.created`, `session.revoked`                                                                                                                               |
| Users                                  | `user.created`, `user.updated`, `user.deleted`                                                                                                                     |
| Login-flow resources                   | `magic_auth.created`, `email_verification.created`, `password_reset.created`, `password_reset.succeeded`                                                           |
| Organizations & domains                | `organization.*`, `organization_domain.{created,updated,deleted}` (`verified` only through the store, see [Organization domains](seeding.md#organization-domains)) |
| Memberships & invitations              | `organization_membership.*`, `invitation.{created,accepted,revoked,resent}`                                                                                        |
| Connections                            | `connection.activated`, `connection.deactivated`, `connection.deleted`                                                                                             |
| Directory Sync                         | `dsync.activated`, `dsync.deleted`, `dsync.user.*`, `dsync.group.*`                                                                                                |
| Roles & permissions                    | `role.*`, `organization_role.*`, `permission.*`                                                                                                                    |
| API keys & feature flags               | `api_key.{created,updated,revoked}`, `flag.{created,updated,deleted}`                                                                                              |

Environment role events contain the event catalog fields, not the REST Role:

| Event                          | `data` fields                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| `role.created`, `role.updated` | `object`, `slug`, `resource_type_slug`, `permissions`, `created_at`, `updated_at`     |
| `role.deleted`                 | `object`, `slug`, `resource_type_slug`, `created_at`, `updated_at` (no `permissions`) |

When a role has no permissions, `permissions` is `[]`. The events do not contain `id`, `name`, `description`, `type`, `organization_id`, `is_default_role` or `priority`, as in production. A handler that reads `data.id`, `data.name` or `data.description` from a `role.*` event receives `undefined`. Use `GET /authorization/roles/:slug` to read these fields. The REST responses from `/authorization/roles` and the `organization_role.*` events stay the same.

The full catalog (including names the emulator never emits, like `authentication.passkey_*` and `vault.*`) lives in `src/workos/generated/events.ts`, generated from the [`@workos/openapi-spec`](https://www.npmjs.com/package/@workos/openapi-spec) package.

All events are also queryable at `GET /events`. The `events` filter is required, as in production — there is no "all events" listing — in any form an SDK sends it (`?events=user.created,user.updated`, repeated `?events=`, or `?events[]=`); a name outside the catalog is a 400 `invalid_events_request`, and so is `range_start` combined with `after`.

### Caveats

- Delivery is fire-and-forget with a 5-second timeout — poll your receiver in tests rather than asserting immediately.
- If the receiver does not return a 2xx response within the timeout, the emulator retries 3 times by default, waiting 1 s, 2 s and 4 s. Production retries with exponential backoff for about three days. To test a receiver that recovers later, set `--webhook-max-retries <n>` and `--webhook-max-retry-delay-ms <ms>`, the environment variables `WORKOS_EMULATE_WEBHOOK_MAX_RETRIES` and `WORKOS_EMULATE_WEBHOOK_MAX_RETRY_DELAY_MS`, or `webhookRetryConfig: { maxRetries, maxDelayMs }` in Node. Use `--webhook-max-retries 0` for a single attempt.
- Deliveries run independently. A pending retry never holds up later events. Both `close()` and `reset()` cancel pending deliveries. After `close()`, no new deliveries start. After `reset()`, new events deliver as before.
- The in-memory dead-letter queue keeps the last 100 deliveries that exhausted their retries. In Node, `emulator.getDeadLetterQueue()` returns a snapshot, oldest first, with `endpointId`, `endpointUrl`, `eventId`, `event` (the event name) and `error` (the last error message). Use `emulator.clearDeadLetterQueue()` to clear it without interrupting deliveries. Both `reset()` and `close()` also clear the queue.
- Resources defined in a seed file record events (visible at `GET /events`) but are not delivered to webhook endpoints from the same seed file — endpoints are registered last, mirroring real WorkOS, where pre-existing data never replays. Register endpoints via the API if you want deliveries for setup data.
- Seeding a directory user into a group emits `dsync.group.user_added`. Removing that membership emits `dsync.group.user_removed`. There is still no HTTP route to mutate a directory; production connects one in the dashboard.

## Error Hooks

Error hooks let you force the emulator to return non-200 responses so you can test how your app handles WorkOS API failures (422, 500, etc.).
A hook can also delay a request. See [Slow responses](#slow-responses).

`@workos/emulate/core` exports the two error classes the emulator itself throws, for hooks that need to
raise a failure rather than describe one: `WorkOSApiError(status, message, code)` renders the plain
`{code, message}` envelope, and `OauthApiError(status, error, description)` the RFC 6749
`{error, error_description}` one used by `/sso/token`, `/oauth2/token` and the OAuth-shaped
`authenticate` grants (see [Authentication failure shapes](behavior.md#authentication-failure-shapes)).

### Seed config

Add `errorHooks` to your config file:

```yaml
errorHooks:
  - method: POST
    path: /user_management/users
    status: 422
    body:
      message: 'Validation failed'
      code: 'unprocessable_entity'
      errors:
        - field: email
          code: invalid
          message: 'must be a valid email'

  - method: GET
    path: /user_management/users
    status: 500

  # Fail the first 3 requests, then let them through
  - method: '*'
    path: /organizations
    status: 503
    count: 3

  # Make the token endpoint slow. The route still answers the request.
  - method: POST
    path: /oauth2/token
    delayMs: 2000
```

| Field     | Required                     | Description                                                                                                       |
| --------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `method`  | yes                          | HTTP method to match (`GET`, `POST`, etc.) or `*` for any                                                         |
| `path`    | yes                          | URL path to match — exact (`/user_management/users`), prefix with wildcard (`/user_management/*`), or `*` for all |
| `status`  | yes, unless `delayMs` is set | HTTP status code to return. A hook with no `status` lets the route answer the request.                            |
| `body`    | no                           | Custom JSON response body (`message`, `code`, `errors`). A sensible default is used when omitted.                 |
| `count`   | no                           | Number of times the hook fires before it auto-removes. Omit for unlimited.                                        |
| `delayMs` | no                           | Time in milliseconds that the emulator waits before the hook answers. See [Slow responses](#slow-responses).      |

### Runtime HTTP API

Manage hooks at runtime without restarting the emulator. These endpoints require no authentication.

```bash
# List all hooks
curl http://localhost:4100/_emulate/hooks

# Add a hook
curl -X POST http://localhost:4100/_emulate/hooks \
  -H "Content-Type: application/json" \
  -d '{"method":"GET","path":"/user_management/users","status":500}'

# Add a delay hook: the next 5 token requests take 2 seconds each
curl -X POST http://localhost:4100/_emulate/hooks \
  -H "Content-Type: application/json" \
  -d '{"method":"POST","path":"/oauth2/token","delayMs":2000,"count":5}'

# Remove a hook by ID
curl -X DELETE http://localhost:4100/_emulate/hooks/hook_abc123
```

A hook that fails validation gets a `400` with the reason in `message`.

### Programmatic API

```ts
const emulator = await createEmulator({ port: 0 });

// Make user creation return a 422
const hook = emulator.addErrorHook({
  method: 'POST',
  path: '/user_management/users',
  status: 422,
  body: { message: 'Email is invalid', code: 'unprocessable_entity' },
});

// Your app code under test handles the error...

// Clean up
emulator.removeErrorHook(hook.id);

// Or list what's active
emulator.listErrorHooks();

// reset() clears all hooks and re-seeds from the original config
emulator.reset();
```

### Slow responses

Set `delayMs` on a hook to make a route slow. Use a slow route to test client timeouts, loading
states and latency alerts. The emulator does not model production latency: the delay is the value
that you set.

```ts
// Each token request takes 2 seconds. Then the route answers as usual.
emulator.addErrorHook({ method: 'POST', path: '/oauth2/token', delayMs: 2000 });

// The first 3 requests fail with a 503 after 1 second.
emulator.addErrorHook({ method: 'GET', path: '/organizations', status: 503, delayMs: 1000, count: 3 });
```

| Condition                                         | Result                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| The hook has `delayMs` and no `status`            | The emulator waits, then the route answers the request              |
| The hook has `delayMs` and `status`               | The emulator waits, then returns the forced response                |
| The client disconnects before the delay ends      | The request does not run                                            |
| `reset()` or `close()` runs before the delay ends | The request does not run, and a connected client gets a `503`       |
| The request fails API key authentication          | The `401` returns with no delay, because hooks run after that check |

- The first hook that matches a request wins. A delay hook that matches first hides a later error
  hook. For a slow failure, set `delayMs` and `status` on one hook.
- A hook uses its `count` when the request arrives, not when the delay ends.
- `delayMs` is a number from `0` to `2147483647`.

### Advanced Error Hook Examples

Error hooks can be used for sophisticated testing scenarios:

#### Testing Retry Logic

```ts
const emulator = await createEmulator({ port: 0 });

// Make the first 3 requests fail, then succeed
emulator.addErrorHook({
  method: 'POST',
  path: '/user_management/users',
  status: 503,
  count: 3, // Auto-remove after 3 uses
});

// Your app's retry logic will handle the failures
for (let i = 0; i < 4; i++) {
  const res = await fetch(`${emulator.url}/user_management/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
    body: JSON.stringify({ email: 'test@example.com' }),
  });
  console.log(`Attempt ${i + 1}:`, res.status);
  // Attempt 1-3: 503, Attempt 4: 201
}
```

#### Conditional Error Responses

```ts
// Simulate validation errors for specific inputs
emulator.addErrorHook({
  method: 'POST',
  path: '/user_management/users',
  status: 422,
  body: {
    message: 'Validation failed',
    code: 'unprocessable_entity',
    errors: [
      { field: 'email', code: 'invalid', message: 'must be a valid email' },
      { field: 'password', code: 'too_short', message: 'must be at least 8 characters' },
    ],
  },
});
```

#### Testing Rate Limiting

```ts
// Simulate rate limiting after 10 requests
let requestCount = 0;
emulator.addErrorHook({
  method: '*',
  path: '/user_management/*',
  status: 429,
  body: {
    message: 'Rate limit exceeded',
    code: 'rate_limit_exceeded',
  },
  count: 1, // Will be managed manually
});

// In your test, manage the hook manually
const checkRateLimit = async () => {
  requestCount++;
  if (requestCount > 10) {
    // Add the rate limit hook
    emulator.addErrorHook({
      method: '*',
      path: '/user_management/*',
      status: 429,
    });
  }
};
```

## Interactive Auth (E2E Browser Testing)

By default, the SSO and AuthKit authorize endpoints auto-redirect with an auth code — great for API-level tests, but agent browsers and E2E test frameworks need an actual login page to interact with.

Pass `--interactive` (CLI) or `interactiveAuth: true` (programmatic) to enable login pages:

```bash
workos-emulate --interactive --seed workos-emulate.config.yaml
```

```ts
const emulator = await createEmulator({
  interactiveAuth: true,
  seed: {
    users: [{ email: 'test@example.com', password: 'secret' }],
    connections: [{ name: 'Test SSO', organization: 'Acme', domains: ['example.com'] }],
    organizations: [{ name: 'Acme' }],
  },
});
```

### What changes

| Endpoint                                                  | Default (auto)                                    | Interactive                                                                                             |
| --------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /sso/authorize`                                      | Immediately redirects to callback with auth code  | Serves an HTML login page with an email field                                                           |
| `GET /user_management/authorize`                          | Immediately redirects to callback with auth code  | Serves an HTML login page with an email field, plus a collapsed list of the accounts the emulator holds |
| The `url` from `POST /data-integrations/{slug}/authorize` | Connects the account and redirects to `return_to` | Serves an **Allow** page first                                                                          |
| `GET /reset-password?token=…` (a `password_reset_url`)    | Not a page                                        | Serves a [reset page](#resetting-a-password)                                                            |

When interactive mode is on:

1. Your app redirects to `/sso/authorize?client_id=...&connection=...&redirect_uri=...` (or `/user_management/authorize?...`)
2. The emulator serves a login page instead of auto-redirecting
3. The browser (or agent) fills in the email field and submits the form
4. With the [password option](#requiring-a-password) on, the user is asked for a password next
5. Under the same option, the gates the `password` grant enforces follow: an unverified mailbox is asked for its emailed code, then an enrolled second factor for its one-time code
6. If the user belongs to more than one organization, the emulator asks which one, as hosted AuthKit does
7. The emulator creates an auth code and redirects back to your app's callback URL

The `login_hint` parameter pre-fills the email field, so agent browsers can skip typing if desired.

### Picking an account

The login page also lists every account the emulator holds, collapsed behind **Pick an account (N)** and ordered by email, so a test does not have to hard-code an address to sign in as one. Each row submits directly. A user created through the API mid-session appears in the list too. Typing an address that was never seeded still works, which is what sign-up flows rely on.

Hosted AuthKit shows only the email field. To match it, pass `--hide-accounts` (CLI, implies `--interactive`), set `WORKOS_EMULATE_HIDE_ACCOUNTS=1`, or pass `interactiveAuth: { hideAccounts: true }` (programmatic). The list is then left off the page, which also keeps the addresses out of reach of everyone who opens it on a shared instance. Typing an address signs in exactly as before.

### Choosing an organization

A user with more than one active membership gets a second page, one row per organization, before any code is minted. This mirrors hosted AuthKit, and it matters because the alternative is the API-level `organization_selection_required` response, which a browser client receives mid-callback and cannot act on.

Skip the page by passing `organization_id` to `/user_management/authorize`; it must be one the user is an active member of, or the request is refused. If the membership behind a code is revoked before the code is redeemed, redemption fails with `invalid_grant` rather than silently signing the user into a different tenant.

```ts
test('multi-organization login', async ({ page }) => {
  await page.goto('http://localhost:3000/login');
  await page.fill('input[name="email"]', 'alice@example.com');
  await page.click('button[type="submit"]');

  // Only shown when the user belongs to several organizations
  await page.click('text=Acme');

  await expect(page).toHaveURL(/dashboard/);
});
```

A client that resolves `organization_selection_required` itself, as one that sends people straight to a social provider must, can leave the question to the exchange instead. Pass `--skip-organization-selection` (CLI, implies `--interactive`), set `WORKOS_EMULATE_SKIP_ORGANIZATION_SELECTION=1`, or pass `interactiveAuth: { skipOrganizationSelection: true }` (programmatic). It is off by default.

| Sign-in, with the option on                         | Result                                                                                                                                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User in several organizations, no `organization_id` | No page. The code carries no organization, and its exchange answers `403 organization_selection_required`; the organization-selection grant finishes the sign-in |
| User in one organization, or none                   | As without the option: the exchange scopes the session to that organization, or to none                                                                          |
| `organization_id` passed                            | As without the option: the code is scoped to it, and one the user is not an active member of is refused                                                          |
| From `/oauth2/authorize` (`connect_request`)        | The page is still served: `/oauth2/token` has no selection step, so a code without an organization would start a session scoped to none                          |

The password page and its gates still run first. The session the selection grant starts then reports `Password`, and the grant emits that method's event, not the last gate's, as when the API's `password` grant and the grant of any gate are followed by the selection grant. Under `--remember-browser`, the browser is linked to that session. Selecting an organization whose `require_sso` policy applies (and that holds an SSO connection) returns `400 sso_required` with its `connection_ids` and leaves the pending token unconsumed, rather than starting a non-SSO session.

### Staying signed in

Hosted AuthKit remembers the browser that signed in. Pass `--remember-browser` (CLI, implies `--interactive`), set `WORKOS_EMULATE_REMEMBER_BROWSER=1`, or pass `interactiveAuth: { rememberBrowser: true }` (programmatic) to do the same. It is off by default, because existing suites expect the login page on every request. The emulator then remembers the browser with an `HttpOnly` cookie on its own host, `wos_emulate_authkit_session`, set on the redirect that carries the code. The exchange of that code links the cookie to the session it starts.

| Next `GET /user_management/authorize` from that browser                              | Result                                                       |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| Each linked session is active and not expired                                        | Redirects with a new code at once; no form, no password step |
| The code was never exchanged, or a linked session was revoked, logged out or expired | Serves the login page                                        |
| `prompt` includes `login`                                                            | Serves the login page                                        |
| The request comes from `/oauth2/authorize` (`connect_request`)                       | Serves the login page                                        |
| `organization_id` names an organization the remembered user is not in                | Serves the login page                                        |

The exchange of a resumed code starts a new session and links it to the cookie too. The browser stays signed in only while each linked session is active, so a logout or a revoke of an earlier session also signs it out. Hosted AuthKit revokes the browser's sign-in together with a session that came from it. With the flag on, `GET /user_management/sessions/logout` also clears the cookie.

A `login_hint`, a `screen_hint` and the other `prompt` values do not stop a resume. The code is for the remembered user, also when `login_hint` names another user. Each page of a `prompt=login` sign-in carries the `prompt`, so a link back to the email page also serves the login page.

The organization page still applies to a resumed sign-in, without a password step after it, unless `--skip-organization-selection` leaves the choice to the exchange. A resumed sign-in reports the method of the sign-in it resumed. A sign-in through `/oauth2/authorize` sets no cookie.

The cookie has a fixed name, and browsers do not separate cookies by port. An app on the same hostname receives the cookie, and two emulators on one hostname in one browser context replace the cookie of each other. The cookie is `Secure` when the [public URL](tokens.md#public-url) is `https`, not when the request is. Each Playwright browser context has its own cookies, so tests do not share a sign-in.

### Requiring a password

The login page asks for an email and nothing else, so a suite signs in as anyone with one form fill. Pass `--interactive-password` (CLI) or `interactiveAuth: { password: true }` (programmatic) to add the step hosted AuthKit puts next: the password, asked after the email and before any organization question.

```bash
workos-emulate --interactive-password --seed workos-emulate.config.yaml
```

```ts
const emulator = await createEmulator({
  interactiveAuth: { password: true },
  seed: { users: [{ email: 'alice@example.com', password: 'correct-horse', email_verified: true }] },
});
```

- The page shows the email read-only above an `input[name="password"]`, with a "Reset password" link to the [reset flow](#resetting-a-password) and a "Use a different account" link back to the email page. Every user gets it, also one without a password, because hosted AuthKit does not reveal whether an account has one. No password matches such a user: any attempt fails as a wrong password does. To sign in a user without a password, give it one in the seed or through `PUT /user_management/users/:id`, or turn the option off.
- A wrong password re-renders the page with an inline error (HTTP 401) and emits `authentication.password_failed` with `invalid_credentials`, the same event the `password` grant emits. Nothing reaches your callback until the password is right.
- Once it is, the code the callback receives remembers how it was earned: the exchange emits `authentication.password_succeeded` rather than `authentication.oauth_succeeded`, and the response carries `"authentication_method": "Password"`.
- The gates the `password` grant enforces apply here too, in the order hosted AuthKit shows them. A user whose `email_verified` is `false` gets a "Verify your email" page for the code that arrives on the `email_verification.created` webhook, and a user with an enrolled factor (`totp: true` in a seed) gets a one-time-code page for a fresh authentication challenge, whose code a test reads from the store as it does to finish the `mfa-totp` grant. Both pages take an `input[name="code"]`. A wrong code re-renders with an inline error (HTTP 401) and emits `authentication.email_verification_failed` or `authentication.mfa_failed`, as the matching grant would; three wrong codes lock the code as they would at the grant (`one_time_code_too_many_attempts` on the event), and the page issues a fresh one, as it does for a code that has expired. The verification page compares the user's latest code, as the grant does, so a code sent since the page sent its own (`email_verification/send`, another login) retires the page's; the code it accepts is redeemed, not dropped.
- When a gate was cleared, the exchange reports what that grant reports: `authentication.email_verification_succeeded` or `authentication.mfa_succeeded` in place of `authentication.password_succeeded`, with the session and `authentication_method` still recording `Password`. Fixtures that should go from the password straight to the callback want `email_verified: true`, as they do for the `password` grant.
- Every page after the password carries a short-lived token rather than the password. Posting an `organization_id`, or a code, without that token lands back on the password page, and posting past an open gate lands back on the gate.
- Plain `--interactive` is unchanged.

```ts
test('password login', async ({ page }) => {
  await page.goto('http://localhost:3000/login');
  await page.fill('input[name="email"]', 'alice@example.com');
  await page.click('button[type="submit"]');

  await page.fill('input[name="password"]', 'correct-horse');
  await page.click('button[type="submit"]');

  await expect(page).toHaveURL(/dashboard/);
});
```

### Resetting a password

Under `--interactive`, the `password_reset_url` a password reset carries opens a page, as the link
in production's email does. The pages use hosted AuthKit's labels, field names, messages and
redirects, so one browser test runs against either:

| Step                                                 | Page                                                                  | What the test sees                                                                                   |
| ---------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Password step (`--interactive-password`)             | The sign-in password page                                             | A "Reset password" link                                                                              |
| `GET /user_management/authorize/reset-password`      | "Reset your password"                                                 | `input[name="email"]` holding the address from the password step, a "Send reset instructions" button |
| Submitting it                                        | Redirect to the sign-in page with `message=reset_password_email_sent` | "You’ll receive a password reset email if you have an account."                                      |
| The `password_reset_url` (`/reset-password?token=…`) | "Reset your password"                                                 | `input[name="new_password"]`, `input[name="password_match"]`, a "Continue" button                    |
| Submitting it                                        | Redirect to the sign-in page with `message=password_updated`          | "Your password has been updated. You can now sign in."                                               |

- Submitting the email creates a reset as `POST /user_management/password_reset` does, so
  `password_reset.created` reaches your webhook with the link. The redirect is the same whether or
  not the address has an account, and nothing is created for an unknown one.
- Submitting the new password sets it as `POST /user_management/password_reset/confirm` does: the
  same 15-minute token, the same password policy, every session revoked, the email verified, and
  `password_reset.succeeded` emitted. Passwords that differ, or that the policy refuses, re-render
  the page with the reason (HTTP 400) and leave the link usable. An unknown, used or expired link
  gets a page saying so (HTTP 404 or 400) and no form.
- The sign-in page after the reset is the one the reset was requested from, with its authorize
  parameters. If the reset came from the API or the original Connect authorization has expired,
  `/user_management/authorize/reset-password?message=password_updated` shows the same message
  on its own.
- The link has hosted AuthKit's shape, `<base>/reset-password?token=…`, at the root as on the
  AuthKit domain. `GET /user_management/password_reset/confirm?token=…`, where links minted by
  earlier versions point, serves the same page; `POST` there is still only the JSON API.
- The form posts to `/user_management/authorize/password_reset`, not to the JSON endpoint, which
  keeps its API key.

Without `--interactive`, none of these pages are served. Behind a proxy, set
[`--public-url`](tokens.md#public-url) so the link points at an address the browser can open.

```ts
test('password reset', async ({ page }) => {
  await page.goto('http://localhost:3000/login');
  await page.fill('input[name="email"]', 'jane@example.com');
  await page.click('button[type="submit"]');
  await page.getByRole('link', { name: 'Reset password' }).click();
  await page.getByRole('button', { name: 'Send reset instructions' }).click();
  await expect(page).toHaveURL(/message=reset_password_email_sent/);

  // The link from the password_reset.created webhook your test captured
  await page.goto(resetUrl);
  await page.fill('input[name="new_password"]', 'correct horse battery staple');
  await page.fill('input[name="password_match"]', 'correct horse battery staple');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/message=password_updated/);
});
```

### E2E example with Playwright

```ts
test('SSO login flow', async ({ page }) => {
  await page.goto('http://localhost:3000/login');
  await page.click('text=Sign in with SSO');

  // Emulator serves the login page
  await page.fill('input[name="email"]', 'alice@example.com');
  await page.click('button[type="submit"]');

  // Redirected back to your app with a valid session
  await expect(page).toHaveURL(/dashboard/);
});
```

This replaces the need for WorkOS's Test Identity Provider — no dashboard login required, works in incognito, works with headless browsers.
