/**
 * The hosted password reset pages served under --interactive: the page a `password_reset_url`
 * opens, and the "Reset password" page the password step links to. Labels, field names, messages
 * and redirects follow hosted AuthKit, so one browser test can drive either.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { createEmulator, type Emulator } from '../index.js';
import { getWorkOSStore } from './store.js';
import { createConnectAuthorizeRequest, type ConnectAuthorizeRequest } from './connect-authorize-request.js';
import { STORE_KEY_PREFIXES } from './constants.js';

const NEW_PASSWORD = 'correct horse battery staple';
const OLD_PASSWORD = 'old-secret';
const REDIRECT_URI = 'http://localhost:3000/callback';
const EMAIL_SENT = 'You\u2019ll receive a password reset email if you have an account.';
const PASSWORD_UPDATED = 'Your password has been updated. You can now sign in.';

/** Undo the HTML escaping the pages apply to attribute values. */
const unescape = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** The hidden fields of a rendered form, as a browser would submit them. */
const hiddenFields = (html: string): Record<string, string> =>
  Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map((m) => [
      unescape(m[1]),
      unescape(m[2]),
    ]),
  );

describe('Hosted password reset pages', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      interactiveAuth: { password: true },
      seed: {
        users: [
          { email: 'reset-form@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-mismatch@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-policy@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-expired@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-api@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'forgot@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-cleanup@example.com' },
          { email: 'journey@example.com', password: OLD_PASSWORD, email_verified: true },
        ],
      },
    });
  });

  afterAll(async () => {
    await emulator.close();
  });

  const ws = () => getWorkOSStore(emulator.store);
  const eventsNamed = (name: string) =>
    ws()
      .events.all()
      .filter((e) => e.event === name);
  const api = (path: string, body: unknown) =>
    fetch(`${emulator.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify(body),
    });
  const form = (path: string, fields: Record<string, string>) =>
    fetch(new URL(path, emulator.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
  const get = (path: string) => fetch(new URL(path, emulator.url), { redirect: 'manual' });
  /** The URL a 302 points at, resolved against the emulator. */
  const location = (res: Response) => {
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location') ?? '', emulator.url);
  };
  const requestReset = async (email: string): Promise<{ password_reset_token: string; password_reset_url: string }> => {
    const res = await api('/user_management/password_reset', { email });
    expect(res.status).toBe(201);
    return res.json() as Promise<{ password_reset_token: string; password_reset_url: string }>;
  };
  /** Sign in on the hosted pages with a password: 302 to the callback on success, 401 on a wrong one. */
  const signIn = (email: string, password: string) =>
    form('/user_management/authorize', { email, password, redirect_uri: REDIRECT_URI, state: 's' });
  /** Submit the reset page as a browser would: its hidden token plus the two password fields. */
  const submitReset = (resetToken: string, chosen: string, match = chosen) =>
    form('/user_management/authorize/password_reset', {
      token: resetToken,
      new_password: chosen,
      password_match: match,
    });

  describe('the reset page', () => {
    it('renders the new password twice and a Continue button, without an API key', async () => {
      const reset = await requestReset('reset-form@example.com');
      const res = await fetch(reset.password_reset_url);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const html = await res.text();
      expect(html).toContain('<h1>Reset your password</h1>');
      expect(html).toContain('reset-form@example.com');
      expect(html).toContain('name="new_password"');
      expect(html).toContain('name="password_match"');
      expect(html).toContain('<button type="submit">Continue</button>');
      expect(hiddenFields(html)).toEqual({ token: reset.password_reset_token });
      expect(html).toContain('action="/user_management/authorize/password_reset"');
    });

    it('sets the password, emits password_reset.succeeded and, with no sign-in to return to, shows the notice on its own', async () => {
      const reset = await requestReset('reset-form@example.com');
      const before = eventsNamed('password_reset.succeeded').length;

      const target = location(await submitReset(reset.password_reset_token, NEW_PASSWORD));
      expect(target.pathname).toBe('/user_management/authorize/reset-password');
      expect(target.searchParams.get('message')).toBe('password_updated');
      expect(await (await get(target.href)).text()).toContain(PASSWORD_UPDATED);

      expect(eventsNamed('password_reset.succeeded').length).toBe(before + 1);
      expect((await signIn('reset-form@example.com', OLD_PASSWORD)).status).toBe(401);
      expect(location(await signIn('reset-form@example.com', NEW_PASSWORD)).searchParams.get('code')).toBeTruthy();

      // Spent: the same link does not work twice.
      const again = await fetch(reset.password_reset_url);
      expect(again.status).toBe(404);
      expect(await again.text()).toContain('not valid');
    });

    it('refuses passwords that do not match, without spending the link', async () => {
      const reset = await requestReset('reset-mismatch@example.com');
      const res = await submitReset(reset.password_reset_token, NEW_PASSWORD, `${NEW_PASSWORD}!`);
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain('role="alert"');
      expect(html).toContain('Passwords do not match.');
      expect(html).toContain('name="password_match"');
      expect((await fetch(reset.password_reset_url)).status).toBe(200);
      expect((await signIn('reset-mismatch@example.com', OLD_PASSWORD)).status).toBe(302);
    });

    it('re-renders the form with the policy failure and keeps the old password', async () => {
      const reset = await requestReset('reset-policy@example.com');
      const res = await submitReset(reset.password_reset_token, 'password123');
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain('role="alert"');
      expect(html).toContain('name="new_password"');
      expect((await signIn('reset-policy@example.com', OLD_PASSWORD)).status).toBe(302);
    });

    it('is served at the AuthKit-shaped link and at the path links minted before it used', async () => {
      const reset = await requestReset('reset-form@example.com');
      const link = new URL(reset.password_reset_url);
      expect(link.pathname).toBe('/reset-password');
      expect(link.searchParams.get('token')).toBe(reset.password_reset_token);

      const legacy = await get(`/user_management/password_reset/confirm${link.search}`);
      expect(legacy.status).toBe(200);
      expect(await legacy.text()).toBe(await (await get(`/reset-password${link.search}`)).text());

      // Neither path takes a POST without an API key, so neither spends the token.
      const body = { token: reset.password_reset_token, new_password: NEW_PASSWORD };
      expect((await form('/reset-password', body)).status).toBe(401);
      expect((await form('/user_management/password_reset/confirm', body)).status).toBe(401);
      expect((await fetch(reset.password_reset_url)).status).toBe(200);
    });

    it('says an unknown token is not valid, on the page and on submit', async () => {
      for (const path of ['/reset-password', '/user_management/password_reset/confirm']) {
        const page = await get(`${path}?token=nope`);
        expect(page.status).toBe(404);
        expect(await page.text()).not.toContain('name="new_password"');
      }

      const submit = await submitReset('nope', NEW_PASSWORD);
      expect(submit.status).toBe(404);
      expect(await submit.text()).toContain('not valid');
    });

    it('says an expired token has expired, on the page and on submit, and keeps the old password', async () => {
      const reset = await requestReset('reset-expired@example.com');
      const record = ws()
        .passwordResets.all()
        .find((r) => r.password_reset_token === reset.password_reset_token);
      ws().passwordResets.update(record!.id, { expires_at: new Date(Date.now() - 1000).toISOString() });

      const page = await fetch(reset.password_reset_url);
      expect(page.status).toBe(400);
      expect(await page.text()).toContain('expired');

      const submit = await submitReset(reset.password_reset_token, NEW_PASSWORD);
      expect(submit.status).toBe(400);
      expect(await submit.text()).toContain('expired');
      expect((await signIn('reset-expired@example.com', OLD_PASSWORD)).status).toBe(302);
    });

    it('rejects unknown, used, and expired links before checking the password fields', async () => {
      const used = await requestReset('reset-form@example.com');
      expect((await submitReset(used.password_reset_token, NEW_PASSWORD)).status).toBe(302);
      const expired = await requestReset('reset-expired@example.com');
      const record = ws()
        .passwordResets.all()
        .find((r) => r.password_reset_token === expired.password_reset_token)!;
      ws().passwordResets.update(record.id, { expires_at: new Date(0).toISOString() });

      for (const [token, status, message] of [
        ['nope', 404, 'not valid'],
        [used.password_reset_token, 404, 'already been used'],
        [expired.password_reset_token, 400, 'expired'],
      ] as const) {
        for (const [password, match] of [
          ['', ''],
          [NEW_PASSWORD, 'wrong-match'],
        ]) {
          const response = await submitReset(token, password, match);
          expect(response.status).toBe(status);
          const page = await response.text();
          expect(page).toContain(message);
          expect(page).not.toContain('name="new_password"');
        }
      }
    });

    it('leaves the JSON confirm endpoint as it was: it still needs an API key and answers JSON', async () => {
      const reset = await requestReset('reset-api@example.com');
      const body = { token: reset.password_reset_token, new_password: NEW_PASSWORD };
      const anonymous = await fetch(`${emulator.url}/user_management/password_reset/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(anonymous.status).toBe(401);
      // A form body does not make it public either.
      expect((await form('/user_management/password_reset/confirm', body)).status).toBe(401);

      const res = await api('/user_management/password_reset/confirm', body);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(((await res.json()) as { user: { email: string } }).user.email).toBe('reset-api@example.com');
    });
  });

  describe('Reset password', () => {
    const passwordStep = async (email: string) => {
      const res = await form('/user_management/authorize', { email, redirect_uri: REDIRECT_URI, state: 's1' });
      expect(res.status).toBe(200);
      return res.text();
    };
    const resetLink = (html: string) => {
      const href = html.match(/<a class="switch" href="([^"]*)">Reset password<\/a>/)?.[1];
      expect(href).toBeDefined();
      return unescape(href!);
    };

    it('is a "Reset password" link on the password step, to a page with the email filled in', async () => {
      const href = resetLink(await passwordStep('forgot@example.com'));
      const target = new URL(href, emulator.url);
      expect(target.pathname).toBe('/user_management/authorize/reset-password');
      expect(target.searchParams.get('login_hint')).toBe('forgot@example.com');
      expect(target.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);

      const page = await get(href);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('<h1>Reset your password</h1>');
      expect(html).toContain('name="email" value="forgot@example.com"');
      expect(html).toContain('<button type="submit">Send reset instructions</button>');
      expect(hiddenFields(html)).toEqual({ redirect_uri: REDIRECT_URI, state: 's1' });
    });

    it('creates a reset as the API does and redirects to the sign-in with message=reset_password_email_sent', async () => {
      const before = eventsNamed('password_reset.created').length;
      const resets = ws().passwordResets.all().length;

      const target = location(
        await form('/user_management/authorize/reset-password', {
          email: 'forgot@example.com',
          redirect_uri: REDIRECT_URI,
          state: 's1',
        }),
      );
      expect(target.pathname).toBe('/user_management/authorize');
      expect(target.searchParams.get('message')).toBe('reset_password_email_sent');
      expect(target.searchParams.get('login_hint')).toBe('forgot@example.com');
      expect(target.searchParams.get('state')).toBe('s1');
      expect(await (await get(target.href)).text()).toContain(EMAIL_SENT);

      expect(ws().passwordResets.all().length).toBe(resets + 1);
      const created = eventsNamed('password_reset.created');
      expect(created.length).toBe(before + 1);
      const data = created.at(-1)!.data as { email: string; password_reset_url: string };
      expect(data.email).toBe('forgot@example.com');
      expect(data.password_reset_url).toStartWith(`${emulator.url}/reset-password?token=`);
    });

    it('redirects the same way for an unknown address, creating nothing', async () => {
      const before = eventsNamed('password_reset.created').length;
      const resets = ws().passwordResets.all().length;

      const target = location(
        await form('/user_management/authorize/reset-password', {
          email: 'nobody@example.com',
          redirect_uri: REDIRECT_URI,
          state: 's1',
        }),
      );
      expect(target.pathname).toBe('/user_management/authorize');
      expect(target.searchParams.get('message')).toBe('reset_password_email_sent');
      expect(await (await get(target.href)).text()).toContain(EMAIL_SENT);

      expect(ws().passwordResets.all().length).toBe(resets);
      expect(eventsNamed('password_reset.created').length).toBe(before);
    });

    it('drops hosted reset return paths when abandoned links expire or the user is deleted', async () => {
      const email = 'reset-cleanup@example.com';
      const start = async () => {
        expect(
          (await form('/user_management/authorize/reset-password', { email, redirect_uri: REDIRECT_URI })).status,
        ).toBe(302);
        const reset = ws().passwordResets.all().at(-1)!;
        const key = `${STORE_KEY_PREFIXES.passwordResetSignIn}${reset.id}`;
        expect(emulator.store.getData(key)).toBeDefined();
        return { reset, key };
      };

      const abandoned = await start();
      ws().passwordResets.update(abandoned.reset.id, { expires_at: new Date(0).toISOString() });
      const expired = await start();
      expect(emulator.store.getData(abandoned.key)).toBeUndefined();

      ws().passwordResets.update(expired.reset.id, { expires_at: new Date(0).toISOString() });
      expect((await fetch(expired.reset.password_reset_url)).status).toBe(400);
      expect(emulator.store.getData(expired.key)).toBeUndefined();

      const deleted = await start();
      const response = await fetch(`${emulator.url}/user_management/users/${deleted.reset.user_id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${emulator.apiKey}` },
      });
      expect(response.status).toBe(200);
      expect(ws().passwordResets.get(deleted.reset.id)).toBeUndefined();
      expect(emulator.store.getData(deleted.key)).toBeUndefined();
    });

    it('shows the standalone success notice if the Connect authorization expires before the reset', async () => {
      const email = 'forgot@example.com';
      const request = createConnectAuthorizeRequest(emulator.store, {
        client_id: 'client_reset',
        redirect_uri: REDIRECT_URI,
        state: null,
        code_challenge: null,
        code_challenge_method: null,
        scope: [],
        resource: null,
        nonce: null,
      });
      const sent = location(
        await form('/user_management/authorize/reset-password', { email, connect_request: request }),
      );
      expect(sent.pathname).toBe('/user_management/authorize');
      expect(await (await get(sent.href)).text()).toContain(EMAIL_SENT);

      const key = `${STORE_KEY_PREFIXES.connectAuthorize}${request}`;
      const authorize = emulator.store.getData<ConnectAuthorizeRequest>(key)!;
      emulator.store.setData(key, { ...authorize, expires_at: new Date(0).toISOString() });
      const reset = ws().passwordResets.all().at(-1)!;
      const completed = location(await submitReset(reset.password_reset_token, NEW_PASSWORD));
      expect(completed.pathname).toBe('/user_management/authorize/reset-password');
      expect(completed.search).toBe('?message=password_updated');
      const notice = await get(completed.href);
      expect(notice.status).toBe(200);
      expect(await notice.text()).toContain(PASSWORD_UPDATED);
    });

    it('shows a notice only for the messages it knows', async () => {
      for (const message of ['hello', 'constructor', '__proto__']) {
        const res = await get(`/user_management/authorize?redirect_uri=${REDIRECT_URI}&message=${message}`);
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain('class="notice"');
      }
    });

    it('walks the AuthKit-shaped flow end to end through the HTML', async () => {
      // Password step -> "Reset password"
      const step = await passwordStep('journey@example.com');
      const requestPage = await (await get(resetLink(step))).text();
      expect(requestPage).toContain('<h1>Reset your password</h1>');
      expect(requestPage).toContain('name="email" value="journey@example.com"');
      expect(requestPage).toContain('Send reset instructions');

      // "Send reset instructions" -> the sign-in page with the notice
      const sent = location(
        await form('/user_management/authorize/reset-password', {
          ...hiddenFields(requestPage),
          email: 'journey@example.com',
        }),
      );
      expect(sent.pathname).toBe('/user_management/authorize');
      expect(sent.searchParams.get('message')).toBe('reset_password_email_sent');
      expect(await (await get(sent.href)).text()).toContain(EMAIL_SENT);

      // The link from the password_reset.created webhook
      const created = eventsNamed('password_reset.created').at(-1)!.data as {
        email: string;
        password_reset_url: string;
      };
      expect(created.email).toBe('journey@example.com');
      expect(new URL(created.password_reset_url).pathname).toBe('/reset-password');
      const resetPage = await (await fetch(created.password_reset_url)).text();
      expect(resetPage).toContain('<h1>Reset your password</h1>');

      // New password twice -> Continue -> back to the sign-in it started from
      const updated = location(
        await form('/user_management/authorize/password_reset', {
          ...hiddenFields(resetPage),
          new_password: NEW_PASSWORD,
          password_match: NEW_PASSWORD,
        }),
      );
      expect(updated.pathname).toBe('/user_management/authorize');
      expect(updated.searchParams.get('message')).toBe('password_updated');
      expect(updated.searchParams.get('state')).toBe('s1');
      expect(updated.searchParams.get('login_hint')).toBe('journey@example.com');
      expect(await (await get(updated.href)).text()).toContain(PASSWORD_UPDATED);

      // Sign in with the new password
      expect((await signIn('journey@example.com', OLD_PASSWORD)).status).toBe(401);
      expect(location(await signIn('journey@example.com', NEW_PASSWORD)).searchParams.get('code')).toBeTruthy();
    });
  });
});

