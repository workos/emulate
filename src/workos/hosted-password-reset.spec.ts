/**
 * The hosted password reset pages served under --interactive: the page a `password_reset_url`
 * opens, and the "Forgot password?" page the password step links to.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { createEmulator, type Emulator } from '../index.js';
import { getWorkOSStore } from './store.js';

const NEW_PASSWORD = 'correct horse battery staple';
const OLD_PASSWORD = 'old-secret';
const REDIRECT_URI = 'http://localhost:3000/callback';

describe('Hosted password reset pages', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      interactiveAuth: { password: true },
      seed: {
        users: [
          { email: 'reset-form@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-policy@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-expired@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'reset-api@example.com', password: OLD_PASSWORD, email_verified: true },
          { email: 'forgot@example.com', password: OLD_PASSWORD, email_verified: true },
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
    fetch(`${emulator.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
  const requestReset = async (email: string): Promise<{ password_reset_token: string; password_reset_url: string }> => {
    const res = await api('/user_management/password_reset', { email });
    expect(res.status).toBe(201);
    return res.json() as Promise<{ password_reset_token: string; password_reset_url: string }>;
  };
  /** Sign in on the hosted pages with a password: 302 to the callback on success, 401 on a wrong one. */
  const signIn = (email: string, password: string) =>
    form('/user_management/authorize', { email, password, redirect_uri: REDIRECT_URI, state: 's' });

  describe('the reset page', () => {
    it('renders a new-password form for the link a password reset carries, without an API key', async () => {
      const reset = await requestReset('reset-form@example.com');
      const res = await fetch(reset.password_reset_url);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const html = await res.text();
      expect(html).toContain('Reset your password');
      expect(html).toContain('reset-form@example.com');
      expect(html).toContain('name="new_password"');
      expect(html).toContain(`name="token" value="${reset.password_reset_token}"`);
      expect(html).toContain('action="/user_management/authorize/password_reset"');
    });

    it('sets the password and emits password_reset.succeeded', async () => {
      const reset = await requestReset('reset-form@example.com');
      const before = eventsNamed('password_reset.succeeded').length;

      const res = await form('/user_management/authorize/password_reset', {
        token: reset.password_reset_token,
        new_password: NEW_PASSWORD,
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('Your password has been changed');

      expect(eventsNamed('password_reset.succeeded').length).toBe(before + 1);
      expect((await signIn('reset-form@example.com', OLD_PASSWORD)).status).toBe(401);
      const ok = await signIn('reset-form@example.com', NEW_PASSWORD);
      expect(ok.status).toBe(302);
      expect(ok.headers.get('location')).toContain('code=');

      // Spent: the same link does not work twice.
      const again = await fetch(reset.password_reset_url);
      expect(again.status).toBe(404);
      expect(await again.text()).toContain('not valid');
    });

    it('re-renders the form with the policy failure and keeps the old password', async () => {
      const reset = await requestReset('reset-policy@example.com');
      const res = await form('/user_management/authorize/password_reset', {
        token: reset.password_reset_token,
        new_password: 'password123',
      });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html).toContain('role="alert"');
      expect(html).toContain('name="new_password"');
      expect((await signIn('reset-policy@example.com', OLD_PASSWORD)).status).toBe(302);
    });

    it('says an unknown token is not valid, on the page and on submit', async () => {
      const page = await fetch(`${emulator.url}/user_management/password_reset/confirm?token=nope`);
      expect(page.status).toBe(404);
      expect(await page.text()).not.toContain('name="new_password"');

      const submit = await form('/user_management/authorize/password_reset', {
        token: 'nope',
        new_password: NEW_PASSWORD,
      });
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

      const submit = await form('/user_management/authorize/password_reset', {
        token: reset.password_reset_token,
        new_password: NEW_PASSWORD,
      });
      expect(submit.status).toBe(400);
      expect(await submit.text()).toContain('expired');
      expect((await signIn('reset-expired@example.com', OLD_PASSWORD)).status).toBe(302);
    });

    it('leaves the JSON confirm endpoint as it was: it still needs an API key and answers JSON', async () => {
      const reset = await requestReset('reset-api@example.com');
      const anonymous = await fetch(`${emulator.url}/user_management/password_reset/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: reset.password_reset_token, new_password: NEW_PASSWORD }),
      });
      expect(anonymous.status).toBe(401);
      // A form body does not make it public either.
      const anonymousForm = await form('/user_management/password_reset/confirm', {
        token: reset.password_reset_token,
        new_password: NEW_PASSWORD,
      });
      expect(anonymousForm.status).toBe(401);

      const res = await api('/user_management/password_reset/confirm', {
        token: reset.password_reset_token,
        new_password: NEW_PASSWORD,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(((await res.json()) as { user: { email: string } }).user.email).toBe('reset-api@example.com');
    });
  });

  describe('Forgot password?', () => {
    it('is linked from the password step, with the address and the authorize parameters', async () => {
      const res = await form('/user_management/authorize', {
        email: 'forgot@example.com',
        redirect_uri: REDIRECT_URI,
        state: 's1',
      });
      const html = await res.text();
      const href = html.match(/href="(\/user_management\/authorize\/forgot_password\?[^"]*)"/)?.[1];
      expect(href).toBeDefined();
      const params = new URLSearchParams(href!.split('?')[1].replace(/&amp;/g, '&'));
      expect(params.get('login_hint')).toBe('forgot@example.com');
      expect(params.get('redirect_uri')).toBe(REDIRECT_URI);
      expect(params.get('state')).toBe('s1');

      const page = await fetch(`${emulator.url}${href!.replace(/&amp;/g, '&')}`);
      expect(page.status).toBe(200);
      const pageHtml = await page.text();
      expect(pageHtml).toContain('value="forgot@example.com"');
      expect(pageHtml).toContain('name="state" value="s1"');
      expect(pageHtml).toContain('Back to sign in');
    });

    it('creates a reset as the API does, emitting password_reset.created', async () => {
      const before = eventsNamed('password_reset.created').length;
      const resets = ws().passwordResets.all().length;

      const res = await form('/user_management/authorize/forgot_password', {
        email: 'forgot@example.com',
        redirect_uri: REDIRECT_URI,
        state: 's1',
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Check your email');
      expect(html).toMatch(/href="\/user_management\/authorize\?[^"]*login_hint=forgot%40example.com/);

      expect(ws().passwordResets.all().length).toBe(resets + 1);
      const created = eventsNamed('password_reset.created');
      expect(created.length).toBe(before + 1);
      const data = created.at(-1)!.data as { email: string; password_reset_url: string };
      expect(data.email).toBe('forgot@example.com');
      expect(data.password_reset_url).toStartWith(`${emulator.url}/user_management/password_reset/confirm?token=`);
    });

    it('answers an unknown address with the same page, creating nothing', async () => {
      const known = await (
        await form('/user_management/authorize/forgot_password', { email: 'forgot@example.com' })
      ).text();
      const before = eventsNamed('password_reset.created').length;
      const resets = ws().passwordResets.all().length;

      const res = await form('/user_management/authorize/forgot_password', { email: 'nobody@example.com' });
      expect(res.status).toBe(200);
      const unknown = await res.text();
      expect(unknown.replaceAll('nobody@example.com', 'X')).toBe(known.replaceAll('forgot@example.com', 'X'));

      expect(ws().passwordResets.all().length).toBe(resets);
      expect(eventsNamed('password_reset.created').length).toBe(before);
    });
  });
});

describe('Hosted password reset pages outside interactive mode', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({ port: 0, seed: { users: [{ email: 'plain@example.com' }] } });
  });

  afterAll(async () => {
    await emulator.close();
  });

  it('serves no reset page and no forgot-password page', async () => {
    const reset = await fetch(`${emulator.url}/user_management/password_reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify({ email: 'plain@example.com' }),
    });
    const { password_reset_url } = (await reset.json()) as { password_reset_url: string };

    const page = await fetch(password_reset_url);
    expect(page.status).toBe(404);
    expect(page.headers.get('content-type')).toContain('application/json');

    const forgot = await fetch(`${emulator.url}/user_management/authorize/forgot_password`);
    expect(forgot.status).toBe(404);
    const forgotPost = await fetch(`${emulator.url}/user_management/authorize/forgot_password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: 'plain@example.com' }),
    });
    expect(forgotPost.status).toBe(404);
  });
});
