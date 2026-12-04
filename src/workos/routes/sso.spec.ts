import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer, type ApiKeyMap } from '../../core/index.js';
import { workosPlugin, seedFromConfig } from '../index.js';
import { getWorkOSStore } from '../store.js';
import { STORE_KEYS } from '../constants.js';
import type { Store } from '../../core/index.js';
import { formatSSOProfile } from '../helpers.js';
import type { WorkOSConnectionType, WorkOSSSOProfile } from '../entities.js';
import { sdkClient } from '../sdk.test-utils.js';

const apiKeys: ApiKeyMap = { sk_test_sso: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_sso', 'Content-Type': 'application/json' };

function createTestApp(options: { baseUrl?: string } = {}) {
  return createServer(workosPlugin, { port: 0, baseUrl: options.baseUrl ?? 'http://localhost:0', apiKeys });
}

describe('SSO routes', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  async function createOrgWithConnection() {
    const org = await json(
      await req('/organizations', {
        method: 'POST',
        body: JSON.stringify({ name: 'SSO Org' }),
      }),
    );
    const conn = await json(
      await req('/connections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Test SSO',
          organization_id: org.id,
          connection_type: 'GenericSAML',
          saml_options: { idp_metadata_url: 'https://idp.example.com/metadata' },
        }),
      }),
    );
    return { org, conn };
  }

  describe('PKCE', () => {
    const verifier = 'a-verifier-with-enough-entropy-for-an-S256-challenge';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    async function authorize(pkce = true, interactive = false) {
      const { conn } = await createOrgWithConnection();
      const params = new URLSearchParams({
        client_id: 'client_x',
        connection: conn.id,
        redirect_uri: 'http://localhost:3000/callback',
      });
      if (pkce) {
        params.set('code_challenge', challenge);
        params.set('code_challenge_method', 'S256');
      }
      store.setData(STORE_KEYS.interactiveAuth, interactive);
      let res = await app.request(`/sso/authorize?${params}`);
      if (interactive) {
        expect(res.status).toBe(200);
        const html = await res.text();
        const form = new URLSearchParams();
        for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
          form.set(match[1]!, match[2]!);
        }
        expect(form.get('code_challenge')).toBe(challenge);
        expect(form.get('code_challenge_method')).toBe('S256');
        form.set('email', 'alice@example.com');
        res = await app.request('/sso/authorize', { method: 'POST', body: form });
      }
      expect(res.status).toBe(302);
      return new URL(res.headers.get('location')!).searchParams.get('code')!;
    }

    const token = (code: string, fields: Record<string, unknown> = {}) =>
      req('/sso/token', {
        method: 'POST',
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: 'client_x',
          client_secret: 'sk_test_sso',
          ...fields,
        }),
      });

    for (const interactive of [false, true]) {
      it(`redeems S256 through ${interactive ? 'interactive' : 'automatic'} authorization`, async () => {
        const code = await authorize(true, interactive);
        expect((await token(code, { code_verifier: verifier })).status).toBe(200);
        expect((await token(code, { code_verifier: verifier })).status).toBe(400);
      });
    }

    // The SDK posts the verifier in a URLSearchParams form, not JSON.
    it('redeems S256 through @workos-inc/node getProfileAndToken', async () => {
      const code = await authorize();
      const workos = sdkClient(app, 'sk_test_sso');
      const { accessToken, profile } = await workos.sso.getProfileAndToken({
        clientId: 'client_x',
        code,
        codeVerifier: verifier,
      });
      expect(accessToken).toBeString();
      expect(profile.id).toStartWith('prof_');
      expect((await token(code, { code_verifier: verifier })).status).toBe(400);
    });

    for (const [value, description] of [
      [undefined, 'A code_verifier is required because the authorization request included a code_challenge.'],
      ['wrong', 'The code_verifier does not match the code_challenge from the authorization request.'],
      ['', 'code_verifier must be a non-empty string.'],
      [null, 'code_verifier must be a non-empty string.'],
      [42, 'code_verifier must be a non-empty string.'],
    ] as const) {
      it(`rejects verifier ${JSON.stringify(value)} without spending the code`, async () => {
        const code = await authorize();
        const res = await token(code, { code_verifier: value });
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ error: 'invalid_grant', error_description: description });
        expect((await token(code, { code_verifier: verifier })).status).toBe(200);
      });
    }

    it('rejects a verifier without a challenge and keeps no-PKCE exchange working', async () => {
      const code = await authorize(false);
      const res = await token(code, { code_verifier: verifier });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({
        error: 'invalid_grant',
        error_description: 'A code_verifier was provided but the authorization request included no code_challenge.',
      });
      expect((await token(code)).status).toBe(200);
    });

    it('still requires client_secret with a verifier', async () => {
      const code = await authorize();
      const res = await token(code, { code_verifier: verifier, client_secret: undefined });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({
        error: 'invalid_request',
        error_description: 'client_secret is required.',
      });
    });

    for (const [query, error, message] of [
      [
        'code_challenge=x&code_challenge_method=plain',
        'invalid_code_challenge_method',
        'Code challenge method must be `S256`',
      ],
      [
        'code_challenge=x&code_challenge_method=other',
        'invalid_code_challenge_method',
        'Code challenge method must be `S256`',
      ],
      ['code_challenge=x', 'invalid_code_challenge_method', 'Code challenge method must be `S256`'],
      [
        'code_challenge_method=S256',
        'code_challenge_missing',
        'Code challenge is required for PKCE when a code challenge method is provided',
      ],
    ]) {
      it(`refuses invalid authorization ${query} on GET and POST`, async () => {
        const { conn } = await createOrgWithConnection();
        const params = new URLSearchParams(
          `client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&${query}`,
        );
        for (const interactive of [false, true]) {
          store.setData(STORE_KEYS.interactiveAuth, interactive);
          const get = await app.request(`/sso/authorize?${params}`);
          const post = await app.request('/sso/authorize', { method: 'POST', body: params });
          for (const res of [get, post]) {
            expect(res.status).toBe(400);
            expect(res.headers.get('location')).toBeNull();
            expect(await json(res)).toMatchObject({ code: error, message });
          }
        }
      });
    }
  });

  it('sso authorize flow with connection', async () => {
    const { conn } = await createOrgWithConnection();

    const res = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&state=abc`,
    );
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    const url = new URL(location);
    expect(url.searchParams.get('code')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe('abc');
  });

  /**
   * An OAuth connection is environment-level in production and never created through
   * `POST /connections`, which refuses the type; the seed is how the emulator binds one to an
   * organization, and how a connection gets domains at all.
   */
  function seedConnection(orgName: string, connectionType: WorkOSConnectionType, domains: string[]) {
    seedFromConfig(store, 'http://localhost:0', {
      organizations: [{ name: orgName }],
      connections: [
        { name: `${orgName} ${connectionType}`, organization: orgName, connection_type: connectionType, domains },
      ],
    });
    return getWorkOSStore(store).organizations.findOneBy('name', orgName)!;
  }

  it('sso authorize resolves a social provider to that connection type', async () => {
    seedConnection('Social Org', 'GoogleOAuth', ['gmail.example.com']);

    const res = await app.request(
      '/sso/authorize?client_id=client_x&provider=GoogleOAuth&redirect_uri=http://localhost:3000/callback&state=abc',
    );
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get('location')!);
    expect(url.searchParams.get('code')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe('abc');
  });

  const createProviderConnection = (orgName: string, provider: WorkOSConnectionType, domains: string[]) =>
    seedConnection(orgName, provider, domains);

  async function authorizedOrganization(query: string) {
    const authRes = await app.request(
      `/sso/authorize?client_id=client_x&${query}&redirect_uri=http://localhost:3000/callback`,
    );
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });
    return (await json(tokenRes)).profile.organization_id;
  }

  // The spec's domain_hint pre-fills Microsoft's tenant field; it is not a selector. A provider
  // login that carries one must not 404 because no connection happens to claim the domain.
  it('treats domain_hint as a hint when a provider is named', async () => {
    const org = createProviderConnection('Microsoft Org', 'MicrosoftOAuth', []);

    expect(await authorizedOrganization('provider=MicrosoftOAuth&domain_hint=acme.com')).toBe(org.id);
  });

  // Production has one OAuth connection per type per environment; the emulator lets each
  // organization hold one. The hint picks among them — domains being case-insensitive, in
  // whatever case either side was written — and what it leaves ambiguous is refused rather
  // than resolved to whichever organization came first.
  it('selects among same-type provider connections by domain_hint, and refuses to guess', async () => {
    const acme = createProviderConnection('Acme', 'GoogleOAuth', ['Acme.com']);
    const globex = createProviderConnection('Globex', 'GoogleOAuth', ['globex.com']);

    expect(await authorizedOrganization('provider=GoogleOAuth&domain_hint=GLOBEX.com')).toBe(globex.id);
    expect(await authorizedOrganization('provider=GoogleOAuth&domain_hint=acme.com')).toBe(acme.id);
    // The hint-only selector reads domains the same way.
    expect(await authorizedOrganization('domain_hint=ACME.com')).toBe(acme.id);

    const refused = async (query: string) => {
      const res = await app.request(
        `/sso/authorize?client_id=client_x&${query}&redirect_uri=http://localhost:3000/callback`,
      );
      expect(res.status).toBe(400);
      expect((await json(res)).code).toBe('invalid_request');
    };
    await refused('provider=GoogleOAuth');
    // Nothing stops two organizations claiming one domain, so the hint alone can be ambiguous too.
    createProviderConnection('Acme Shadow', 'GenericSAML', ['acme.com']);
    await refused('domain_hint=acme.com');
  });

  // The last exact-match lookup by email. A login_hint differing only in case is the same
  // federated person, so it reuses the profile rather than minting a second one for the same
  // connection — which is the pair of records no lookup by email can tell apart, in profile form.
  it('reuses one profile across casings of the same login_hint', async () => {
    const { conn } = await createOrgWithConnection();

    for (const hint of ['Person%40sso.example.com', 'person%40sso.example.com', 'PERSON%40SSO.EXAMPLE.COM']) {
      const res = await app.request(
        `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&login_hint=${hint}`,
      );
      expect(res.status).toBe(302);
    }

    const profiles = getWorkOSStore(store).ssoProfiles.all();
    expect(profiles).toHaveLength(1);
    // Stored as first given, like every other address the emulator writes.
    expect(profiles[0].email).toBe('Person@sso.example.com');
  });

  // Matching on the connection at the same time as the email, not after: `findOneBy` returned the
  // first profile for the address whatever connection it belonged to, so the second connection
  // never matched its own profile and minted another on every authorize.
  it('keeps one profile per connection for the same address', async () => {
    const { conn } = await createOrgWithConnection();
    const org2 = await json(await req('/organizations', { method: 'POST', body: JSON.stringify({ name: 'Other' }) }));
    const conn2 = await json(
      await req('/connections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Other SSO',
          organization_id: org2.id,
          connection_type: 'GenericSAML',
          saml_options: { idp_metadata_url: 'https://idp.example.com/metadata' },
        }),
      }),
    );

    for (const id of [conn.id, conn2.id, conn.id, conn2.id]) {
      await app.request(
        `/sso/authorize?client_id=client_x&connection=${id}&redirect_uri=http://localhost:3000/callback&login_hint=shared%40sso.example.com`,
      );
    }

    const profiles = getWorkOSStore(store).ssoProfiles.all();
    expect(profiles).toHaveLength(2);
    expect(new Set(profiles.map((p) => p.connection_id))).toEqual(new Set([conn.id, conn2.id]));
  });

  describe('SSO code redeemed for a user-management session', () => {
    /** Start SSO through `conn` and return the code the redirect carries. */
    async function ssoCode(connId: string, loginHint?: string) {
      const res = await app.request(
        `/sso/authorize?client_id=client_x&connection=${connId}&redirect_uri=http://localhost:3000/callback` +
          (loginHint ? `&login_hint=${encodeURIComponent(loginHint)}` : ''),
      );
      return new URL(res.headers.get('location')!).searchParams.get('code')!;
    }

    const authenticate = (code: string, extra?: Record<string, unknown>) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: 'client_x',
          client_secret: 'sk_test_sso',
          ...extra,
        }),
      });

    it('signs the profile in, keying the session to sso', async () => {
      const { org, conn } = await createOrgWithConnection();
      const ws = getWorkOSStore(store);
      const user = ws.users.insert({
        object: 'user',
        email: 'alice@sso.example.com',
        name: null,
        first_name: null,
        last_name: null,
        email_verified: true,
        profile_picture_url: null,
        last_sign_in_at: null,
        external_id: null,
        metadata: {},
        locale: null,
        password_hash: null,
        impersonator: null,
      });

      const res = await authenticate(await ssoCode(conn.id, 'alice@sso.example.com'));

      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.user.id).toBe(user.id);
      expect(body.organization_id).toBe(org.id);
      expect(body.authentication_method).toBe('SSO');
      const [session] = ws.sessions.findBy('user_id', user.id);
      expect(session.auth_method).toBe('sso');

      // The spec requires an `sso` block on authentication.sso_succeeded; this is the only SSO
      // path that reaches a session, so it is the only one that can fill in session_id.
      const [event] = ws.events.all().filter((e) => e.event === 'authentication.sso_succeeded');
      expect(event.data).toMatchObject({
        type: 'sso',
        status: 'succeeded',
        user_id: user.id,
        sso: { organization_id: org.id, connection_id: conn.id, session_id: session.id },
      });
    });

    it('provisions a user the federated profile has no account for', async () => {
      const { conn } = await createOrgWithConnection();

      const body = await json(await authenticate(await ssoCode(conn.id, 'newcomer@sso.example.com')));

      expect(body.user.email).toBe('newcomer@sso.example.com');
      // The IdP asserted the address, which is what verification proves.
      expect(body.user.email_verified).toBe(true);
      expect(getWorkOSStore(store).users.all()).toHaveLength(1);
    });

    it('spends the code once, and reports an expired one as invalid_grant', async () => {
      const { org, conn } = await createOrgWithConnection();
      const ws = getWorkOSStore(store);

      const code = await ssoCode(conn.id, 'once@sso.example.com');
      expect((await authenticate(code)).status).toBe(200);
      const replay = await authenticate(code);
      expect(replay.status).toBe(400);
      expect((await json(replay)).error).toBe('invalid_grant');

      const expired = await ssoCode(conn.id, 'stale@sso.example.com');
      const stored = ws.ssoAuthorizations.findOneBy('code', expired)!;
      ws.ssoAuthorizations.update(stored.id, { expires_at: new Date(Date.now() - 1000).toISOString() });

      const res = await authenticate(expired);
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe('invalid_grant');
      const [failed] = ws.events.all().filter((e) => e.event === 'authentication.sso_failed');
      expect(failed.data).toMatchObject({
        type: 'sso',
        status: 'failed',
        email: 'stale@sso.example.com',
        sso: { organization_id: org.id, connection_id: conn.id, session_id: null },
      });
    });

    it('rejects a mismatched invitation before the code is spent or a user provisioned', async () => {
      const { org, conn } = await createOrgWithConnection();
      const invitation = await json(
        await req('/user_management/invitations', {
          method: 'POST',
          body: JSON.stringify({ email: 'recipient@sso.example.com', organization_id: org.id }),
        }),
      );

      const code = await ssoCode(conn.id, 'interloper@sso.example.com');
      const res = await authenticate(code, { invitation_token: invitation.token });

      expect(res.status).toBe(400);
      expect((await json(res)).code).toBe('invitation_cannot_be_used_for_email');
      // Nothing was consumed: no account was provisioned for the interloper (the recipient's was,
      // by the invitation), and the same code still signs in once the invitation is dropped.
      expect(
        getWorkOSStore(store)
          .users.all()
          .map((u) => u.email),
      ).toEqual(['recipient@sso.example.com']);
      expect((await authenticate(code)).status).toBe(200);
    });

    // The invitation creates its recipient unverified; the IdP asserting the address on their
    // first SSO login is what verifies it, as it does for an account the login provisions.
    it("verifies an invited user's email on their first SSO login", async () => {
      const { org, conn } = await createOrgWithConnection();
      const invitation = await json(
        await req('/user_management/invitations', {
          method: 'POST',
          body: JSON.stringify({ email: 'invitee@sso.example.com', organization_id: org.id }),
        }),
      );

      const res = await authenticate(await ssoCode(conn.id, 'invitee@sso.example.com'), {
        invitation_token: invitation.token,
      });

      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.user.email_verified).toBe(true);
      expect(body.organization_id).toBe(org.id);
      const [membership] = getWorkOSStore(store).organizationMemberships.findBy('user_id', body.user.id);
      expect(membership.status).toBe('active');
    });
  });

  it('sso token exchange returns profile and access_token', async () => {
    const { conn } = await createOrgWithConnection();

    // Get code
    const authRes = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
    );
    const location = authRes.headers.get('location')!;
    const code = new URL(location).searchParams.get('code')!;

    // Exchange
    const tokenRes = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    expect(body.profile).toBeDefined();
    expect(body.profile.object).toBe('profile');
    expect(body.access_token).toBeDefined();
    // The SDKs parse this as SSOTokenResponse, which requires both of these (#129). The lifetime
    // is production's: its authorization-code exchanger mints the token with addMinutes(5).
    expect(body.token_type).toBe('Bearer');
    expect(body.expires_in).toBe(300);
    // A profile the emulator mints has no stored name, and none is composed from the parts.
    expect(body.profile.first_name).toBe('user');
    expect(body.profile.name).toBeNull();
    // The token's own lifetime matches what the response reports.
    const [, payload] = (body.access_token as string).split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    expect(claims.exp - claims.iat).toBe(body.expires_in);
    // Every field the spec's SsoTokenResponse and Profile require is present.
    for (const key of ['token_type', 'access_token', 'expires_in', 'profile']) {
      expect(body).toHaveProperty(key);
    }
    for (const key of [
      'object',
      'id',
      'organization_id',
      'connection_id',
      'connection_type',
      'idp_id',
      'email',
      'first_name',
      'last_name',
      'name',
      'raw_attributes',
    ]) {
      expect(body.profile).toHaveProperty(key);
    }
  });

  describe('/sso/profile token lifetime', () => {
    afterEach(() => setSystemTime());

    async function issueToken() {
      const { conn } = await createOrgWithConnection();
      const authRes = await app.request(
        `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
      );
      const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
      const tokenRes = await app.request('/sso/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: 'client_x',
          client_secret: 'sk_test_sso',
        }),
      });
      return (await json(tokenRes)) as { access_token: string; expires_in: number };
    }

    const profile = (token: string) => app.request('/sso/profile', { headers: { Authorization: `Bearer ${token}` } });

    // The lifetime /sso/token reports is the one /sso/profile enforces: the token works for
    // expires_in seconds and is refused once that has passed.
    it('accepts an issued token until expires_in has passed, then refuses it', async () => {
      const start = new Date('2026-01-01T00:00:00Z');
      setSystemTime(start);
      const { access_token, expires_in } = await issueToken();

      expect((await profile(access_token)).status).toBe(200);

      setSystemTime(new Date(start.getTime() + (expires_in - 1) * 1000));
      expect((await profile(access_token)).status).toBe(200);

      setSystemTime(new Date(start.getTime() + (expires_in + 1) * 1000));
      const expired = await profile(access_token);
      expect(expired.status).toBe(401);
    });

    it('refuses a token that is not one the emulator signed', async () => {
      expect((await profile('not-a-token')).status).toBe(401);
    });
  });

  // Production stores `name` as its own attribute — its reconciler sets it only when the
  // connection's attribute map has a `name` key — and its serializer emits the stored value or
  // null. It is never composed from the two parts: a derived "Ada Lovelace" would pass against
  // the emulator and come back null from WorkOS.
  it('reports the stored name, never one composed from first_name and last_name', () => {
    const base: WorkOSSSOProfile = {
      id: 'prof_1',
      object: 'profile',
      connection_id: 'conn_1',
      connection_type: 'GenericSAML',
      organization_id: 'org_1',
      idp_id: 'idp_1',
      email: 'ada@acme.test',
      first_name: 'Ada',
      last_name: 'Lovelace',
      name: null,
      groups: [],
      raw_attributes: {},
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };

    expect(formatSSOProfile(base).name).toBeNull();
    expect(formatSSOProfile({ ...base, name: 'Ada Lovelace' }).name).toBe('Ada Lovelace');
    expect(formatSSOProfile({ ...base, name: 'Countess of Lovelace' }).name).toBe('Countess of Lovelace');
  });

  it('seeds a profile name only when the seed supplies one', () => {
    seedFromConfig(store, 'http://localhost:0', {
      organizations: [{ name: 'Seeded Org' }],
      connections: [
        {
          name: 'Seeded SSO',
          organization: 'Seeded Org',
          profiles: [
            { email: 'named@seeded.test', first_name: 'Ada', last_name: 'Lovelace', name: 'Ada Lovelace' },
            { email: 'unnamed@seeded.test', first_name: 'Ada', last_name: 'Lovelace' },
          ],
        },
      ],
    });
    const profiles = getWorkOSStore(store).ssoProfiles.all();
    expect(profiles.find((p) => p.email === 'named@seeded.test')?.name).toBe('Ada Lovelace');
    expect(profiles.find((p) => p.email === 'unnamed@seeded.test')?.name).toBeNull();
  });

  it('returns 404 when no active connection found', async () => {
    const res = await app.request(
      '/sso/authorize?client_id=client_x&connection=conn_nonexistent&redirect_uri=http://localhost:3000/callback',
    );
    expect(res.status).toBe(404);
  });

  // Production sends a `validating` connection to the IdP exactly as it sends an active one
  // (`SsoInitiator.initiateConnectionSignIn`), and the first IdP response it accepts is what
  // turns the connection active (`saml-response-handler.ts`, `openid-connect.controller.ts`),
  // announcing `connection.activated` then and not at creation.
  it('signs in through a validating connection, and that first login activates it', async () => {
    const { conn } = await createOrgWithConnection();
    expect(conn.state).toBe('validating');
    const ws = getWorkOSStore(store);
    expect(ws.events.all().filter((e) => e.event === 'connection.activated')).toHaveLength(0);

    const res = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
    );
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBeTruthy();

    expect((await json(await req(`/connections/${conn.id}`))).state).toBe('active');
    const activated = ws.events.all().filter((e) => e.event === 'connection.activated');
    expect(activated).toHaveLength(1);
    expect(activated[0].data).toMatchObject({ id: conn.id, state: 'active' });

    // Once is all it takes: the next login finds an active connection and announces nothing.
    await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
    );
    expect(ws.events.all().filter((e) => e.event === 'connection.activated')).toHaveLength(1);
  });

  // An inactive connection is a redirect back to the app, not a 404: production's
  // `InactiveConnection` case sends `connection_unlinked` to the `redirect_uri` with the
  // selector's description, the `state`, and the docs page as `error_uri`.
  it('redirects to the app with connection_unlinked for an inactive connection', async () => {
    seedFromConfig(store, 'http://localhost:0', {
      organizations: [{ name: 'Dormant' }],
      connections: [{ name: 'Dormant SSO', organization: 'Dormant', state: 'inactive', domains: ['dormant.test'] }],
    });
    const ws = getWorkOSStore(store);
    const org = ws.organizations.findOneBy('name', 'Dormant')!;
    const conn = ws.connections.findOneBy('organization_id', org.id)!;

    const expectUnlinked = async (query: string, description: string) => {
      const res = await app.request(
        `/sso/authorize?client_id=client_x&${query}&redirect_uri=http://localhost:3000/callback&state=s1`,
      );
      expect(res.status).toBe(302);
      const url = new URL(res.headers.get('location')!);
      expect(url.origin + url.pathname).toBe('http://localhost:3000/callback');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        error: 'connection_unlinked',
        error_description: description,
        state: 's1',
        error_uri: 'https://workos.com/docs/reference/sso/get-authorization-url/error-codes',
      });
    };

    await expectUnlinked(`connection=${conn.id}`, `The connection '${conn.id}' is inactive.`);
    await expectUnlinked(
      `organization=${org.id}`,
      `The connection associated with the organization ID '${org.id}' is inactive.`,
    );
    await expectUnlinked(
      'domain_hint=dormant.test',
      "The connection associated with the domain 'dormant.test' is inactive.",
    );
    // Nothing was minted for the refused login.
    expect(ws.ssoAuthorizations.all()).toHaveLength(0);
  });

  // `client_id` is how production finds the environment, so a request without one fails before
  // anything else is looked at — on WorkOS's own error page, as `client_id_invalid`, never on
  // the app's callback. The emulator has no error page, so the same code and words come back as
  // a 400, the way its `invalid_redirect_uri` does.
  it('refuses an authorization request without a client_id', async () => {
    const { conn } = await createOrgWithConnection();

    const res = await app.request(`/sso/authorize?connection=${conn.id}&redirect_uri=http://localhost:3000/callback`);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ message: 'Missing or invalid client_id.', code: 'client_id_invalid' });

    // Checked before the redirect_uri, which production only reads once it knows the client.
    const noRedirect = await app.request(`/sso/authorize?connection=${conn.id}`);
    expect((await json(noRedirect)).code).toBe('client_id_invalid');
  });

  // Production's SSOTokenGuard requires both credentials and checks the secret against the
  // environment's API keys before the handler sees the code: a wrong one is 400
  // `invalid_client` with no event, since nothing was authenticated.
  it('requires client credentials on the token exchange, and refuses a wrong secret', async () => {
    const { conn } = await createOrgWithConnection();
    const authRes = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const exchange = (body: Record<string, unknown>) =>
      app.request('/sso/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code', code, ...body }),
      });

    const noClient = await exchange({});
    expect(noClient.status).toBe(400);
    expect(await json(noClient)).toEqual({ error: 'invalid_request', error_description: 'client_id is required.' });

    const noSecret = await exchange({ client_id: 'client_x' });
    expect(noSecret.status).toBe(400);
    expect(await json(noSecret)).toEqual({ error: 'invalid_request', error_description: 'client_secret is required.' });

    const wrongSecret = await exchange({ client_id: 'client_x', client_secret: 'sk_test_someone_else' });
    expect(wrongSecret.status).toBe(400);
    expect(await json(wrongSecret)).toEqual({ error: 'invalid_client', error_description: 'Invalid client secret.' });
    expect(
      getWorkOSStore(store)
        .events.all()
        .filter((e) => e.event === 'authentication.sso_failed'),
    ).toHaveLength(0);

    // The key map is a plain object: a secret naming an Object.prototype property must not
    // resolve to it, and a secret that is not a string is not a secret at all.
    for (const secret of ['constructor', '__proto__', 'hasOwnProperty']) {
      const prototypeSecret = await exchange({ client_id: 'client_x', client_secret: secret });
      expect(prototypeSecret.status).toBe(400);
      expect((await json(prototypeSecret)).error).toBe('invalid_client');
    }
    const objectSecret = await exchange({ client_id: 'client_x', client_secret: { sk_test_sso: true } });
    expect(await json(objectSecret)).toEqual({
      error: 'invalid_request',
      error_description: 'client_secret is required.',
    });

    // The code survived the refusals: the guard runs before the code is consumed.
    const ok = await exchange({ client_id: 'client_x', client_secret: 'sk_test_sso' });
    expect(ok.status).toBe(200);
    // The token is minted for the client that redeemed the code.
    const [, payload] = ((await json(ok)).access_token as string).split('.');
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString()).aud).toBe('client_x');
  });

  // Production's AuthorizationCodesService mints every SSO code with a five-minute TTL.
  it('expires an authorization code after five minutes', async () => {
    const { conn } = await createOrgWithConnection();
    const start = new Date('2026-01-01T00:00:00Z');
    setSystemTime(start);
    try {
      const authRes = await app.request(
        `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
      );
      const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
      const stored = getWorkOSStore(store).ssoAuthorizations.findOneBy('code', code)!;
      expect(new Date(stored.expires_at).getTime() - start.getTime()).toBe(5 * 60 * 1000);

      setSystemTime(new Date(start.getTime() + 5 * 60 * 1000 + 1));
      const res = await app.request('/sso/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: 'client_x',
          client_secret: 'sk_test_sso',
        }),
      });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe('invalid_grant');
    } finally {
      setSystemTime();
    }
  });

  it('jwks endpoint returns keys', async () => {
    const res = await app.request('/sso/jwks');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0].alg).toBe('RS256');
  });

  // The per-client path is the one the spec documents and the SDKs fetch when verifying a
  // session or M2M token. A bare /sso/jwks does not match it, so it is registered too.
  it('serves the same JWKS from the per-client path the SDKs fetch', async () => {
    const res = await app.request('/sso/jwks/client_01ABCDEF');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual(await json(await app.request('/sso/jwks')));
  });

  it('sso authorize rejects non-localhost redirect_uri', async () => {
    const { conn } = await createOrgWithConnection();

    const res = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=https://evil.example.com/callback`,
    );
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.code).toBe('invalid_redirect_uri');
  });
});