describe('Hosted password reset pages for an organization with SSO', () => {
  // With provider=authkit, an organization_id only pre-selects the organization on the hosted
  // flow. Without provider, an organization with an SSO connection sends the authorize endpoint to
  // SSO, so every way back from the reset pages must keep provider.
  const MEMBER = 'member@example.com';
  let emulator: Emulator;
  let orgId: string;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      interactiveAuth: { password: true },
      seed: {
        users: [{ email: MEMBER, password: OLD_PASSWORD, email_verified: true }],
        organizations: [{ name: 'Acme', memberships: [{ email: MEMBER }] }],
        connections: [
          { name: 'Acme SAML', organization: 'Acme', connection_type: 'GenericSAML', domains: ['acme.test'] },
        ],
      },
    });
    orgId = getWorkOSStore(emulator.store).organizations.findOneBy('name', 'Acme')!.id;
  });

  afterAll(async () => {
    await emulator.close();
  });

  const get = (path: string) => fetch(new URL(path, emulator.url), { redirect: 'manual' });
  const post = (path: string, fields: Record<string, string>) =>
    fetch(new URL(path, emulator.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
  const actionOf = (html: string) => unescape(html.match(/<form method="POST" action="([^"]*)">/)?.[1] ?? '');
  const redirectTo = (res: Response) => {
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location') ?? '', emulator.url);
  };
  /** The authorize endpoint shows the hosted sign-in page, and does not send the browser to SSO. */
  const expectHostedSignIn = async (target: URL) => {
    expect(target.pathname).toBe('/user_management/authorize');
    expect(target.searchParams.get('provider')).toBe('authkit');
    expect(target.searchParams.get('organization_id')).toBe(orgId);
    const res = await get(`${target.pathname}${target.search}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('name="provider" value="authkit"');
  };

  it('sends the authorize endpoint to SSO without provider', async () => {
    const res = await get(`/user_management/authorize?redirect_uri=${REDIRECT_URI}&organization_id=${orgId}`);
    expect(redirectTo(res).pathname).toBe('/sso/authorize');
  });

  it('keeps provider=authkit from the sign-in through both reset steps and back', async () => {
    const authorize = `/user_management/authorize?${new URLSearchParams({
      provider: 'authkit',
      organization_id: orgId,
      redirect_uri: REDIRECT_URI,
      state: 's1',
    })}`;
    const emailPage = await (await get(authorize)).text();
    expect(hiddenFields(emailPage)).toMatchObject({ provider: 'authkit', organization_id: orgId });

    const passwordStep = await (await post(actionOf(emailPage), { ...hiddenFields(emailPage), email: MEMBER })).text();
    const resetHref = unescape(passwordStep.match(/<a class="switch" href="([^"]*)">Reset password<\/a>/)?.[1] ?? '');
    expect(new URL(resetHref, emulator.url).searchParams.get('provider')).toBe('authkit');

    const requestPage = await (await get(resetHref)).text();
    expect(hiddenFields(requestPage)).toMatchObject({ provider: 'authkit', organization_id: orgId });
    const back = unescape(requestPage.match(/<a class="switch" href="([^"]*)">Back to sign in<\/a>/)?.[1] ?? '');
    await expectHostedSignIn(new URL(back, emulator.url));

    const sent = redirectTo(await post(actionOf(requestPage), { ...hiddenFields(requestPage), email: MEMBER }));
    expect(sent.searchParams.get('message')).toBe('reset_password_email_sent');
    await expectHostedSignIn(sent);

    const created = getWorkOSStore(emulator.store)
      .events.all()
      .filter((e) => e.event === 'password_reset.created')
      .at(-1)!.data as { password_reset_url: string };
    const resetPage = await (await fetch(created.password_reset_url)).text();
    const updated = redirectTo(
      await post(actionOf(resetPage), {
        ...hiddenFields(resetPage),
        new_password: NEW_PASSWORD,
        password_match: NEW_PASSWORD,
      }),
    );
    expect(updated.searchParams.get('message')).toBe('password_updated');
    await expectHostedSignIn(updated);
  });
});

describe('Hosted password reset pages behind a public URL with a path', () => {
  // A proxy serves the emulator at https://example.test/workos and strips /workos before it
  // forwards, so every path a browser is sent to must carry the prefix, and the emulator gets it
  // without one.
  const PREFIX = '/workos';
  const PUBLIC = `https://example.test${PREFIX}`;
  const SSO_ORG = 'org_01PREFIXSSO';
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      publicUrl: PUBLIC,
      interactiveAuth: { password: true },
      seed: {
        users: [
          { email: 'prefixed@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'unverified@example.com', password: OLD_PASSWORD, email_verified: false },
          { email: 'two-orgs@example.com', password: OLD_PASSWORD, email_verified: true },
        ],
        organizations: [
          { name: 'One', memberships: [{ email: 'two-orgs@example.com' }] },
          { name: 'Two', memberships: [{ email: 'two-orgs@example.com' }] },
          {
            id: SSO_ORG,
            name: 'Sso',
            domains: [{ domain: 'sso.test', state: 'verified' }],
            require_sso: true,
            domain_policy: ['sso.test'],
          },
        ],
        connections: [{ name: 'Sso SAML', organization: 'Sso', connection_type: 'GenericSAML' }],
      },
    });
  });

  afterAll(async () => {
    await emulator.close();
  });

  /** What the proxy forwards for a path the browser asks for: the path without the prefix. */
  const viaProxy = (browserPath: string) => {
    expect(browserPath).toStartWith(`${PREFIX}/`);
    return new URL(browserPath.slice(PREFIX.length), emulator.url);
  };
  const actionOf = (html: string) => unescape(html.match(/<form method="POST" action="([^"]*)">/)?.[1] ?? '');
  const linkOf = (html: string, label: string) =>
    unescape(html.match(new RegExp(`<a class="switch" href="([^"]*)">${label}</a>`))?.[1] ?? '');
  const post = (browserPath: string, fields: Record<string, string>) =>
    fetch(viaProxy(browserPath), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
  const redirectTo = (res: Response) => {
    expect(res.status).toBe(302);
    return res.headers.get('location') ?? '';
  };

  it('keeps the prefix on the hosted SSO sign-in form', async () => {
    const query = new URLSearchParams({ client_id: 'client_prefixed', redirect_uri: REDIRECT_URI });
    const response = await fetch(viaProxy(`${PREFIX}/sso/authorize?${query}`));
    expect(response.status).toBe(200);
    expect(actionOf(await response.text())).toBe(`${PREFIX}/sso/authorize`);
  });

  it('keeps the prefix on the two redirects to SSO', async () => {
    // An organization_id that has an SSO connection starts SSO.
    const query = new URLSearchParams({ redirect_uri: REDIRECT_URI, organization_id: SSO_ORG });
    const selected = await fetch(viaProxy(`${PREFIX}/user_management/authorize?${query}`), { redirect: 'manual' });
    expect(redirectTo(selected)).toStartWith(`${PREFIX}/sso/authorize?`);

    // A domain policy that requires SSO sends the email there.
    const policy = await post(`${PREFIX}/user_management/authorize`, {
      email: 'anyone@sso.test',
      redirect_uri: REDIRECT_URI,
    });
    expect(redirectTo(policy)).toStartWith(`${PREFIX}/sso/authorize?`);
  });

  it('keeps the prefix on the verification code page and the organization page', async () => {
    const codePage = await (
      await post(`${PREFIX}/user_management/authorize`, {
        email: 'unverified@example.com',
        password: OLD_PASSWORD,
        redirect_uri: REDIRECT_URI,
      })
    ).text();
    expect(codePage).toContain('Verify your email');
    expect(actionOf(codePage)).toBe(`${PREFIX}/user_management/authorize`);

    const organizationPage = await (
      await post(`${PREFIX}/user_management/authorize`, {
        email: 'two-orgs@example.com',
        password: OLD_PASSWORD,
        redirect_uri: REDIRECT_URI,
      })
    ).text();
    expect(organizationPage).toContain('Select an organization');
    expect(actionOf(organizationPage)).toBe(`${PREFIX}/user_management/authorize`);
  });

  it('keeps the prefix from sign-in through reset and back to a successful sign-in', async () => {
    const email = 'prefixed@example.com';
    const authorize = `${PREFIX}/user_management/authorize?${new URLSearchParams({
      redirect_uri: REDIRECT_URI,
      state: 's1',
    })}`;
    const signIn = await (await fetch(viaProxy(authorize))).text();
    const step = await post(actionOf(signIn), { ...hiddenFields(signIn), email });
    const passwordPage = await step.text();
    expect(actionOf(passwordPage)).toBe(`${PREFIX}/user_management/authorize`);
    expect(linkOf(passwordPage, 'Use a different account')).toBe(authorize);
    const requestHref = linkOf(passwordPage, 'Reset password');
    expect(requestHref).toStartWith(`${PREFIX}/user_management/authorize/reset-password?`);

    const requestPage = await (await fetch(viaProxy(requestHref))).text();
    expect(actionOf(requestPage)).toBe(`${PREFIX}/user_management/authorize/reset-password`);
    expect(linkOf(requestPage, 'Back to sign in')).toStartWith(`${PREFIX}/user_management/authorize?`);

    // An empty submit re-renders the page with the same prefixed form.
    const empty = await post(actionOf(requestPage), { ...hiddenFields(requestPage), email: '' });
    expect(empty.status).toBe(400);
    const emptyPage = await empty.text();
    expect(actionOf(emptyPage)).toBe(`${PREFIX}/user_management/authorize/reset-password`);
    expect(linkOf(emptyPage, 'Back to sign in')).toStartWith(`${PREFIX}/user_management/authorize?`);

    const sent = redirectTo(await post(actionOf(requestPage), { ...hiddenFields(requestPage), email }));
    expect(sent).toStartWith(`${PREFIX}/user_management/authorize?`);
    expect(await (await fetch(viaProxy(sent))).text()).toContain(EMAIL_SENT);

    // The link in the email opens under the prefix too, and its form posts there.
    const created = getWorkOSStore(emulator.store)
      .events.all()
      .filter((e) => e.event === 'password_reset.created')
      .at(-1)!.data as { password_reset_url: string };
    expect(created.password_reset_url).toStartWith(`${PUBLIC}/reset-password?token=`);
    const resetUrl = new URL(created.password_reset_url);
    const resetPage = await (await fetch(viaProxy(`${resetUrl.pathname}${resetUrl.search}`))).text();
    expect(actionOf(resetPage)).toBe(`${PREFIX}/user_management/authorize/password_reset`);

    // A mismatch re-renders the page with the same prefixed form.
    const retry = await post(actionOf(resetPage), {
      ...hiddenFields(resetPage),
      new_password: NEW_PASSWORD,
      password_match: 'something else',
    });
    expect(retry.status).toBe(400);
    expect(actionOf(await retry.text())).toBe(`${PREFIX}/user_management/authorize/password_reset`);

    const updated = redirectTo(
      await post(actionOf(resetPage), {
        ...hiddenFields(resetPage),
        new_password: NEW_PASSWORD,
        password_match: NEW_PASSWORD,
      }),
    );
    expect(updated).toStartWith(`${PREFIX}/user_management/authorize?`);
    const completed = await (await fetch(viaProxy(updated))).text();
    expect(completed).toContain(PASSWORD_UPDATED);
    const newPasswordStep = await post(actionOf(completed), { ...hiddenFields(completed), email });
    const newPasswordPage = await newPasswordStep.text();
    const callback = new URL(
      redirectTo(await post(actionOf(newPasswordPage), { ...hiddenFields(newPasswordPage), password: NEW_PASSWORD })),
    );
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
    expect(callback.searchParams.get('state')).toBe('s1');
    expect(callback.searchParams.get('code')).toBeTruthy();
  });

  it('keeps the prefix when there is no sign-in to return to', async () => {
    const res = await fetch(`${emulator.url}/user_management/password_reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify({ email: 'prefixed@example.com' }),
    });
    const { password_reset_token } = (await res.json()) as { password_reset_token: string };
    const updated = redirectTo(
      await post(`${PREFIX}/user_management/authorize/password_reset`, {
        token: password_reset_token,
        new_password: NEW_PASSWORD,
        password_match: NEW_PASSWORD,
      }),
    );
    expect(updated).toBe(`${PREFIX}/user_management/authorize/reset-password?message=password_updated`);
    expect((await fetch(viaProxy(updated))).status).toBe(200);
  });
});

it('still emits password_reset.succeeded after emulator.reset()', async () => {
  const email = 'reset-after-clearing@example.com';
  const emulator = await createEmulator({
    port: 0,
    interactiveAuth: true,
    seed: { users: [{ email }] },
  });
  try {
    emulator.reset();
    const request = await fetch(`${emulator.url}/user_management/authorize/reset-password`, {
      method: 'POST',
      body: new URLSearchParams({ email }),
      redirect: 'manual',
    });
    expect(request.status).toBe(302);
    const ws = getWorkOSStore(emulator.store);
    const reset = ws.passwordResets.all()[0];
    const confirm = await fetch(`${emulator.url}/user_management/authorize/password_reset`, {
      method: 'POST',
      body: new URLSearchParams({
        token: reset.password_reset_token,
        new_password: NEW_PASSWORD,
        password_match: NEW_PASSWORD,
      }),
      redirect: 'manual',
    });
    expect(confirm.status).toBe(302);
    expect(
      ws.events
        .all()
        .filter((event) => event.event.startsWith('password_reset.'))
        .map((event) => event.event),
    ).toEqual(['password_reset.created', 'password_reset.succeeded']);
  } finally {
    await emulator.close();
  }
});

describe('Hosted password reset pages outside interactive mode', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({ port: 0, seed: { users: [{ email: 'plain@example.com' }] } });
  });

  afterAll(async () => {
    await emulator.close();
  });

  it('serves no reset page and no reset-password page', async () => {
    const reset = await fetch(`${emulator.url}/user_management/password_reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify({ email: 'plain@example.com' }),
    });
    const { password_reset_url } = (await reset.json()) as { password_reset_url: string };

    const page = await fetch(password_reset_url);
    expect(page.status).toBe(404);
    expect(page.headers.get('content-type')).toContain('application/json');
    const legacy = await fetch(
      `${emulator.url}/user_management/password_reset/confirm${new URL(password_reset_url).search}`,
    );
    expect(legacy.status).toBe(401);
    expect(legacy.headers.get('content-type')).toContain('application/json');

    expect((await fetch(`${emulator.url}/user_management/authorize/reset-password`)).status).toBe(404);
    const post = await fetch(`${emulator.url}/user_management/authorize/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'plain@example.com' }),
    });
    expect(post.status).toBe(404);
  });
});
