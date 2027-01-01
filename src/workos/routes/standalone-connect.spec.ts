import { beforeEach, describe, expect, it } from 'bun:test';
import { createServer } from '../../core/index.js';
import { seedFromConfig, workosPlugin } from '../index.js';
import { getWorkOSStore } from '../store.js';

const baseUrl = 'http://localhost:4100';
const callback = 'http://localhost:3000/callback?existing=1';
const headers = { Authorization: 'Bearer sk_test_default', 'Content-Type': 'application/json' };
const user = { id: 'user_12345', email: 'marcelina.davis@example.com' };
const json = (res: Response) => res.json() as Promise<any>;

function createTestApp() {
  const server = createServer(workosPlugin, {
    port: 0,
    baseUrl,
    apiKeys: { sk_test_default: { environment: 'test' } },
  });
  seedFromConfig(server.store, baseUrl, {
    connectApplications: [
      {
        name: 'Standalone',
        type: 'oauth',
        client_id: 'client_standalone',
        client_secret: 'secret_standalone',
        login_url: 'http://localhost:3000/login?existing=1',
        redirect_uris: [callback],
        scopes: ['profile', 'email'],
        audience: 'https://api.example.test',
      },
    ],
  });
  return server;
}

describe('Standalone Connect', () => {
  let server: ReturnType<typeof createTestApp>;
  let ws: ReturnType<typeof getWorkOSStore>;

  beforeEach(() => {
    server = createTestApp();
    ws = getWorkOSStore(server.store);
  });

  const authorize = (overrides: Record<string, string> = {}) =>
    server.app.request(
      `/oauth2/authorize?${new URLSearchParams({
        client_id: 'client_standalone',
        redirect_uri: callback,
        response_type: 'code',
        state: 'state + /?&=',
        ...overrides,
      })}`,
    );
  const mint = async () => {
    const res = await authorize();
    expect(res.status).toBe(302);
    const login = new URL(res.headers.get('location')!);
    expect(login.origin + login.pathname).toBe('http://localhost:3000/login');
    expect(login.searchParams.get('existing')).toBe('1');
    const id = login.searchParams.get('external_auth_id')!;
    expect(id).toMatch(/^ext_auth_[0-9A-HJKMNP-TV-Z]{26}$/);
    return id;
  };
  const complete = (id: string, input: Record<string, unknown> = user, extra: Record<string, unknown> = {}) =>
    server.app.request('/authkit/oauth2/complete', {
      method: 'POST',
      headers,
      body: JSON.stringify({ external_auth_id: id, user: input, ...extra }),
    });
  const issueCode = async (extra: Record<string, unknown> = {}) => {
    const id = await mint();
    const res = await complete(id, user, extra);
    expect(res.status).toBe(200);
    const { redirect_uri } = await json(res);
    const redirect = await server.app.request(redirect_uri);
    expect(redirect.status).toBe(302);
    return { id, redirect_uri, callbackUrl: new URL(redirect.headers.get('location')!) };
  };
  const exchange = (code: string, overrides: Record<string, string> = {}) =>
    server.app.request('/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'client_standalone',
        client_secret: 'secret_standalone',
        redirect_uri: callback,
        code,
        ...overrides,
      }),
    });

  const claimsFor = async (extra: Record<string, unknown> = {}) => {
    const { callbackUrl } = await issueCode(extra);
    const res = await exchange(callbackUrl.searchParams.get('code')!);
    expect(res.status).toBe(200);
    return server.jwt.verify((await json(res)).access_token);
  };
  const post = async (path: string, body: Record<string, unknown>) =>
    json(await server.app.request(path, { method: 'POST', headers, body: JSON.stringify(body) }));
  /** An active membership in a new organization for the user the completion call signs in. */
  const createMember = async (organizationName: string) => {
    const existing = ws.users.findOneBy('external_id', user.id);
    const member = existing ?? (await post('/user_management/users', { email: user.email, external_id: user.id }));
    const organization = await post('/organizations', { name: organizationName });
    return post('/user_management/organization_memberships', {
      user_id: member.id,
      organization_id: organization.id,
    });
  };

  it('finishes authorize → login → complete → callback → signed access token', async () => {
    const { id, callbackUrl } = await issueCode();
    expect(callbackUrl.origin + callbackUrl.pathname).toBe('http://localhost:3000/callback');
    expect(callbackUrl.searchParams.get('existing')).toBe('1');
    expect(callbackUrl.searchParams.get('state')).toBe('state + /?&=');
    const created = ws.users.findOneBy('external_id', user.id)!;
    expect(created.email).toBe(user.email);
    expect(created.email_verified).toBe(true);
    expect(created.id).not.toBe(user.id);
    expect(ws.events.findBy('event', 'user.created').some((e) => e.data.id === created.id)).toBe(true);
    expect(ws.externalAuthSessions.get(id)?.user_id).toBe(created.id);
    const code = callbackUrl.searchParams.get('code')!;
    const tokenRes = await exchange(code);
    expect(tokenRes.status).toBe(200);
    const token = await json(tokenRes);
    expect(token.token_type).toBe('bearer');
    expect(token.expires_in).toBe(3600);
    expect(token.refresh_token).toBeUndefined();
    expect(token.id_token).toBeUndefined();
    const claims = server.jwt.verify(token.access_token);
    expect(claims.sub).toBe(user.id);
    expect(claims.client_id).toBe('client_standalone');
    expect(claims.sid).toMatch(/^application_consent_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(claims.org_id).toBeUndefined();
    expect(ws.sessions.all()).toHaveLength(0);
    expect(claims.aud).toBe('https://api.example.test');
    expect(claims.iss).toBe(baseUrl);
    expect(claims.scope).toBe('profile email');
    expect(claims.jti).toBeDefined();
    expect(ws.authCodes.findOneBy('code', code)).toBeUndefined();
    const replay = await exchange(code);
    expect(replay.status).toBe(400);
    expect((await json(replay)).error).toBe('invalid_grant');
  });

  it('scopes the token to the organization named at completion', async () => {
    await createMember('Alpha');
    const beta = await createMember('Beta');
    const claims = await claimsFor({ organization_id: beta.organization_id });
    expect(claims.org_id).toBe(beta.organization_id);
  });

  it("falls back to the user's only organization, and to none when there are several", async () => {
    const alpha = await createMember('Alpha');
    expect((await claimsFor()).org_id).toBe(alpha.organization_id);
    await createMember('Beta');
    expect((await claimsFor()).org_id).toBeUndefined();
  });

  it('omits org_id for a user with no organization, whichever one owns the application', async () => {
    const owner = await post('/organizations', { name: 'Partner' });
    const application = ws.connectApplications.findOneBy('client_id', 'client_standalone')!;
    ws.connectApplications.update(application.id, { organization_id: owner.id });
    expect((await claimsFor()).org_id).toBeUndefined();
  });

  it('rejects an organization the user is not an active member of without updating the user', async () => {
    const member = await createMember('Alpha');
    const other = await post('/organizations', { name: 'Other' });
    const id = await mint();
    for (const [organizationId, code] of [
      [other.id, 'invalid_organization_membership'],
      ['org_unknown', 'invalid_organization_id'],
    ]) {
      const res = await complete(id, { ...user, first_name: 'Changed' }, { organization_id: organizationId });
      expect(res.status).toBe(400);
      expect((await json(res)).code).toBe(code);
    }
    expect(ws.users.get(member.user_id)?.first_name).toBeNull();
    expect(ws.externalAuthSessions.get(id)?.completed_at).toBeNull();
    expect((await complete(id, user, { organization_id: member.organization_id })).status).toBe(200);
  });

  it('rejects an organization for a user it would have to create', async () => {
    const organization = await post('/organizations', { name: 'Alpha' });
    const res = await complete(await mint(), user, { organization_id: organization.id });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invalid_organization_membership');
    expect(ws.users.findOneBy('external_id', user.id)).toBeUndefined();
  });

  it('rejects a code whose organization membership has ended', async () => {
    const member = await createMember('Alpha');
    const { callbackUrl } = await issueCode({ organization_id: member.organization_id });
    ws.organizationMemberships.delete(member.id);
    const res = await exchange(callbackUrl.searchParams.get('code')!);
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe('invalid_grant');
  });

  it('requires API-key authentication for server-side completion', async () => {
    const id = await mint();
    for (const authorization of ['', 'Bearer sk_invalid']) {
      const res = await server.app.request('/authkit/oauth2/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify({ external_auth_id: id, user }),
      });
      expect(res.status).toBe(401);
    }
    expect(ws.externalAuthSessions.get(id)?.completed_at).toBeNull();
  });

  it('rejects repeat completion with the specified error without updating the user', async () => {
    const id = await mint();
    expect((await complete(id)).status).toBe(200);
    const res = await complete(id, { ...user, email: 'changed@example.com' });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('external_auth_session_already_completed');
    expect(ws.users.findOneBy('external_id', user.id)?.email).toBe(user.email);
  });

  it('returns 404 for unknown and expired external auth ids', async () => {
    const id = await mint();
    ws.externalAuthSessions.update(id, { expires_at: new Date(Date.now() - 1000).toISOString() });
    for (const invalid of ['ext_auth_unknown', id]) {
      const res = await complete(invalid);
      expect(res.status).toBe(404);
      // Production's ExternalAuthNotFoundException, not the entity_not_found shape.
      expect(await json(res)).toEqual({
        message: `Session not found for external_auth_id: ${invalid}.`,
        code: 'external_auth_not_found',
      });
    }
    expect(ws.users.findOneBy('external_id', user.id)).toBeUndefined();
  });

  it('requires external_auth_id and user.id/email with 422, and refuses wrong JSON types', async () => {
    const id = await mint();
    for (const body of [
      {},
      { user },
      { external_auth_id: id },
      { external_auth_id: id, user: [] },
      { external_auth_id: id, user: { email: user.email } },
      { external_auth_id: id, user: { id: user.id } },
      { external_auth_id: id, user: { ...user, id: 123 } },
      { external_auth_id: id, user: { ...user, email: ' ' } },
      { external_auth_id: id, user, organization_id: 123 },
      { external_auth_id: id, user, organization_id: null },
    ]) {
      const res = await server.app.request('/authkit/oauth2/complete', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(422);
      expect((await json(res)).code).toBe('unprocessable_entity');
    }
  });

  it('rejects malformed email without consuming the session', async () => {
    const id = await mint();
    const res = await complete(id, { ...user, email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invalid_email');
    expect(ws.externalAuthSessions.get(id)?.completed_at).toBeNull();
    expect((await complete(id)).status).toBe(200);
  });

  it('rejects another external id claiming an owned email case-insensitively', async () => {
    expect((await complete(await mint())).status).toBe(200);
    const id = await mint();
    const res = await complete(id, { id: 'different-user', email: user.email.toUpperCase() });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('email_not_available');
    expect(ws.externalAuthSessions.get(id)?.completed_at).toBeNull();
    expect(ws.users.findOneBy('external_id', 'different-user')).toBeUndefined();
  });

  it('updates by external_id, preserves omitted fields, and emits user.updated', async () => {
    expect(
      (
        await complete(await mint(), {
          ...user,
          name: 'Marcelina Davis',
          first_name: 'Marcelina',
          metadata: { team: 'dev' },
        })
      ).status,
    ).toBe(200);
    const original = ws.users.findOneBy('external_id', user.id)!;
    const res = await complete(await mint(), { ...user, email: 'new@example.com', last_name: 'Davis' });
    expect(res.status).toBe(200);
    expect(ws.users.findBy('external_id', user.id)).toHaveLength(1);
    const updated = ws.users.get(original.id)!;
    expect(updated.email).toBe('new@example.com');
    expect(updated.name).toBe('Marcelina Davis');
    expect(updated.first_name).toBe('Marcelina');
    expect(updated.last_name).toBe('Davis');
    expect(updated.metadata).toEqual({ team: 'dev' });
    expect(ws.events.findBy('event', 'user.updated').some((e) => e.data.id === original.id)).toBe(true);
  });

  it('removes the password resets of a user whose email changes', async () => {
    await complete(await mint());
    const existing = ws.users.findOneBy('external_id', user.id)!;
    const reset = await server.app.request('/user_management/password_reset', {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: user.email }),
    });
    expect(reset.status).toBe(201);

    // The same address in a different case is not a change, and the reset stays.
    await complete(await mint(), { ...user, email: user.email.toUpperCase() });
    expect(ws.passwordResets.findBy('user_id', existing.id)).toHaveLength(1);

    await complete(await mint(), { ...user, email: 'new@example.com' });
    expect(ws.passwordResets.findBy('user_id', existing.id)).toHaveLength(0);
  });

  it('rejects email conflicts on updates as well as creates', async () => {
    await complete(await mint());
    await complete(await mint(), { id: 'other', email: 'other@example.com' });
    const res = await complete(await mint(), { ...user, email: 'other@example.com' });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('email_not_available');
  });

  it('rejects redirect replay and incomplete, unknown, and expired sessions', async () => {
    const { id, redirect_uri } = await issueCode();
    expect((await server.app.request(redirect_uri)).status).toBe(404);
    expect(ws.authCodes.all()).toHaveLength(1);
    const pending = await mint();
    for (const invalid of [pending, 'ext_auth_unknown']) {
      expect((await server.app.request(`/oauth2/authorize/complete?external_auth_id=${invalid}`)).status).toBe(404);
    }
    ws.externalAuthSessions.update(id, { expires_at: new Date(Date.now() - 1000).toISOString(), redeemed_at: null });
    expect((await server.app.request(redirect_uri)).status).toBe(404);
  });

  it('rejects invalid authorize parameters before minting a session, by redirect as production does', async () => {
    // Production's authorize handler never answers with an API error body: failures before the
    // callback is trusted go to the AuthKit domain's error page, and the rest to the callback.
    const errorPage = (error: string) => `${baseUrl}/oauth2/error?error=${error}`;
    for (const [params, location] of [
      [{ client_id: '' }, errorPage('application_not_found')],
      [{ redirect_uri: '' }, errorPage('invalid_redirect_uri')],
      [{ redirect_uri: 'http://localhost:3000/unregistered' }, errorPage('invalid_redirect_uri')],
    ] as [Record<string, string>, string][]) {
      const res = await authorize(params);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(location);
    }
    const unsupported = await authorize({ response_type: 'token' });
    expect(unsupported.status).toBe(302);
    const url = new URL(unsupported.headers.get('location')!);
    expect(`${url.origin}${url.pathname}`).toBe('http://localhost:3000/callback');
    expect(url.searchParams.get('error')).toBe('unsupported_response_type');
    expect(url.searchParams.get('state')).toBe('state + /?&=');
    expect(ws.externalAuthSessions.all()).toHaveLength(0);
  });

  it('sends an unknown client_id to the OAuth error page rather than answering an API error', async () => {
    // Observed against a production AuthKit domain, 2026-09-30. Formerly asserted as a 400 here.
    const res = await authorize({ client_id: 'unknown' });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/oauth2/error');
    expect(location.searchParams.get('error')).toBe('application_not_found');
    expect(ws.externalAuthSessions.all()).toHaveLength(0);
  });

  for (const { name, params, error } of [
    {
      name: 'missing response_type',
      params: { redirect_uri: 'https://untrusted.example/callback' },
      error: 'application_not_found',
    },
    {
      name: 'unsupported response_type',
      params: { response_type: 'token', redirect_uri: 'https://untrusted.example/callback' },
      error: 'application_not_found',
    },
    // The client_id and redirect_uri are parsed together before the client is looked up, so a
    // query missing the redirect_uri is production's invalid_query_params first.
    { name: 'missing redirect_uri', params: { response_type: 'code' }, error: 'invalid_query_params' },
  ]) {
    it(`sends an unknown client to the local error page before checking ${name}`, async () => {
      const query = new URLSearchParams({ client_id: 'unknown', ...params } as Record<string, string>);
      const res = await server.app.request(`/oauth2/authorize?${query}`);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`${baseUrl}/oauth2/error?error=${error}`);
    });
  }

  it('refuses a non-OAuth application, and hands one without login_url to the hosted sign-in', async () => {
    const application = ws.connectApplications.findOneBy('client_id', 'client_standalone')!;
    ws.connectApplications.update(application.id, { application_type: 'm2m' });
    // An application without the authorization-code grant is refused on the callback, as production does.
    const refused = await authorize();
    expect(refused.status).toBe(302);
    const url = new URL(refused.headers.get('location')!);
    expect(`${url.origin}${url.pathname}`).toBe('http://localhost:3000/callback');
    expect(url.searchParams.get('error')).toBe('unauthorized_client');
    // Without a login_url this is no longer an error: the application is signed in on AuthKit's
    // hosted page (see authkit-oauth-server.spec.ts) rather than through a Standalone Connect session.
    ws.connectApplications.update(application.id, { application_type: 'oauth', login_url: null });
    const hosted = await authorize();
    expect(hosted.status).toBe(302);
    expect(new URL(hosted.headers.get('location')!).pathname).toBe('/user_management/authorize');
    expect(ws.externalAuthSessions.all()).toHaveLength(0);
  });

  it('applies redirect-host and unsafe-scheme guards to both browser destinations', async () => {
    const application = ws.connectApplications.findOneBy('client_id', 'client_standalone')!;
    ws.connectApplications.update(application.id, { redirect_uris: [] });
    // A callback the host policy refuses is production's invalid_redirect_uri on the error page.
    for (const uri of ['https://untrusted.example/cb', 'javascript:alert(1)', 'not-a-url']) {
      const res = await authorize({ redirect_uri: uri });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`${baseUrl}/oauth2/error?error=invalid_redirect_uri`);
    }
    ws.connectApplications.update(application.id, { login_url: 'https://untrusted.example/login' });
    expect((await authorize()).status).toBe(400);
    expect(ws.externalAuthSessions.all()).toHaveLength(0);
  });

  it('binds token exchange to the secret, client, redirect_uri, and unexpired code', async () => {
    const { callbackUrl } = await issueCode();
    const code = callbackUrl.searchParams.get('code')!;
    const wrongSecret = await exchange(code, { client_secret: 'wrong' });
    expect(wrongSecret.status).toBe(401);
    expect((await json(wrongSecret)).error).toBe('invalid_client');
    const wrongRedirect = await exchange(code, { redirect_uri: 'http://localhost:3000/other' });
    expect(wrongRedirect.status).toBe(400);
    expect((await json(wrongRedirect)).error).toBe('invalid_grant');
    seedFromConfig(server.store, baseUrl, {
      connectApplications: [{ name: 'Other', type: 'oauth', client_id: 'client_other', client_secret: 'secret_other' }],
    });
    const wrongClient = await exchange(code, { client_id: 'client_other', client_secret: 'secret_other' });
    expect(wrongClient.status).toBe(400);
    expect((await json(wrongClient)).error).toBe('invalid_grant');
    expect((await exchange('unknown')).status).toBe(400);
    for (const params of [{ code: '' }, { redirect_uri: '' }] as Record<string, string>[]) {
      const res = await exchange(code, params);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe('invalid_request');
    }
    const record = ws.authCodes.findOneBy('code', code)!;
    ws.authCodes.update(record.id, { expires_at: new Date(Date.now() - 1000).toISOString() });
    const expired = await exchange(code);
    expect(expired.status).toBe(400);
    expect((await json(expired)).error).toBe('invalid_grant');
  });

  it('rejects Standalone Connect codes at AuthKit authenticate without consuming them', async () => {
    const { callbackUrl } = await issueCode();
    const code = callbackUrl.searchParams.get('code')!;
    const record = ws.authCodes.findOneBy('code', code)!;
    for (const clientId of ['client_standalone', 'client_unrelated']) {
      const res = await server.app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: clientId,
          client_secret: 'sk_test_default',
          code,
        }),
      });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe('invalid_grant');
      expect(ws.authCodes.findOneBy('code', code)).toEqual(record);
      expect(ws.sessions.all()).toHaveLength(0);
      expect(ws.refreshTokens.all()).toHaveLength(0);
    }
    const tokenRes = await exchange(code);
    expect(tokenRes.status).toBe(200);
    expect(server.jwt.verify((await json(tokenRes)).access_token).sub).toBe(user.id);
    expect(ws.authCodes.findOneBy('code', code)).toBeUndefined();
  });

  it('rejects codes minted by another authentication flow', async () => {
    const { callbackUrl } = await issueCode();
    const code = callbackUrl.searchParams.get('code')!;
    ws.authCodes.update(ws.authCodes.findOneBy('code', code)!.id, { auth_method: 'Password' });
    const res = await exchange(code);
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe('invalid_grant');
  });

  // Deleting the application fails the logins in flight with it — the pending session can no
  // longer complete and the issued code can no longer be redeemed — and only those: another
  // application's login carries on.
  it('fails in-flight logins when their application is deleted, and only theirs', async () => {
    const pending = await mint();
    const { callbackUrl } = await issueCode();
    const code = callbackUrl.searchParams.get('code')!;

    const bystander = await json(
      await server.app.request('/connect/applications', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Bystander',
          login_url: 'http://localhost:3000/login',
          redirect_uris: [callback],
        }),
      }),
    );
    const bystanderLogin = await authorize({ client_id: bystander.client_id });
    expect(bystanderLogin.status).toBe(302);
    const bystanderPending = new URL(bystanderLogin.headers.get('location')!).searchParams.get('external_auth_id')!;

    const application = ws.connectApplications.findOneBy('client_id', 'client_standalone')!;
    const res = await server.app.request(`/connect/applications/${application.id}`, { method: 'DELETE', headers });
    expect(res.status).toBe(204);

    expect(ws.externalAuthSessions.get(pending)).toBeUndefined();
    expect((await complete(pending)).status).toBe(404);
    expect(ws.authCodes.findOneBy('code', code)).toBeUndefined();
    expect((await exchange(code)).status).toBe(401);

    expect(ws.externalAuthSessions.get(bystanderPending)?.client_id).toBe(bystander.client_id);
    expect((await complete(bystanderPending, { id: 'user_67890', email: 'bystander@example.com' })).status).toBe(200);
  });
});