describe('SSO interactive auth', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const result = createTestApp();
    app = result.app;
    store = result.store;
    store.setData(STORE_KEYS.interactiveAuth, true);
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  async function createOrgWithConnection() {
    const org = await json(
      await req('/organizations', {
        method: 'POST',
        body: JSON.stringify({ name: 'SSO Org' }),
      }),
    );
    const conn = await json(
      await req('/connections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Test SSO',
          organization_id: org.id,
          connection_type: 'GenericSAML',
          saml_options: { idp_metadata_url: 'https://idp.example.com/metadata' },
        }),
      }),
    );
    return { org, conn };
  }

  it('GET /sso/authorize returns HTML login page', async () => {
    const { conn } = await createOrgWithConnection();

    const res = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&state=abc`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('SSO Login');
    expect(html).toContain('<form');
    expect(html).toContain('name="email"');
    expect(html).toContain('name="redirect_uri"');
    expect(html).toContain('name="state"');
  });

  it('GET /sso/authorize pre-fills login_hint in email field', async () => {
    const { conn } = await createOrgWithConnection();

    const res = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&login_hint=alice@sso.example.com`,
    );
    const html = await res.text();
    expect(html).toContain('value="alice@sso.example.com"');
  });

  it('POST /sso/authorize processes form and redirects with code', async () => {
    const { conn } = await createOrgWithConnection();

    const formBody = new URLSearchParams({
      client_id: 'client_x',
      email: 'test@sso.example.com',
      redirect_uri: 'http://localhost:3000/callback',
      state: 'xyz',
      connection: conn.id,
    });

    const res = await app.request('/sso/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    const url = new URL(location);
    expect(url.searchParams.get('code')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe('xyz');
  });

  it('POST /sso/authorize + token exchange returns correct profile', async () => {
    const { conn } = await createOrgWithConnection();

    const formBody = new URLSearchParams({
      client_id: 'client_x',
      email: 'alice@sso.example.com',
      redirect_uri: 'http://localhost:3000/callback',
      connection: conn.id,
    });

    const authRes = await app.request('/sso/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    const tokenRes = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    expect(body.profile.email).toBe('alice@sso.example.com');
  });
});

describe('SSO authentication events', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  const eventsNamed = (name: string) =>
    getWorkOSStore(store)
      .events.all()
      .filter((e) => e.event === name);

  async function createOrgWithConnection() {
    const org = await json(
      await req('/organizations', {
        method: 'POST',
        body: JSON.stringify({ name: 'SSO Events Org' }),
      }),
    );
    const conn = await json(
      await req('/connections', {
        method: 'POST',
        body: JSON.stringify({
          name: 'Events SSO',
          organization_id: org.id,
          connection_type: 'GenericSAML',
          saml_options: { idp_metadata_url: 'https://idp.example.com/metadata' },
        }),
      }),
    );
    return { org, conn };
  }

  it('emits authentication.sso_succeeded with the spec sso object on token exchange', async () => {
    const { org, conn } = await createOrgWithConnection();

    const authRes = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });

    const [event] = eventsNamed('authentication.sso_succeeded');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'sso',
      status: 'succeeded',
      sso: { organization_id: org.id, connection_id: conn.id, session_id: null },
    });
    expect(event.data).toHaveProperty('user_id');
    expect(event.data).toHaveProperty('email');
  });

  // SSO is profile-based, so the event's user_id is resolved from the profile's email. Resolving it
  // exactly reported user_id: null for an account that existed under a different case — and Magic
  // Auth sign-up creates accounts under whatever case it was handed.
  it('resolves the event user_id for an account stored under a different case', async () => {
    const { conn } = await createOrgWithConnection();
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'Federated@SSO-Events.example.com' }),
      }),
    );

    const authRes = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&login_hint=federated%40sso-events.example.com`,
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });

    const [event] = eventsNamed('authentication.sso_succeeded');
    expect(event.data).toMatchObject({ user_id: user.id, email: 'federated@sso-events.example.com' });
  });

  it('emits authentication.sso_failed with an error object for an invalid code', async () => {
    const res = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: 'sso_bogus',
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });
    expect(res.status).toBe(400);
    // The response is OAuth-shaped, but the event's error object keeps the spec's
    // {code, message} — OauthApiError reuses those fields, so both stay correct.
    expect(await res.json()).toEqual({
      error: 'invalid_grant',
      error_description: "The code 'sso_bogus' has expired or is invalid.",
    });

    const [event] = eventsNamed('authentication.sso_failed');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'sso',
      status: 'failed',
      error: { code: 'invalid_grant', message: "The code 'sso_bogus' has expired or is invalid." },
      sso: { organization_id: null, connection_id: null, session_id: null },
    });
  });

  // The expired branch is not the invalid one with a different label: it resolves the profile
  // behind the code first, so the event it emits carries the organization and connection the
  // unknown-code event has to leave null. Both still answer the caller the same OAuth-shaped
  // invalid_grant, because production does not distinguish aged-out from never-existed.
  it('emits authentication.sso_failed with the profile’s org and connection for an expired code', async () => {
    const { org, conn } = await createOrgWithConnection();

    const authRes = await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback`,
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    const ws = getWorkOSStore(store);
    const stored = ws.ssoAuthorizations.findOneBy('code', code)!;
    ws.ssoAuthorizations.update(stored.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });

    const res = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_sso',
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'invalid_grant',
      error_description: `The code '${code}' has expired or is invalid.`,
    });

    const [event] = eventsNamed('authentication.sso_failed');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'sso',
      status: 'failed',
      error: { code: 'invalid_grant', message: `The code '${code}' has expired or is invalid.` },
      sso: { organization_id: org.id, connection_id: conn.id, session_id: null },
    });

    // Spent, unlike the unknown-code path — there was a real authorization to consume.
    expect(ws.ssoAuthorizations.findOneBy('code', code)).toBeUndefined();
  });

  // Every /sso/token failure a caller can cause is OAuth-shaped, including the two they hit
  // before they have a code to present. The only plain body the endpoint can return is the
  // profile-missing 500, which no request can provoke.
  it('rejects a wrong grant type and a missing code OAuth-style', async () => {
    const wrongGrant = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', code: 'whatever' }),
    });
    expect(wrongGrant.status).toBe(400);
    expect(await wrongGrant.json()).toEqual({
      error: 'unsupported_grant_type',
      error_description: 'The grant type is not supported: client_credentials',
    });

    const noCode = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code' }),
    });
    expect(noCode.status).toBe(400);
    expect(await noCode.json()).toEqual({ error: 'invalid_request', error_description: 'code is required.' });
  });

  // @workos-inc/node's getProfileAndToken posts a URLSearchParams form
  // (`application/x-www-form-urlencoded;charset=utf-8`), and production accepts it, so the
  // exchange reads the form exactly as it reads JSON — failures included.
  it('redeems a form-encoded exchange, as @workos-inc/node sends it', async () => {
    const { org, conn } = await createOrgWithConnection();
    const authorize = async () => {
      const res = await app.request(
        `/sso/authorize?client_id=client_x&organization=${org.id}&redirect_uri=http://localhost:3000/callback&login_hint=alice%40example.com`,
      );
      return new URL(res.headers.get('location')!).searchParams.get('code')!;
    };
    const post = (fields: Record<string, string>) =>
      app.request('/sso/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
        body: new URLSearchParams(fields).toString(),
      });

    const code = await authorize();
    const wrongSecret = await post({
      grant_type: 'authorization_code',
      code,
      client_id: 'client_x',
      client_secret: 'sk_wrong',
    });
    expect(wrongSecret.status).toBe(400);
    expect(await wrongSecret.json()).toEqual({ error: 'invalid_client', error_description: 'Invalid client secret.' });

    const res = await post({
      grant_type: 'authorization_code',
      code,
      client_id: 'client_x',
      client_secret: 'sk_test_sso',
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.access_token).toBeString();
    expect(body.profile).toMatchObject({ email: 'alice@example.com', connection_id: conn.id, organization_id: org.id });

    const workos = sdkClient(app, 'sk_test_sso');
    const { profile } = await workos.sso.getProfileAndToken({ clientId: 'client_x', code: await authorize() });
    expect(profile).toMatchObject({ email: 'alice@example.com', connectionId: conn.id, organizationId: org.id });
  });

  // Absent is a malformed request, not a request for an unsupported grant — and describing it as
  // "not supported: undefined" names neither the problem nor anything the caller sent.
  it('reports an omitted grant type as invalid_request, not unsupported_grant_type', async () => {
    const res = await app.request('/sso/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'whatever' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request', error_description: 'grant_type is required.' });
  });

  // The redirect endpoint takes `token`; only the Logout Authorize response body names it
  // `logout_token`. Reading the wrong one made every logout_url the emulator handed out
  // unusable against the emulator itself.
  it('single logout accepts the token param and the logout_url it issues', async () => {
    const { conn } = await createOrgWithConnection();
    await app.request(
      `/sso/authorize?client_id=client_x&connection=${conn.id}&redirect_uri=http://localhost:3000/callback&login_hint=bye%40sso.example.com`,
    );
    const profile = getWorkOSStore(store).ssoProfiles.all()[0];

    const authorize = await json(
      await req('/sso/logout/authorize', { method: 'POST', body: JSON.stringify({ profile_id: profile.id }) }),
    );
    expect(new URL(authorize.logout_url).searchParams.get('token')).toBe(authorize.logout_token);

    // The issued URL works as handed out, and the old param name is not accepted.
    const stale = await app.request(`/sso/logout?logout_token=${authorize.logout_token}`);
    expect(stale.status).toBe(400);

    const res = await app.request(new URL(authorize.logout_url).pathname + new URL(authorize.logout_url).search);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
  });
});

