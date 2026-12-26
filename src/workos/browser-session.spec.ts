/**
 * Hosted AuthKit remembers the browser that signed in: the next authorize request from it gets a
 * code without the sign-in form, until the session it started ends.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { createEmulator, type Emulator } from '../index.js';
import { getWorkOSStore } from './store.js';
import { BROWSER_SESSION_COOKIE } from './browser-session.js';
import { STORE_KEY_PREFIXES } from './constants.js';

const CALLBACK = 'http://localhost:3000/callback';
const ADA = 'ada@example.com';
const GRACE = 'grace@example.com';
const PASSWORD = 'correct horse battery staple';

describe('Hosted sign-in browser session', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      interactiveAuth: { password: true, rememberBrowser: true },
      seed: {
        users: [
          { email: ADA, password: PASSWORD, email_verified: true },
          { email: GRACE, password: PASSWORD, email_verified: true },
        ],
        organizations: [
          { name: 'Alpha', memberships: [{ email: ADA }, { email: GRACE }] },
          { name: 'Beta', memberships: [{ email: GRACE }] },
        ],
      },
    });
  });

  afterAll(async () => {
    await emulator.close();
  });

  const authorize = (cookie?: string, query: Record<string, string> = {}) =>
    fetch(
      `${emulator.url}/user_management/authorize?${new URLSearchParams({
        redirect_uri: CALLBACK,
        state: 's1',
        client_id: 'client_test',
        provider: 'authkit',
        ...query,
      })}`,
      { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} },
    );

  /** Signs in on the form and returns the redirect and the cookie the browser keeps. */
  const signIn = async (email: string) => {
    const res = await fetch(`${emulator.url}/user_management/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: CALLBACK,
        state: 's1',
        client_id: 'client_test',
        email,
        password: PASSWORD,
      }),
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    const setCookie = res.headers.get('set-cookie') ?? '';
    return { location: res.headers.get('location') ?? '', setCookie, cookie: setCookie.split(';')[0] };
  };

  const orgId = (name: string) =>
    getWorkOSStore(emulator.store)
      .organizations.all()
      .find((o: { name: string }) => o.name === name)!.id as string;

  /** Signs in a user of two organizations: the form, then the organization page. */
  const signInWithOrganization = async (email: string, organization: string) => {
    const page = await fetch(`${emulator.url}/user_management/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: CALLBACK,
        state: 's1',
        client_id: 'client_test',
        email,
        password: PASSWORD,
      }),
      redirect: 'manual',
    });
    expect(page.status).toBe(200);
    const token = (await page.text()).match(/name="pending_authentication_token" value="([^"]+)"/)?.[1] ?? '';
    const res = await fetch(`${emulator.url}/user_management/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: CALLBACK,
        state: 's1',
        client_id: 'client_test',
        email,
        organization_id: orgId(organization),
        pending_authentication_token: token,
      }),
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    const setCookie = res.headers.get('set-cookie') ?? '';
    return { location: res.headers.get('location') ?? '', cookie: setCookie.split(';')[0] };
  };

  /** Exchanges the code as the app's server does and returns the session it started. */
  const exchange = async (location: string) => {
    const res = await fetch(`${emulator.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: new URL(location).searchParams.get('code'),
        client_id: 'client_test',
        client_secret: emulator.apiKey,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; user: { email: string } };
    const claims = JSON.parse(Buffer.from(body.access_token.split('.')[1], 'base64url').toString());
    const session = getWorkOSStore(emulator.store).sessions.get(claims.sid);
    return { email: body.user.email, sessionId: claims.sid as string, authMethod: session?.auth_method };
  };

  const showsForm = async (res: Response) => {
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('name="email"');
  };

  const revoke = (sessionId: string) =>
    fetch(`${emulator.url}/user_management/sessions/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify({ session_id: sessionId }),
    });

  const logout = (sessionId: string) =>
    fetch(
      `${emulator.url}/user_management/sessions/logout?${new URLSearchParams({ session_id: sessionId, return_to: CALLBACK })}`,
      { redirect: 'manual' },
    );

  /** Signs in, then resumes: one browser with the two sessions that the two exchanges started. */
  const signInAndResume = async () => {
    const { location, cookie } = await signIn(ADA);
    const first = await exchange(location);
    const resumed = await authorize(cookie);
    expect(resumed.status).toBe(302);
    const second = await exchange(resumed.headers.get('location') ?? '');
    expect(second.sessionId).not.toBe(first.sessionId);
    return { cookie, first, second };
  };

  it('sets an HttpOnly cookie on the redirect that carries the code', async () => {
    const { location, setCookie } = await signIn(ADA);
    expect(new URL(location).searchParams.get('code')).toBeTruthy();
    expect(setCookie).toStartWith(`${BROWSER_SESSION_COOKIE}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('SameSite=Lax');
    // The emulator listens on http, so the cookie cannot be Secure.
    expect(setCookie).not.toContain('Secure');
  });

  it('shows the form until the code is exchanged, and skips it once the session is live', async () => {
    const { location, cookie } = await signIn(ADA);
    await showsForm(await authorize(cookie));

    const first = await exchange(location);
    const resumed = await authorize(cookie);
    expect(resumed.status).toBe(302);
    const next = resumed.headers.get('location') ?? '';
    expect(next).toStartWith(CALLBACK);
    expect(new URL(next).searchParams.get('state')).toBe('s1');

    const second = await exchange(next);
    expect(second.email).toBe(ADA);
    expect(second.sessionId).not.toBe(first.sessionId);
    // The resumed sign-in reports how the browser signed in, not a bare OAuth grant.
    expect(second.authMethod).toBe(first.authMethod);
  });

  it('shows the form when the remembered user is not in the requested organization', async () => {
    const { location, cookie } = await signIn(ADA);
    await exchange(location);
    await showsForm(await authorize(cookie, { organization_id: orgId('Beta') }));
    expect((await authorize(cookie, { organization_id: orgId('Alpha') })).status).toBe(302);
  });

  it('keeps a resumed sign-in resumed through the organization page', async () => {
    const { location, cookie } = await signInWithOrganization(GRACE, 'Alpha');
    await exchange(location);

    const page = await authorize(cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain('name="password"');
    const resumed = html.match(/name="resumed_session" value="([^"]+)"/)?.[1] ?? '';
    expect(resumed).toBeTruthy();

    const pick = (withCookie: boolean) =>
      fetch(`${emulator.url}/user_management/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(withCookie ? { Cookie: cookie } : {}),
        },
        body: new URLSearchParams({
          redirect_uri: CALLBACK,
          state: 's1',
          client_id: 'client_test',
          email: GRACE,
          organization_id: orgId('Beta'),
          resumed_session: resumed,
        }),
        redirect: 'manual',
      });

    // The field alone resumes nothing: without the browser's cookie the password is asked for.
    const copied = await pick(false);
    expect(copied.status).toBe(200);
    expect(await copied.text()).toContain('name="password"');

    const picked = await pick(true);
    expect(picked.status).toBe(302);
    expect(await exchange(picked.headers.get('location') ?? '')).toMatchObject({ email: GRACE });
  });

  it('skips the form for a login_hint of another user, and signs in the remembered user', async () => {
    const { location, cookie } = await signIn(ADA);
    await exchange(location);
    expect((await authorize(cookie, { login_hint: ADA })).status).toBe(302);

    // Hosted AuthKit does not read the hint before it resumes: the code is for the signed-in user.
    const hinted = await authorize(cookie, { login_hint: GRACE });
    expect(hinted.status).toBe(302);
    expect(await exchange(hinted.headers.get('location') ?? '')).toMatchObject({ email: ADA });
  });

  it('shows the form when prompt asks for a new login', async () => {
    const { location, cookie } = await signIn(ADA);
    await exchange(location);
    await showsForm(await authorize(cookie, { prompt: 'login' }));
    // `prompt` is a list with spaces between its values: `login` counts at any position.
    await showsForm(await authorize(cookie, { prompt: 'consent login' }));
    expect((await authorize(cookie, { prompt: 'consent' })).status).toBe(302);
  });

  it('keeps prompt=login through each page, so a link back to the email page shows the form', async () => {
    const { location, cookie } = await signIn(ADA);
    await exchange(location);
    const get = (href: string) =>
      fetch(new URL(href, emulator.url), { redirect: 'manual', headers: { Cookie: cookie } });
    const switchLinks = (html: string) =>
      [...html.matchAll(/class="switch" href="([^"]+)"/g)].map((match) => match[1].replaceAll('&amp;', '&'));

    const form = await authorize(cookie, { prompt: 'login' });
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('name="prompt" value="login"');

    // The password page that the email form leads to.
    const passwordPage = await fetch(`${emulator.url}/user_management/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({
        redirect_uri: CALLBACK,
        state: 's1',
        client_id: 'client_test',
        email: GRACE,
        prompt: 'login',
      }),
      redirect: 'manual',
    });
    expect(passwordPage.status).toBe(200);
    const passwordHtml = await passwordPage.text();
    expect(passwordHtml).toContain('name="prompt" value="login"');
    const [resetHref, backHref] = switchLinks(passwordHtml);

    // "Use a different account": without the carried prompt, the signed-in browser gets a code here.
    expect(new URL(backHref, emulator.url).searchParams.get('prompt')).toBe('login');
    await showsForm(await get(backHref));

    // "Reset password", then "Back to sign in" from the page it leads to.
    const resetPage = await get(resetHref);
    expect(resetPage.status).toBe(200);
    const [backToSignIn] = switchLinks(await resetPage.text());
    expect(new URL(backToSignIn, emulator.url).searchParams.get('prompt')).toBe('login');
    await showsForm(await get(backToSignIn));
  });

  it('skips the form for either screen_hint, as the hosted sign-in and sign-up pages do', async () => {
    const { location, cookie } = await signIn(ADA);
    await exchange(location);
    expect((await authorize(cookie, { screen_hint: 'sign-up' })).status).toBe(302);
    expect((await authorize(cookie, { screen_hint: 'sign-in' })).status).toBe(302);
  });

  it('signs the browser out at logout, which also clears the cookie', async () => {
    const { location, cookie } = await signIn(ADA);
    const { sessionId } = await exchange(location);

    const logout = await fetch(
      `${emulator.url}/user_management/sessions/logout?${new URLSearchParams({ session_id: sessionId, return_to: CALLBACK })}`,
      { redirect: 'manual' },
    );
    expect(logout.status).toBe(302);
    expect(logout.headers.get('set-cookie')).toMatch(new RegExp(`^${BROWSER_SESSION_COOKIE}=;.*Max-Age=0`));

    // A browser that kept the cookie anyway is still signed out: its session has ended.
    await showsForm(await authorize(cookie));
  });

  it('signs the browser out when its session is revoked through the API', async () => {
    const { location, cookie } = await signIn(ADA);
    const { sessionId } = await exchange(location);

    const res = await fetch(`${emulator.url}/user_management/sessions/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify({ session_id: sessionId }),
    });
    expect(res.status).toBe(200);

    await showsForm(await authorize(cookie));
  });

  it('stays signed out when a resumed code is exchanged after its session was revoked', async () => {
    const { location, cookie } = await signIn(ADA);
    const { sessionId } = await exchange(location);
    const resumed = await authorize(cookie);
    expect(resumed.status).toBe(302);

    const revoke = await fetch(`${emulator.url}/user_management/sessions/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator.apiKey}` },
      body: JSON.stringify({ session_id: sessionId }),
    });
    expect(revoke.status).toBe(200);

    // The code still works for the app, but the browser is not signed in again.
    await exchange(resumed.headers.get('location') ?? '');
    await showsForm(await authorize(cookie));
  });

  // Hosted AuthKit revokes the browser's own session together with any session that came from it,
  // so the session of the first sign-in ends a resumed browser as much as the newest one does.
  for (const which of ['first', 'second'] as const) {
    it(`signs a resumed browser out when its ${which} session is revoked through the API`, async () => {
      const { cookie, ...sessions } = await signInAndResume();
      expect((await authorize(cookie)).status).toBe(302);

      expect((await revoke(sessions[which].sessionId)).status).toBe(200);
      await showsForm(await authorize(cookie));
    });

    it(`signs a resumed browser out at a logout with its ${which} session`, async () => {
      const { cookie, ...sessions } = await signInAndResume();

      const res = await logout(sessions[which].sessionId);
      expect(res.status).toBe(302);
      expect(res.headers.get('set-cookie')).toMatch(new RegExp(`^${BROWSER_SESSION_COOKIE}=;.*Max-Age=0`));

      // A client that keeps the cookie is signed out too: the stored sign-in ended with the session.
      await showsForm(await authorize(cookie));
    });
  }

  it('keeps one stored entry per live browser session', async () => {
    const entries = () => {
      let count = 0;
      emulator.store.deleteDataByPrefix(STORE_KEY_PREFIXES.browserSession, () => {
        count += 1;
        return false;
      });
      return count;
    };
    const { location, cookie } = await signIn(ADA);
    await exchange(location);
    const before = entries();

    // A resumed sign-in keeps the browser's token rather than adding an entry.
    for (let i = 0; i < 2; i += 1) {
      const resumed = await authorize(cookie);
      expect(resumed.status).toBe(302);
      await exchange(resumed.headers.get('location') ?? '');
    }
    expect(entries()).toBe(before);
  });
});

/**
 * With skipOrganizationSelection, the exchange of a multi-organization code starts no session: the
 * organization-selection grant does. The browser has to be linked to that session, or it would never
 * stay signed in.
 */
describe('Hosted sign-in browser session with the organization choice left to the exchange', () => {
  let emulator: Emulator;

  beforeAll(async () => {
    emulator = await createEmulator({
      port: 0,
      interactiveAuth: { password: true, rememberBrowser: true, skipOrganizationSelection: true },
      seed: {
        users: [{ email: GRACE, password: PASSWORD, email_verified: true }],
        organizations: [
          { name: 'Alpha', memberships: [{ email: GRACE }] },
          { name: 'Beta', memberships: [{ email: GRACE }] },
        ],
      },
    });
  });

  afterAll(async () => {
    await emulator.close();
  });

  const authenticate = (body: Record<string, unknown>) =>
    fetch(`${emulator.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: 'client_test', client_secret: emulator.apiKey, ...body }),
    });

  const exchange = async (res: Response) => {
    const exchanged = await authenticate({
      grant_type: 'authorization_code',
      code: new URL(res.headers.get('location') ?? '').searchParams.get('code'),
    });
    expect(exchanged.status).toBe(403);
    const selection = (await exchanged.json()) as {
      code: string;
      pending_authentication_token: string;
      organizations: Array<{ id: string; name: string }>;
    };
    expect(selection.code).toBe('organization_selection_required');
    return selection;
  };
  /** A sign-in whose exchange left the organization to choose, and the cookie it set. */
  const signInAndDefer = async () => {
    const signIn = await fetch(`${emulator.url}/user_management/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ redirect_uri: CALLBACK, client_id: 'client_test', email: GRACE, password: PASSWORD }),
      redirect: 'manual',
    });
    // Straight to the callback after the password: no organization page.
    expect(signIn.status).toBe(302);
    const cookie = (signIn.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie).toStartWith(`${BROWSER_SESSION_COOKIE}=`);
    const selection = await exchange(signIn);
    return { cookie, selection };
  };
  const select = async (selection: Awaited<ReturnType<typeof exchange>>) => {
    const beta = selection.organizations.find((o) => o.name === 'Beta')!;
    const selected = await authenticate({
      grant_type: 'urn:workos:oauth:grant-type:organization-selection',
      pending_authentication_token: selection.pending_authentication_token,
      organization_id: beta.id,
    });
    expect(selected.status).toBe(200);
    const body = (await selected.json()) as { organization_id: string; authentication_method: string };
    expect(body.organization_id).toBe(beta.id);
    // The password the hosted page checked, carried through the selection step.
    expect(body.authentication_method).toBe('Password');
  };
  const resume = (cookie: string) =>
    fetch(
      `${emulator.url}/user_management/authorize?${new URLSearchParams({ redirect_uri: CALLBACK, client_id: 'client_test' })}`,
      { redirect: 'manual', headers: { Cookie: cookie } },
    );

  it('links the browser to the session the organization-selection grant starts', async () => {
    const { cookie, selection } = await signInAndDefer();
    await select(selection);

    // The browser stays signed in: the next authorize from it skips the form, and its code
    // leaves the organization to the exchange again.
    const resumed = await resume(cookie);
    expect(resumed.status).toBe(302);
    await exchange(resumed);
  });

  it('does not link a sign-in whose organization was chosen after the life of its code', async () => {
    const { cookie, selection } = await signInAndDefer();
    const key = `${STORE_KEY_PREFIXES.browserSession}${cookie.split('=')[1]}`;
    const record = emulator.store.getData<Record<string, unknown>>(key)!;
    emulator.store.setData(key, { ...record, expires_at: new Date(Date.now() - 1000).toISOString() });
    await select(selection);

    const resumed = await resume(cookie);
    expect(resumed.status).toBe(200);
    expect(await resumed.text()).toContain('name="email"');
  });
});

describe('Hosted sign-in browser session when off', () => {
  it('sets no cookie: the auto-redirect signs in without a form to skip', async () => {
    const emulator = await createEmulator({ port: 0, seed: { users: [{ email: ADA }] } });
    try {
      const res = await fetch(
        `${emulator.url}/user_management/authorize?${new URLSearchParams({ redirect_uri: CALLBACK, client_id: 'client_test', provider: 'authkit' })}`,
        { redirect: 'manual' },
      );
      expect(res.status).toBe(302);
      expect(res.headers.get('set-cookie')).toBeNull();
    } finally {
      await emulator.close();
    }
  });

  it('sets no cookie in interactive mode without rememberBrowser, so every request gets the form', async () => {
    const emulator = await createEmulator({
      port: 0,
      interactiveAuth: true,
      seed: { users: [{ email: ADA }] },
    });
    try {
      const res = await fetch(`${emulator.url}/user_management/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ redirect_uri: CALLBACK, client_id: 'client_test', email: ADA }),
        redirect: 'manual',
      });
      expect(res.status).toBe(302);
      expect(res.headers.get('set-cookie')).toBeNull();
    } finally {
      await emulator.close();
    }
  });

  // The logout response is the same as before the flag: there is no cookie to clear.
  for (const [mode, interactiveAuth] of [
    ['by default', undefined],
    ['in interactive mode without rememberBrowser', true],
  ] as const) {
    it(`sets no cookie at logout ${mode}`, async () => {
      const emulator = await createEmulator({
        port: 0,
        interactiveAuth,
        seed: { users: [{ email: ADA, password: PASSWORD, email_verified: true }] },
      });
      try {
        const signedIn = await fetch(`${emulator.url}/user_management/authenticate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'password',
            email: ADA,
            password: PASSWORD,
            client_id: 'client_test',
            client_secret: emulator.apiKey,
          }),
        });
        expect(signedIn.status).toBe(200);
        const { access_token: accessToken } = (await signedIn.json()) as { access_token: string };
        const { sid } = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString());

        const res = await fetch(
          `${emulator.url}/user_management/sessions/logout?${new URLSearchParams({ session_id: sid, return_to: CALLBACK })}`,
          { redirect: 'manual' },
        );
        expect(res.status).toBe(302);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(getWorkOSStore(emulator.store).sessions.get(sid)?.status).not.toBe('active');
      } finally {
        await emulator.close();
      }
    });
  }
});