describe('OIDC discovery', () => {
  const seedUser = (store: Store) =>
    getWorkOSStore(store).users.insert({
      object: 'user',
      name: null,
      email: 'discovery@test.com',
      first_name: null,
      last_name: null,
      email_verified: true,
      profile_picture_url: null,
      last_sign_in_at: null,
      external_id: null,
      metadata: {},
      locale: null,
      password_hash: null,
      impersonator: null,
    });

  /** Sign in through the flow the document advertises and return the access token's claims. */
  const mintToken = async (app: ReturnType<typeof createTestApp>['app'], origin: string, clientId: string) => {
    const authorize = await app.request(
      `${origin}/user_management/authorize?redirect_uri=http://localhost:3000/callback&client_id=${clientId}`,
    );
    const code = new URL(authorize.headers.get('location')!).searchParams.get('code')!;
    const token = (await (
      await app.request(`${origin}/user_management/authenticate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          client_secret: 'sk_test_sso',
        }),
      })
    ).json()) as { access_token: string };

    return JSON.parse(Buffer.from(token.access_token.split('.')[1]!, 'base64url').toString()) as Record<string, string>;
  };

  it('serves the document unauthenticated, shaped as production does', async () => {
    const { app } = createTestApp();

    const res = await app.request(
      '/user_management/client_01EXAMPLE/.well-known/openid-configuration',
      // deliberately no Authorization header
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ['authorization_endpoint', 'issuer', 'jwks_uri', 'response_types_supported', 'token_endpoint'].sort(),
    );
    expect(body.response_types_supported).toEqual(['code']);
    expect(body.authorization_endpoint).toMatch(/\/user_management\/authorize$/);
    expect(body.token_endpoint).toMatch(/\/user_management\/authenticate$/);
    // Per client, like production's.
    expect(body.jwks_uri).toMatch(/\/sso\/jwks\/client_01EXAMPLE$/);
  });

  it('builds its endpoints from the host it was fetched over, not the configured base URL', async () => {
    const { app } = createTestApp();

    // The container image is routinely reached as something other than localhost — over
    // host.docker.internal, a service name, a LAN address — and a document advertising the
    // configured base URL would point that caller at a host it cannot reach.
    const res = await app.request(
      new Request('http://host.docker.internal:4100/user_management/client_01EXAMPLE/.well-known/openid-configuration'),
    );
    const body = (await res.json()) as Record<string, string>;

    expect(body.authorization_endpoint).toBe('http://host.docker.internal:4100/user_management/authorize');
    expect(body.token_endpoint).toBe('http://host.docker.internal:4100/user_management/authenticate');
    expect(body.jwks_uri).toBe('http://host.docker.internal:4100/sso/jwks/client_01EXAMPLE');
  });

  it.each([
    ['punctuation an id never carries', '%3Cscript%3E'],
    // Alphanumeric, so a character-set check served this one a document advertising
    // `/sso/jwks/notaclient` as a key endpoint. Nothing without the prefix is a client id.
    ['a bare word with no client_ prefix', 'notaclient'],
  ])('refuses %s, the way production refuses an unknown id', async (_case, id) => {
    const { app } = createTestApp();

    const res = await app.request(`/user_management/${id}/.well-known/openid-configuration`);

    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, string>;
    expect(body.code).toBe('entity_not_found');
    // Nothing reflected into a document that then advertises it as a JWKS endpoint.
    expect(body).not.toHaveProperty('jwks_uri');
  });

  it.each([
    ['a readable pinned id', 'client_local_backend'],
    ['a hyphenated one', 'client_web-app'],
  ])('serves %s, since that is an id the emulator mints an `iss` from', async (_case, clientId) => {
    const { app, store } = createTestApp({ baseUrl: 'https://api.workos.com' });
    seedUser(store);

    // Walk it the way a discovering client does: mint a token, read `iss`, fetch the document
    // `iss` promises is there. Production ids are ULIDs, but the emulator lets you pin a readable
    // one — `client_local_backend` is the README's own — and `authorize`, `authenticate` and
    // `/sso/jwks` take any id and build `iss` from it. A shape check stricter than theirs 404s a
    // client at its own issuer, which is the dead end this route exists to remove.
    const claims = await mintToken(app, 'https://api.workos.com', clientId);
    expect(claims.iss).toBe(`https://api.workos.com/user_management/${clientId}`);

    const res = await app.request(`${claims.iss}/.well-known/openid-configuration`);

    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, string>).issuer).toBe(claims.iss);
  });

  it('404s a trailing slash rather than 401ing it', async () => {
    const { app } = createTestApp();

    const res = await app.request('/user_management/client_01EXAMPLE/.well-known/openid-configuration/');

    // The route itself does not match the trailing slash, and need not. What it must not do is
    // fall to the auth middleware: a 401 says the document is behind a credential and invites a
    // retry that cannot succeed, which is the confusion this whole route exists to end.
    expect(res.status).toBe(404);
  });

  it('reports an issuer equal to the URL the document was fetched from, per OIDC Discovery §4.3', async () => {
    const { app } = createTestApp({ baseUrl: 'https://api.workos.com' });

    // §4.3: "The `issuer` value returned MUST be identical to the Issuer URL that was used as
    // the prefix to /.well-known/openid-configuration". That prefix carries the client id, so a
    // bare issuer can never satisfy it — openid-client v6, Spring's fromIssuerLocation and pyoidc
    // all throw before they reach `token_endpoint`, which is the one class of client that fetches
    // this document at all.
    const res = await app.request(
      new Request('https://api.workos.com/user_management/client_01EXAMPLE/.well-known/openid-configuration'),
    );
    const body = (await res.json()) as Record<string, string>;

    expect(body.issuer).toBe('https://api.workos.com/user_management/client_01EXAMPLE');
  });

  it('advertises the issuer it actually mints, so a client can validate iss against it', async () => {
    const { app, store } = createTestApp();
    seedUser(store);

    const doc = (await (
      await app.request('/user_management/client_01EXAMPLE/.well-known/openid-configuration')
    ).json()) as Record<string, string>;

    // Mint a real token through the flow the document advertises, rather than trusting the
    // document about itself: a client fetches discovery precisely to validate `iss`, so the two
    // drifting apart is the failure worth catching.
    const claims = await mintToken(app, '', 'client_01EXAMPLE');

    expect(claims.iss).toBe(doc.issuer);
    expect(claims.aud).toBe('client_01EXAMPLE');
  });
});
