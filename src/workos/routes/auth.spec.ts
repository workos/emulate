import { describe, it, expect, beforeEach, afterEach, setSystemTime } from 'bun:test';
import { createServer, type ApiKeyMap } from '../../core/index.js';
import { createHash } from 'node:crypto';
import { workosPlugin, seedFromConfig } from '../index.js';
import { getWorkOSStore } from '../store.js';
import { STORE_KEYS } from '../constants.js';
import { hashPassword } from '../helpers.js';
import { flagRuleIdFor } from '../flag-context.js';
import type { Store } from '../../core/index.js';
import { wrongTotpCode } from '../totp.test-utils.js';

const apiKeys: ApiKeyMap = { sk_test_auth: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_auth', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

describe('Auth routes', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
  });

  afterEach(() => setSystemTime());

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  /** Exchange `refreshToken` the way a client keeping its session alive would. */
  const refresh = (refreshToken: string, extra: Record<string, unknown> = {}) =>
    app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        ...extra,
      }),
    });

  // Verified by default: the password grant gates an unverified mailbox with
  // email_verification_required, so a fixture for anything other than that gate is a user who
  // has already been through it.
  async function createUser(
    email: string,
    opts?: { password?: string; impersonator?: { email: string; reason: string }; email_verified?: boolean },
  ) {
    const ws = getWorkOSStore(store);
    return ws.users.insert({
      object: 'user',
      name: null,
      email,
      first_name: null,
      last_name: null,
      email_verified: opts?.email_verified ?? true,
      profile_picture_url: null,
      last_sign_in_at: null,
      external_id: null,
      metadata: {},
      locale: null,
      password_hash: null,
      impersonator: opts?.impersonator ?? null,
    });
  }

  function createOrg(name: string, entitlements: string[] = []) {
    return getWorkOSStore(store).organizations.insert({
      object: 'organization',
      name,
      external_id: null,
      metadata: {},
      stripe_customer_id: null,
      allow_profiles_outside_organization: false,
      entitlements,
    });
  }

  /** Invite `email` to `orgId`, returning the invitation including the token a client would use. */
  async function invite(email: string, orgId: string | null, roleSlug?: string) {
    const res = await req('/user_management/invitations', {
      method: 'POST',
      body: JSON.stringify({ email, organization_id: orgId, role_slug: roleSlug }),
    });
    return json(res);
  }

  const readInvitation = async (token: string) => json(await req(`/user_management/invitations/by_token/${token}`));

  const membershipsIn = async (orgId: string) =>
    (await json(await req(`/user_management/organization_memberships?organization_id=${orgId}`))).data;

  /** Create an organization and join `userId` to it, defaulting to an active membership. */
  function joinOrg(
    userId: string,
    name: string,
    opts?: { status?: 'active' | 'inactive' | 'pending'; role?: string; entitlements?: string[] },
  ) {
    const ws = getWorkOSStore(store);
    const org = createOrg(name, opts?.entitlements);
    ws.organizationMemberships.insert({
      object: 'organization_membership',
      organization_id: org.id,
      user_id: userId,
      role: { slug: opts?.role ?? 'member' },
      status: opts?.status ?? 'active',
      external_id: null,
      metadata: {},
    });
    return org;
  }

  function createFlag(slug: string, opts?: { enabled?: boolean; default_value?: boolean }) {
    return getWorkOSStore(store).featureFlags.insert({
      object: 'feature_flag',
      slug,
      name: slug,
      description: null,
      owner: null,
      tags: [],
      default_value: opts?.default_value ?? true,
      enabled: opts?.enabled ?? true,
    });
  }

  function targetFlag(slug: string, resourceId: string, resourceType: 'user' | 'organization' = 'user') {
    const ws = getWorkOSStore(store);
    return ws.flagTargets.insert({
      object: 'flag_target',
      flag_slug: slug,
      resource_id: resourceId,
      resource_type: resourceType,
      enabled: true,
      rule_id: flagRuleIdFor(ws, slug, resourceType),
    });
  }

  /** Decode a JWT payload without verifying — these tests only inspect claims. */
  function decodeJwt(token: string): Record<string, any> {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8'));
  }

  /** Mint a magic auth code for `email` and exchange it, as a client signing in would. */
  async function signInWithMagicAuth(email: string, invitationToken?: string) {
    const magicRes = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
    const { code } = await json(magicRes);
    return app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code,
        email,
        invitation_token: invitationToken,
      }),
    });
  }

  it('authorize redirects with code when user exists', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'auth@test.com' }),
    });

    const res = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&state=mystate',
    );
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    const url = new URL(location);
    expect(url.searchParams.get('code')).toBeTruthy();
    expect(url.searchParams.get('state')).toBe('mystate');
  });

  it('authenticate with password grant', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'pass@test.com', password: 'correct-horse-battery', email_verified: true }),
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'pass@test.com',
        password: 'correct-horse-battery',
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.access_token).toBeDefined();
    expect(body.user.email).toBe('pass@test.com');
    expect(body.authentication_method).toBe('Password');
  });

  it('rejects invalid password', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'bad@test.com', password: 'correct-horse-battery', email_verified: true }),
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'bad@test.com',
        password: 'wrong',
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'invalid_credentials',
      message: "Invalid credentials for 'bad@test.com'.",
    });
  });

  describe('email verification gate', () => {
    const post = (body: unknown) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    /** Sign up unverified and take the password grant's 403 to the verification step. */
    async function gatedSignIn(email: string, extra?: Record<string, unknown>) {
      const user = await json(
        await req('/user_management/users', {
          method: 'POST',
          body: JSON.stringify({ email, password: 'correct-horse-battery' }),
        }),
      );
      const res = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email,
        password: 'correct-horse-battery',
        ...extra,
      });
      return { user, res, body: await json(res) };
    }

    it('refuses an unverified password sign-in with email_verification_required', async () => {
      const { user, res, body } = await gatedSignIn('unverified@test.com');

      expect(res.status).toBe(403);
      expect(body).toMatchObject({
        code: 'email_verification_required',
        pending_authentication_token: expect.any(String),
        email_verification_id: expect.any(String),
        email: 'unverified@test.com',
      });
      // No session, and the user is still unverified: the gate is not a login.
      expect(getWorkOSStore(store).sessions.findBy('user_id', user.id)).toHaveLength(0);
      expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(false);
    });

    it('redeems the pending token with the code the SDK sends, keying the session to password', async () => {
      const { user, body } = await gatedSignIn('verify-me@test.com');
      const verification = await json(await req(`/user_management/email_verification/${body.email_verification_id}`));

      // Exactly what serializeAuthenticateWithEmailVerificationOptions sends: no user_id.
      const res = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        pending_authentication_token: body.pending_authentication_token,
        code: verification.code,
      });

      expect(res.status).toBe(200);
      const authenticated = await json(res);
      expect(authenticated.access_token).toBeDefined();
      expect(authenticated.user.email_verified).toBe(true);
      const [session] = getWorkOSStore(store).sessions.findBy('user_id', user.id);
      expect(session.auth_method).toBe('password');

      // The token is one-time: a replay finds nothing to resolve the user from.
      const replay = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        pending_authentication_token: body.pending_authentication_token,
        code: verification.code,
      });
      expect(replay.status).toBe(400);
      expect((await json(replay)).code).toBe('invalid_pending_authentication_token');
    });

    it('carries an invitation across the gate', async () => {
      const org = createOrg('Gated Corp');
      // The account comes first: inviting an address with no account creates one, without a
      // password, so a sign-up after the invitation would find the email taken.
      const user = await json(
        await req('/user_management/users', {
          method: 'POST',
          body: JSON.stringify({ email: 'invited@test.com', password: 'correct-horse-battery' }),
        }),
      );
      const invitation = await invite('invited@test.com', org.id, 'admin');
      const body = await json(
        await post({
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
          grant_type: 'password',
          email: 'invited@test.com',
          password: 'correct-horse-battery',
          invitation_token: invitation.token,
        }),
      );

      // Not spent by the gate — the client may never come back from a 403.
      expect((await readInvitation(invitation.token)).state).toBe('pending');

      const verification = await json(await req(`/user_management/email_verification/${body.email_verification_id}`));
      const res = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        pending_authentication_token: body.pending_authentication_token,
        code: verification.code,
      });

      expect(res.status).toBe(200);
      expect((await json(res)).organization_id).toBe(org.id);
      expect((await readInvitation(invitation.token)).state).toBe('accepted');
      expect((await membershipsIn(org.id)).map((m: any) => m.user_id)).toEqual([user.id]);
    });

    it('requires the pending token, and does not take a user_id in its place', async () => {
      const user = await createUser('by-id@test.com', { email_verified: false });
      await req(`/user_management/users/${user.id}/email_verification/send`, { method: 'POST' });
      const verification = getWorkOSStore(store).emailVerifications.findBy('user_id', user.id).at(-1)!;

      const missing = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        code: '123456',
      });
      const expected = {
        code: 'invalid_request_parameters',
        message: 'Validation failed',
        errors: [
          {
            code: 'pending_authentication_token_string_required',
            message: 'Pending Authentication Token must be a non-empty string.',
          },
        ],
      };
      expect(missing.status).toBe(422);
      expect(await json(missing)).toEqual(expected);

      // Production's request schema for this grant has no user_id, so a call that leaned on one
      // against the emulator would fail there: it is not read here either.
      const byId = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        user_id: user.id,
        code: verification.code,
      });
      expect(byId.status).toBe(422);
      expect(await json(byId)).toEqual(expected);
      expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(false);
    });

    it('refuses a pending token another step issued, without consuming it', async () => {
      const { user, body: gate } = await gatedSignIn('wrong-step@test.com');
      const verification = await json(await req(`/user_management/email_verification/${gate.email_verification_id}`));
      // Two organizations, so the token the gate issued would — if accepted — let the
      // organization-selection grant mint a session for a mailbox nobody has proven.
      joinOrg(user.id, 'Step One');
      const second = joinOrg(user.id, 'Step Two');

      const skipped = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: gate.pending_authentication_token,
        organization_id: second.id,
      });
      expect(skipped.status).toBe(400);
      // Production's body here carries the message alone: no code.
      expect(await json(skipped)).toEqual({
        message: 'The pending_authentication_token is not valid for this request.',
      });
      expect(getWorkOSStore(store).sessions.findBy('user_id', user.id)).toHaveLength(0);

      // The MFA grant will not take it either.
      const asMfa = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        pending_authentication_token: gate.pending_authentication_token,
        authentication_challenge_id: 'auth_challenge_whatever',
        code: '123456',
      });
      expect(asMfa.status).toBe(400);
      expect(await json(asMfa)).toEqual({
        message: 'The pending_authentication_token is not valid for this request.',
      });

      // Neither refusal spent the token: the step it was issued for still completes.
      const res = await post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        pending_authentication_token: gate.pending_authentication_token,
        code: verification.code,
      });
      expect(res.status).toBe(403);
      expect((await json(res)).code).toBe('organization_selection_required');
    });

    // The grant's failures are production's one-time-code family, naming the email: a wrong code
    // counts, three of them lock the code, a redeemed code stays redeemed, and only the latest
    // code sent to the user is compared.
    const verifyWith = (token: string, code: string) =>
      post({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        pending_authentication_token: token,
        code,
      });
    const latestVerificationFor = (userId: string) =>
      getWorkOSStore(store).emailVerifications.findBy('user_id', userId).at(-1)!;
    /** The response has no code, as in production, so the code comes from the store. */
    const sendCode = async (userId: string) => {
      await req(`/user_management/users/${userId}/email_verification/send`, { method: 'POST' });
      return latestVerificationFor(userId).code;
    };
    /** The token the password gate would have issued for the user, minted directly so a test can hold several. */
    let minted = 0;
    const gateTokenFor = (userId: string) => {
      const token = `pending_gate_${++minted}`;
      store.setData(`pending_auth:${token}`, {
        user_id: userId,
        organization_id: null,
        auth_method: 'Password',
        reason: 'EmailVerification',
      });
      return token;
    };

    it('locks the code after three wrong codes, naming the email', async () => {
      const { user, body } = await gatedSignIn('locked@test.com');
      const verification = await json(await req(`/user_management/email_verification/${body.email_verification_id}`));
      const attempt = (code: string) =>
        post({
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
          grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
          pending_authentication_token: body.pending_authentication_token,
          code,
        });

      for (let n = 1; n <= 3; n++) {
        const res = await attempt('000000');
        expect(res.status, `attempt ${n}`).toBe(400);
        expect(await json(res)).toEqual({ code: 'invalid_one_time_code', message: 'Invalid one-time code' });
      }
      const res = await attempt(verification.code);
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        code: 'one_time_code_too_many_attempts',
        message: "One-time code for 'locked@test.com' has had too many failed attempts.",
      });
      // The pending token survives a locked code: a fresh code finishes the same login.
      expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(false);
      const fresh = await sendCode(user.id);
      expect(
        (
          await post({
            client_id: 'client_test',
            client_secret: 'sk_test_auth',
            grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
            pending_authentication_token: body.pending_authentication_token,
            code: fresh,
          })
        ).status,
      ).toBe(200);
    });

    it('refuses a redeemed code as one_time_code_previously_used', async () => {
      const user = await createUser('reused@test.com', { email_verified: false });
      const code = await sendCode(user.id);
      expect((await verifyWith(gateTokenFor(user.id), code)).status).toBe(200);

      // On a second login's token, since the first one was spent with the code.
      const res = await verifyWith(gateTokenFor(user.id), code);
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        code: 'one_time_code_previously_used',
        message: "One-time code for 'reused@test.com' was previously used.",
      });
    });

    it('compares against the latest code sent, and reports expiry by name', async () => {
      const user = await createUser('latest@test.com', { email_verified: false });
      const token = gateTokenFor(user.id);
      const ws = getWorkOSStore(store);
      // Known codes, since two random six-digit codes can coincide.
      await sendCode(user.id);
      ws.emailVerifications.update(latestVerificationFor(user.id).id, { code: '111111' });
      await sendCode(user.id);
      const latest = latestVerificationFor(user.id);
      ws.emailVerifications.update(latest.id, { code: '222222' });
      expect((await json(await verifyWith(token, '111111'))).code).toBe('invalid_one_time_code');

      ws.emailVerifications.update(latest.id, { expires_at: new Date(Date.now() - 1000).toISOString() });
      const res = await verifyWith(token, '222222');
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        code: 'one_time_code_expired',
        message: "One-time code for 'latest@test.com' has expired.",
      });
    });

    it('answers 404 for a user never sent a code', async () => {
      const user = await createUser('never@test.com', { email_verified: false });
      expect((await verifyWith(gateTokenFor(user.id), '123456')).status).toBe(404);
    });
  });

  it('authorization_code grant flow', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'code@test.com' }),
    });

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code',
    );
    const location = authRes.headers.get('location')!;
    const code = new URL(location).searchParams.get('code')!;

    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    expect(body.access_token).toBeDefined();
    // authorization_code is an OAuth grant. The hosted flow carries no provider info, so with no
    // oauth_provider configured on the user the emulator omits authentication_method rather than
    // emitting the (non-spec) internal 'OAuth' category or inventing a provider.
    expect(body.authentication_method).toBeUndefined();
  });

  it('authorization_code grant reports the user configured oauth_provider', async () => {
    const ws = getWorkOSStore(store);
    ws.users.insert({
      object: 'user',
      name: null,
      email: 'msft@test.com',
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
      oauth_provider: 'MicrosoftOAuth',
    });

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=msft@test.com',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    // A spec-valid provider was explicitly configured, so it flows through verbatim.
    expect(body.authentication_method).toBe('MicrosoftOAuth');
    // ...and the internal field never leaks into the user object.
    expect(body.user.oauth_provider).toBeUndefined();
  });

  it('authorize rejects non-localhost redirect_uri', async () => {
    const res = await app.request(
      '/user_management/authorize?redirect_uri=https://evil.example.com/callback&response_type=code',
    );
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.code).toBe('invalid_redirect_uri');
  });

  it('authorize allows 127.0.0.1 redirect_uri', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'ip@test.com' }),
    });

    const res = await app.request(
      '/user_management/authorize?redirect_uri=http://127.0.0.1:5000/callback&response_type=code',
    );
    expect(res.status).toBe(302);
  });

  // --- login_hint tests ---

  it('authorize with login_hint selects correct user', async () => {
    await createUser('first@test.com');
    await createUser('second@test.com');

    const res = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&login_hint=second@test.com',
    );
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    const code = new URL(location).searchParams.get('code')!;

    // Exchange code and verify the correct user
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    const body = await json(tokenRes);
    expect(body.user.email).toBe('second@test.com');
  });

  it('authorize with unknown login_hint redirects with error', async () => {
    await createUser('exists@test.com');

    const res = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&login_hint=nope@test.com&state=s1',
    );
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    const url = new URL(location);
    expect(url.searchParams.get('error')).toBe('user_not_found');
    expect(url.searchParams.get('state')).toBe('s1');
  });

  // --- Refresh token tests ---

  it('refresh_token grant returns new tokens and invalidates the old one after the grace period', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'refresh@test.com', password: 'correct-horse-battery', email_verified: true }),
    });

    // Authenticate to get a refresh token
    const authRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'refresh@test.com',
        password: 'correct-horse-battery',
      }),
    });
    const authBody = await json(authRes);
    const oldRefresh = authBody.refresh_token;
    expect(oldRefresh).toBeDefined();
    expect(authBody.authentication_method).toBe('Password');

    // Use refresh token
    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token: oldRefresh,
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = await json(refreshRes);
    expect(refreshBody.access_token).toBeDefined();
    expect(refreshBody.refresh_token).toBeDefined();
    expect(refreshBody.refresh_token).not.toBe(oldRefresh);
    // A refresh reuses the session, so it echoes the original method ('Password') rather than the
    // grant's internal 'OAuth' category — which would otherwise drop the field for this user.
    expect(refreshBody.authentication_method).toBe('Password');

    // Using the rotated token proves the client received the rotation; 30 seconds after that the
    // old token is terminally invalid.
    await refresh(refreshBody.refresh_token);
    setSystemTime(new Date(Date.now() + 31_000));
    const retryRes = await refresh(oldRefresh);
    expect(retryRes.status).toBe(400);
    const retryBody = await json(retryRes);
    expect(retryBody.error).toBe('invalid_grant');
    expect(retryBody.error_description).toBe('Refresh token already exchanged.');
  });

  it('replaying a just-exchanged refresh token within the grace period converges on the same rotation', async () => {
    const user = await createUser('replay@test.com');
    const org = joinOrg(user.id, 'Replay Corp');
    const signIn = await json(await signInWithMagicAuth('replay@test.com'));
    const ws = getWorkOSStore(store);
    const sessionsCreated = () => ws.events.all().filter((e) => e.event === 'session.created').length;
    expect(sessionsCreated()).toBe(1);

    // Two concurrent refreshes of the same token — a hot reload firing several requests at once —
    // started before either is awaited. The handler has no await between looking the token up
    // and rotating it today, so the overlap is exactly what this has to keep guarding.
    const [firstRes, secondRes] = await Promise.all([refresh(signIn.refresh_token), refresh(signIn.refresh_token)]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
    const first = await json(firstRes);
    const replay = await json(secondRes);

    // The replay returns the same rotated refresh token as the first exchange...
    expect(replay.refresh_token).toBe(first.refresh_token);
    expect(replay.refresh_token).not.toBe(signIn.refresh_token);
    // ...with the same user and organization context, reported like any refresh...
    expect(replay.user.id).toBe(user.id);
    expect(replay.organization_id).toBe(org.id);
    expect(first.organization_id).toBe(org.id);
    expect(replay.authentication_method).toBe('MagicAuth');
    // ...and a freshly minted access token for the same session.
    expect(replay.access_token).not.toBe(first.access_token);
    expect(decodeJwt(replay.access_token).sid).toBe(decodeJwt(signIn.access_token).sid);
    expect(decodeJwt(first.access_token).sid).toBe(decodeJwt(signIn.access_token).sid);

    // Neither exchange is a fresh login: one session, one session.created, no extra tokens.
    expect(ws.sessions.all()).toHaveLength(1);
    expect(sessionsCreated()).toBe(1);
    expect(ws.events.all().filter((e) => e.event.startsWith('authentication.'))).toHaveLength(1);
    expect(ws.refreshTokens.all()).toHaveLength(2);
  });

  it('rejects a replay once its successor was used more than the grace period ago, while the live token still works', async () => {
    await createUser('late-replay@test.com');
    const signIn = await json(await signInWithMagicAuth('late-replay@test.com'));
    const rotated = await json(await refresh(signIn.refresh_token));
    // Using the rotated token is what starts the original token's window, as in production: a
    // client that has refreshed with the new token has proved it received the rotation.
    const next = await json(await refresh(rotated.refresh_token));

    setSystemTime(new Date(Date.now() + 31_000));

    const replay = await refresh(signIn.refresh_token);
    expect(replay.status).toBe(400);
    expect(await json(replay)).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token already exchanged.',
    });
    // The row is kept rather than deleted on the failed replay, so a second replay fails the same
    // way instead of as an unknown token.
    const again = await refresh(signIn.refresh_token);
    expect(again.status).toBe(400);
    expect(await json(again)).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token already exchanged.',
    });
    expect(getWorkOSStore(store).refreshTokens.findOneBy('token', signIn.refresh_token)).toBeDefined();

    // The live token still rotates, and that rotation sweeps the original token (its successor
    // was used more than 30 seconds ago) but not `rotated`, whose successor was used just now.
    const live = await refresh(next.refresh_token);
    expect(live.status).toBe(200);
    expect((await json(live)).refresh_token).not.toBe(next.refresh_token);
    const tokens = getWorkOSStore(store).refreshTokens;
    expect(tokens.findOneBy('token', signIn.refresh_token)).toBeUndefined();
    expect(tokens.findOneBy('token', rotated.refresh_token)).toBeDefined();
  });

  it('a retired token whose successor was never used still replays after the grace period', async () => {
    await createUser('lost-response@test.com');
    const signIn = await json(await signInWithMagicAuth('lost-response@test.com'));
    const rotated = await json(await refresh(signIn.refresh_token));

    // The rotation response never reached the client, so it comes back with the old token well
    // past 30 seconds. Its successor has never been used, so nothing has started its window and
    // production replays it however long ago it was exchanged.
    setSystemTime(new Date(Date.now() + 10 * 60_000));

    const replay = await refresh(signIn.refresh_token);
    expect(replay.status).toBe(200);
    const body = await json(replay);
    expect(body.refresh_token).toBe(rotated.refresh_token);
    expect(decodeJwt(body.access_token).sid).toBe(decodeJwt(signIn.access_token).sid);
    expect(getWorkOSStore(store).refreshTokens.all()).toHaveLength(2);
  });

  it('refuses a retired token past its own expiry even while its successor is unused', async () => {
    await createUser('expired-replay@test.com');
    const signIn = await json(await signInWithMagicAuth('expired-replay@test.com'));
    const rotated = await json(await refresh(signIn.refresh_token));
    const tokens = getWorkOSStore(store).refreshTokens;
    const retired = tokens.findOneBy('token', signIn.refresh_token)!;
    tokens.update(retired.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });

    // Its successor is unused, which on its own would replay forever; its own lifetime still bounds it.
    const replay = await refresh(signIn.refresh_token);
    expect(replay.status).toBe(400);
    expect(await json(replay)).toEqual({ error: 'invalid_grant', error_description: 'Refresh token has expired.' });
    expect(tokens.findOneBy('token', signIn.refresh_token)).toBeUndefined();
    // The successor is untouched and still rotates.
    expect((await refresh(rotated.refresh_token)).status).toBe(200);
  });

  it('a replay several rotations behind converges on the newest token in the chain', async () => {
    await createUser('chain@test.com');
    const signIn = await json(await signInWithMagicAuth('chain@test.com'));
    const tokenA = signIn.refresh_token;
    const { refresh_token: tokenB } = await json(await refresh(tokenA));
    const { refresh_token: tokenC } = await json(await refresh(tokenB));
    expect(new Set([tokenA, tokenB, tokenC]).size).toBe(3);

    const replayA = await refresh(tokenA);
    expect(replayA.status).toBe(200);
    expect((await json(replayA)).refresh_token).toBe(tokenC);

    const replayB = await refresh(tokenB);
    expect(replayB.status).toBe(200);
    expect((await json(replayB)).refresh_token).toBe(tokenC);

    // A rotation sweeps the retired links that can never be replayed again rather than leaving a
    // row behind per refresh. A goes: its successor B was exchanged more than 30 seconds ago. B
    // stays: its successor C is only being exchanged now, so a request still in flight carrying
    // B converges on D.
    setSystemTime(new Date(Date.now() + 31_000));
    const { refresh_token: tokenD } = await json(await refresh(tokenC));
    const remaining = getWorkOSStore(store)
      .refreshTokens.all()
      .map((t) => t.token)
      .sort();
    expect(remaining).toEqual([tokenB, tokenC, tokenD].sort());
    expect((await json(await refresh(tokenB))).refresh_token).toBe(tokenD);
  });

  it('retires a token more than 50 rotations behind rather than walking the whole chain', async () => {
    await createUser('deep-chain@test.com');
    const signIn = await json(await signInWithMagicAuth('deep-chain@test.com'));
    const tokens = [signIn.refresh_token];
    for (let i = 0; i < 51; i++) {
      tokens.push((await json(await refresh(tokens[tokens.length - 1]))).refresh_token);
    }
    const newest = tokens[tokens.length - 1];

    // 51 links after the first token: too many generations behind to be a straggler.
    const tooFar = await refresh(tokens[0]);
    expect(tooFar.status).toBe(400);
    expect(await json(tooFar)).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token already exchanged.',
    });

    // 50 links after the second: the cap is inclusive, as in production.
    const atCap = await refresh(tokens[1]);
    expect(atCap.status).toBe(200);
    expect((await json(atCap)).refresh_token).toBe(newest);
  });

  it('a replay for a revoked session fails like any refresh of that session', async () => {
    await createUser('revoked-replay@test.com');
    const signIn = await json(await signInWithMagicAuth('revoked-replay@test.com'));
    const tokenA = signIn.refresh_token;
    const { refresh_token: tokenB } = await json(await refresh(tokenA));
    const { refresh_token: tokenC } = await json(await refresh(tokenB));
    expect(getWorkOSStore(store).refreshTokens.all()).toHaveLength(3);

    const revoke = await req('/user_management/sessions/revoke', {
      method: 'POST',
      body: JSON.stringify({ session_id: decodeJwt(signIn.access_token).sid }),
    });
    expect(revoke.status).toBe(200);

    const replay = await refresh(tokenA);
    expect(replay.status).toBe(400);
    expect(await json(replay)).toEqual({ error: 'invalid_grant', error_description: 'Invalid refresh token.' });
    // The whole chain goes with the session — including B, which was never presented — since
    // no rotation will ever sweep a session that cannot refresh again.
    expect(getWorkOSStore(store).refreshTokens.all()).toHaveLength(0);

    const live = await refresh(tokenC);
    expect(live.status).toBe(400);
    expect(await json(live)).toEqual({ error: 'invalid_grant', error_description: 'Invalid refresh token.' });
  });

  it('a replay that switches organization mints for it without moving the returned token', async () => {
    const user = await createUser('replay-switch@test.com');
    const orgX = joinOrg(user.id, 'Replay X');
    const signIn = await json(await signInWithMagicAuth('replay-switch@test.com'));
    expect(signIn.organization_id).toBe(orgX.id);
    // Joined after sign-in so the session starts scoped to X; only an explicit organization_id
    // moves it, as the unscoped-refresh test above establishes.
    const orgY = joinOrg(user.id, 'Replay Y', { role: 'admin' });

    const rotated = await json(await refresh(signIn.refresh_token));
    expect(rotated.organization_id).toBe(orgX.id);

    // A replay inside the grace period that also asks for a different organization.
    const switched = await refresh(signIn.refresh_token, { organization_id: orgY.id });
    expect(switched.status).toBe(200);
    const switchedBody = await json(switched);
    expect(switchedBody.refresh_token).toBe(rotated.refresh_token);
    expect(switchedBody.organization_id).toBe(orgY.id);
    const claims = decodeJwt(switchedBody.access_token);
    expect(claims.org_id).toBe(orgY.id);
    expect(claims.role).toBe('admin');
    expect(claims.sid).toBe(decodeJwt(signIn.access_token).sid);

    // The switch does not persist: production's replay returns before the exchange hook that
    // records the session's organization, so a plain refresh of the token it handed back is back
    // on X.
    const next = await json(await refresh(rotated.refresh_token));
    expect(next.organization_id).toBe(orgX.id);
    expect(decodeJwt(next.access_token).org_id).toBe(orgX.id);
  });

  it('rejects invalid refresh token', async () => {
    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token: 'bogus_token',
      }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toEqual({ error: 'invalid_grant', error_description: 'Invalid refresh token.' });
  });

  it('fails an expired refresh token OAuth-style, with its own description', async () => {
    await createUser('staletoken@test.com');
    const auth = await json(await signInWithMagicAuth('staletoken@test.com'));

    const ws = getWorkOSStore(store);
    const stored = ws.refreshTokens.findOneBy('token', auth.refresh_token)!;
    ws.refreshTokens.update(stored.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token: auth.refresh_token,
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_grant', error_description: 'Refresh token has expired.' });
  });

  it('fails refresh OAuth-style when the user behind the token was deleted', async () => {
    await createUser('deleted@test.com');
    const auth = await json(await signInWithMagicAuth('deleted@test.com'));
    getWorkOSStore(store).users.delete(auth.user.id);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token: auth.refresh_token,
      }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toEqual({ error: 'invalid_grant', error_description: 'Invalid refresh token.' });
  });

  it('fails an unknown authorization code OAuth-style', async () => {
    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code: 'bogus',
      }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toEqual({
      error: 'invalid_grant',
      error_description: "The code 'bogus' has expired or is invalid.",
    });
  });

  // Production does not distinguish unknown from expired here, so a code that was real and aged
  // out has to be indistinguishable from one that never existed — same OAuth shape, same code,
  // same description. A client that can tell them apart locally is reading a difference that
  // production will not give it.
  it('fails an expired authorization code exactly like an unknown one', async () => {
    await createUser('stalecode@test.com');
    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    const ws = getWorkOSStore(store);
    const stored = ws.authCodes.findOneBy('code', code)!;
    ws.authCodes.update(stored.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      error: 'invalid_grant',
      error_description: `The code '${code}' has expired or is invalid.`,
    });
  });

  // The third grant to need this, and the one an AuthKit callback takes. Deleting a user does not
  // cascade to its authorization codes, so the code outlives the user; before the guard the shared
  // lookup answered a 404, which is the bare {message} the spec shapes 404s as — nothing for a
  // client matching on invalid_grant, on the path authkit-nextjs uses to end a dead session.
  it('fails an authorization code OAuth-style when its user was deleted', async () => {
    const user = await createUser('codegone@test.com');
    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    // Through the route, so the test breaks if a future cascade starts collecting auth codes.
    const del = await req(`/user_management/users/${user.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      error: 'invalid_grant',
      error_description: `The code '${code}' has expired or is invalid.`,
    });

    const ws = getWorkOSStore(store);
    // Unspent, like the device code's twin of this: polling or retrying cannot fix it, so the
    // caller should not pay their code for the answer.
    expect(ws.authCodes.findOneBy('code', code)).toBeDefined();
    // And it reports the failure, which the 404 path skipped — every other authorization_code
    // failure emits this event.
    const [event] = ws.events.all().filter((e) => e.event === 'authentication.oauth_failed');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'oauth',
      status: 'failed',
      error: { code: 'invalid_grant', message: `The code '${code}' has expired or is invalid.` },
    });
  });

  // Production validates the body with its ValidationWithErrorCodePipe before any grant runs: a
  // missing or empty required field is a 422 naming every such field, in the order the grant's
  // DTO declares them, and the Node SDK raises UnprocessableEntityException rather than
  // OauthException. The base body goes first, so a missing grant_type is reported on its own.
  describe('body validation', () => {
    const post = (payload: Record<string, unknown>) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'client_test', client_secret: 'sk_test_auth', ...payload }),
      });
    const failed = (errors: Array<{ code: string; message: string }>) => ({
      code: 'invalid_request_parameters',
      message: 'Validation failed',
      errors,
    });
    const nonEmpty = (field: string, title: string) => ({
      code: `${field}_string_required`,
      message: `${title} must be a non-empty string.`,
    });

    it('reports a missing grant_type as a missing string, before the grant fields', async () => {
      for (const payload of [{ code: 'whatever' }, { grant_type: '', code: 'whatever' }, { grant_type: null }]) {
        const res = await post(payload);
        expect(res.status).toBe(422);
        expect(await json(res)).toEqual(failed([nonEmpty('grant_type', 'Grant Type')]));
      }
    });

    it('names every missing field of the grant, in its DTO order', async () => {
      const cases: Array<[Record<string, unknown>, Array<{ code: string; message: string }>]> = [
        [{ grant_type: 'authorization_code' }, [nonEmpty('code', 'Code')]],
        [{ grant_type: 'password', email: 'nobody@test.com' }, [nonEmpty('password', 'Password')]],
        [{ grant_type: 'password' }, [nonEmpty('email', 'Email'), nonEmpty('password', 'Password')]],
        [
          { grant_type: 'urn:workos:oauth:grant-type:mfa-totp' },
          [
            nonEmpty('code', 'Code'),
            nonEmpty('authentication_challenge_id', 'Authentication Challenge Id'),
            nonEmpty('pending_authentication_token', 'Pending Authentication Token'),
          ],
        ],
        [
          { grant_type: 'urn:workos:oauth:grant-type:organization-selection', organization_id: 'org_x' },
          [nonEmpty('pending_authentication_token', 'Pending Authentication Token')],
        ],
        [
          { grant_type: 'urn:workos:oauth:grant-type:magic-auth:code', email: 'nobody@test.com' },
          [nonEmpty('code', 'Code')],
        ],
        [{ grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }, [nonEmpty('device_code', 'Device Code')]],
        // Unimplemented grants still validate their DTO first.
        [
          { grant_type: 'urn:workos:oauth:grant-type:email-completion' },
          [nonEmpty('email', 'Email'), nonEmpty('email_completion_token', 'Email Completion Token')],
        ],
      ];
      for (const [payload, errors] of cases) {
        const res = await post(payload);
        expect(res.status).toBe(422);
        expect(await json(res)).toEqual(failed(errors));
      }
    });

    it('reports a wrong type and an empty optional field the way class-validator does', async () => {
      const wrongType = await post({ grant_type: 'password', email: 'nobody@test.com', password: 5 });
      expect(await json(wrongType)).toEqual(
        failed([{ code: 'password_string_required', message: 'Password must be a string.' }]),
      );

      const emptyOptional = await post({
        grant_type: 'password',
        email: 'nobody@test.com',
        password: 'x',
        invitation_token: '',
      });
      expect(await json(emptyOptional)).toEqual(failed([nonEmpty('invitation_token', 'Invitation Token')]));

      // The base DTO's context fields are validated first, on their own.
      const context = await post({ grant_type: 'password', ip_address: '' });
      expect(await json(context)).toEqual(failed([nonEmpty('ip_address', 'Ip Address')]));
    });

    it('holds the password grant to a valid email, and Magic Auth to its own email error', async () => {
      // validator.js's `isEmail` rule, which production's DTO applies: a domain needs an
      // alphabetic TLD and whole labels without underscores or edge hyphens (all refused live).
      for (const email of [
        'not-an-email',
        'alice@example',
        'alice@.com',
        'alice@example..com',
        'a@b.c',
        'alice@localhost',
        'alice@example.org.',
        'alice@-bad.org',
        'alice@exa_mple.org',
        '.alice@example.org',
        'john"doe@example.org',
      ]) {
        const malformed = await post({ grant_type: 'password', email, password: 'x' });
        expect(malformed.status, email).toBe(422);
        expect(await json(malformed), email).toEqual(
          failed([{ code: 'email_required', message: 'Email must be a valid email address.' }]),
        );
      }
      // Case, a subdomain and a quoted local part pass validation and reach the credential check,
      // as live.
      for (const email of ['Alice@Example.ORG', 'alice@sub.example.org', '"john doe"@example.org', '""@example.org']) {
        const shaped = await post({ grant_type: 'password', email, password: 'x' });
        expect(shaped.status, email).toBe(400);
        expect((await json(shaped)).code, email).toBe('invalid_credentials');
      }

      // Magic Auth's DTO lists IsEmail first, so even an absent address reports as an invalid one,
      // and none at all is checked once user_id names the user.
      const missing = await post({ grant_type: 'urn:workos:oauth:grant-type:magic-auth:code', code: '123456' });
      expect(await json(missing)).toEqual(
        failed([{ code: 'email_required', message: 'Email must be a valid email address.' }]),
      );
      const byId = await post({
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code: '123456',
        user_id: 'user_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      });
      expect(byId.status).toBe(404);
    });

    it('leaves a missing refresh_token to the grant, as production does', async () => {
      const res = await post({ grant_type: 'refresh_token' });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ error: 'invalid_request', error_description: 'Missing refresh token.' });
      // An empty one is the DTO's to refuse.
      expect(await json(await post({ grant_type: 'refresh_token', refresh_token: '' }))).toEqual(
        failed([nonEmpty('refresh_token', 'Refresh Token')]),
      );
    });

    // A grant production accepts but the emulator does not implement is the one failure left
    // on this path once its body validates, and it keeps the spec's code for this endpoint —
    // `unsupported_grant_type` appears only under /sso/token.
    it('reports an unimplemented grant OAuth-style once its body validates', async () => {
      const unimplemented = await post({
        grant_type: 'urn:workos:oauth:grant-type:email-completion',
        email: 'nobody@test.com',
        email_completion_token: 'token',
      });
      expect(unimplemented.status).toBe(400);
      expect(await json(unimplemented)).toEqual({
        error: 'invalid_request',
        error_description: 'The grant type is not supported: urn:workos:oauth:grant-type:email-completion',
      });
    });
  });

  // Production runs its guards before the body is validated or any grant reads it
  // (USERLAND_AUTHENTICATE_GUARDS): a request names its client, and proves it with a secret, a
  // PKCE verifier, or a grant that is a credential of its own. The emulator has one environment,
  // so any id in the `client_` form names it.
  describe('client credentials', () => {
    const post = (payload: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify(payload),
      });
    const password = { grant_type: 'password', email: 'creds@test.com', password: 'correct-horse-battery' };
    const invalidSecret = { error: 'invalid_client', error_description: 'Invalid client secret.' };

    beforeEach(async () => {
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'creds@test.com', password: 'correct-horse-battery', email_verified: true }),
      });
    });

    it('requires client_id before anything else, the body included', async () => {
      const expected = { error: 'invalid_request', error_description: 'Missing required parameter: client_id.' };
      const res = await post({ ...password, client_secret: 'sk_test_auth' });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual(expected);
      // A request with no grant_type either is a client failure first, not a 422.
      expect(await json(await post({ client_secret: 'sk_test_auth' }))).toEqual(expected);
    });

    it('refuses a client_id that is not one', async () => {
      const res = await post({ ...password, client_id: 'not-a-client', client_secret: 'sk_test_auth' });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ error: 'invalid_client', error_description: 'Invalid client id.' });
    });

    it('requires a client_secret the environment knows, and reports a missing one as invalid', async () => {
      for (const payload of [
        { ...password, client_id: 'client_test' },
        { ...password, client_id: 'client_test', client_secret: '' },
        { ...password, client_id: 'client_test', client_secret: 'sk_test_unknown' },
        // A plain-object lookup would find Object.prototype's.
        { ...password, client_id: 'client_test', client_secret: 'constructor' },
      ]) {
        const res = await post(payload);
        expect(res.status).toBe(400);
        expect(await json(res)).toEqual(invalidSecret);
      }
      // An API key in the Authorization header is not the client secret.
      const bearer = await post({ ...password, client_id: 'client_test' }, { Authorization: 'Bearer sk_test_auth' });
      expect(await json(bearer)).toEqual(invalidSecret);
    });

    it('refuses an expired API key as the client secret', async () => {
      const server = createServer(workosPlugin, {
        port: 0,
        baseUrl: 'http://localhost:0',
        apiKeys: { ...apiKeys, sk_test_old: { environment: 'test', expiresAt: '2000-01-01T00:00:00.000Z' } },
      });
      const res = await server.app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...password, client_id: 'client_test', client_secret: 'sk_test_old' }),
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual(invalidSecret);
    });

    it('lets a refresh_token grant through without a secret, but not with a wrong one', async () => {
      const signIn = await json(await post({ ...password, client_id: 'client_test', client_secret: 'sk_test_auth' }));
      const refreshed = await post({
        grant_type: 'refresh_token',
        refresh_token: signIn.refresh_token,
        client_id: 'client_test',
      });
      expect(refreshed.status).toBe(200);
      const next = (await json(refreshed)).refresh_token;

      const wrong = await post({
        grant_type: 'refresh_token',
        refresh_token: next,
        client_id: 'client_test',
        client_secret: 'sk_test_unknown',
      });
      expect(wrong.status).toBe(400);
      expect(await json(wrong)).toEqual(invalidSecret);
      // The guard failed before the grant ran, so the token is still live.
      expect((await post({ grant_type: 'refresh_token', refresh_token: next, client_id: 'client_test' })).status).toBe(
        200,
      );
    });

    it('lets a device_code grant through with the client id alone', async () => {
      const start = await req('/user_management/authorize/device', {
        method: 'POST',
        body: JSON.stringify({ client_id: 'client_device' }),
      });
      const { device_code } = await json(start);
      const res = await post({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
        client_id: 'client_device',
      });
      // Past the guards: the emulator auto-approves the device with the first user, so the grant
      // answers a session rather than a client failure.
      expect(res.status).toBe(200);
      expect((await json(res)).user.email).toBe('creds@test.com');
    });

    it('lets a verified PKCE verifier stand in for the secret on authorization_code', async () => {
      const user = await createUser('pkce-creds@test.com');
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      getWorkOSStore(store).authCodes.insert({
        object: 'authorization_code',
        code: 'pkce-creds',
        user_id: user.id,
        organization_id: null,
        client_id: 'client_test',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      } as never);

      const res = await post({
        grant_type: 'authorization_code',
        code: 'pkce-creds',
        code_verifier: verifier,
        client_id: 'client_test',
      });
      expect(res.status).toBe(200);
    });

    it('refuses a verifier for a code that carries no challenge, an unknown code included', async () => {
      const user = await createUser('pkce-none@test.com');
      getWorkOSStore(store).authCodes.insert({
        object: 'authorization_code',
        code: 'plain-code',
        user_id: user.id,
        organization_id: null,
        client_id: 'client_test',
        code_challenge: null,
        code_challenge_method: null,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      } as never);

      for (const code of ['plain-code', 'unknown-code']) {
        const res = await post({
          grant_type: 'authorization_code',
          code,
          code_verifier: 'anything',
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
        });
        expect(res.status).toBe(400);
        expect(await json(res)).toEqual({ error: 'invalid_grant', error_description: 'Invalid code verifier.' });
      }
      // The guard spends nothing.
      expect(getWorkOSStore(store).authCodes.findOneBy('code', 'plain-code')).toBeDefined();
    });

    it('checks the verifier before the secret', async () => {
      const user = await createUser('pkce-order@test.com');
      getWorkOSStore(store).authCodes.insert({
        object: 'authorization_code',
        code: 'pkce-order',
        user_id: user.id,
        organization_id: null,
        client_id: 'client_test',
        code_challenge: 'a-challenge-no-verifier-will-hash-to',
        code_challenge_method: 'S256',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      } as never);
      const res = await post({
        grant_type: 'authorization_code',
        code: 'pkce-order',
        code_verifier: 'wrong',
        client_id: 'client_test',
        client_secret: 'sk_test_unknown',
      });
      expect(await json(res)).toEqual({ error: 'invalid_grant', error_description: 'Invalid code verifier.' });
    });

    it("keeps hosted AuthKit's alias on the API key alone", async () => {
      const res = await app.request('/x/authkit/users/authenticate', {
        method: 'POST',
        headers,
        body: JSON.stringify(password),
      });
      expect(res.status).toBe(200);
    });

    // PKCE binds the code to the client that asked for it; that is not a client credential, so
    // the alias's exemption from client_id and client_secret does not extend to it.
    it('holds the alias to the PKCE verifier of a challenge-bound code', async () => {
      const user = await createUser('pkce-alias@test.com');
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      getWorkOSStore(store).authCodes.insert({
        object: 'authorization_code',
        code: 'pkce-alias',
        user_id: user.id,
        organization_id: null,
        client_id: 'client_test',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      } as never);
      const alias = (payload: Record<string, unknown>) =>
        app.request('/x/authkit/users/authenticate', { method: 'POST', headers, body: JSON.stringify(payload) });

      const without = await alias({ grant_type: 'authorization_code', code: 'pkce-alias' });
      expect(without.status).toBe(400);
      expect(await json(without)).toEqual({ error: 'invalid_grant', error_description: 'Invalid code verifier.' });
      // The guard spends nothing.
      expect(getWorkOSStore(store).authCodes.findOneBy('code', 'pkce-alias')).toBeDefined();

      const wrong = await alias({ grant_type: 'authorization_code', code: 'pkce-alias', code_verifier: 'wrong' });
      expect(await json(wrong)).toEqual({ error: 'invalid_grant', error_description: 'Invalid code verifier.' });

      const right = await alias({ grant_type: 'authorization_code', code: 'pkce-alias', code_verifier: verifier });
      expect(right.status).toBe(200);
      expect((await json(right)).user.email).toBe('pkce-alias@test.com');
    });
  });

  // Production validates grant_type against its public list before any grant runs, so a name
  // outside it is a 422 whose one error spells the list out — the body here is production's
  // verbatim. The legacy magic-auth and email-verification names without the `:code` suffix are
  // outside it, and were accepted here until now.
  it('rejects a grant_type production does not list with its 422, legacy names included', async () => {
    const post = (payload: Record<string, unknown>) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'client_test', client_secret: 'sk_test_auth', ...payload }),
      });
    const expected = {
      code: 'invalid_request_parameters',
      message: 'Validation failed',
      errors: [
        {
          code: 'grant_type_required',
          message:
            'grant_type must be one of the following values: authorization_code, password, refresh_token, urn:workos:oauth:grant-type:magic-auth:code, urn:workos:oauth:grant-type:email-verification:code, urn:workos:oauth:grant-type:mfa-totp, urn:workos:oauth:grant-type:organization-selection, urn:workos:oauth:grant-type:radar-email-challenge:code, urn:workos:oauth:grant-type:radar-sms-challenge:code, urn:workos:oauth:grant-type:email-completion, urn:ietf:params:oauth:grant-type:device_code',
        },
      ],
    };

    const nonsense = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:nonsense',
    });
    expect(nonsense.status).toBe(422);
    expect(await json(nonsense)).toEqual(expected);

    const user = await createUser('legacy-name@test.com');
    const magic = await json(
      await req('/user_management/magic_auth', { method: 'POST', body: JSON.stringify({ email: user.email }) }),
    );
    const legacyMagic = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:magic-auth',
      email: user.email,
      code: magic.code,
      // Refused before the invitation is looked at, so a bad invitation_token on a bad grant
      // name still answers with the validation failure, as production's pipe would.
      invitation_token: 'inv_not_a_real_token',
    });
    expect(legacyMagic.status).toBe(422);
    expect(await json(legacyMagic)).toEqual(expected);
    // Nothing ran: the code is still redeemable under the name production takes.
    const current = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
      email: user.email,
      code: magic.code,
    });
    expect(current.status).toBe(200);

    const legacyVerify = await post({ grant_type: 'urn:workos:oauth:grant-type:email-verification', code: '123456' });
    expect(legacyVerify.status).toBe(422);
    expect(await json(legacyVerify)).toEqual(expected);
  });

  // A PKCE code's two adjacent failures used to answer in two envelopes: a wrong verifier
  // OAuth-shaped, a missing one plain. Both are OAuth-shaped now, with the codes that name what
  // went wrong — absent is malformed, wrong is a failed grant.
  it('refuses a code bound to a challenge without its verifier, before the grant runs', async () => {
    const user = await createUser('pkce-missing@test.com');
    getWorkOSStore(store).authCodes.insert({
      object: 'authorization_code',
      code: 'pkce-needs-verifier',
      user_id: user.id,
      organization_id: null,
      client_id: null,
      code_challenge: 'a-challenge-no-verifier-will-hash-to',
      code_challenge_method: 'S256',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    } as never);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code: 'pkce-needs-verifier',
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_grant', error_description: 'Invalid code verifier.' });
  });

  /** Request a Magic Auth code for the address, as `POST /user_management/magic_auth` issues it. */
  const magicAuthRecord = async (email: string) =>
    json(await req('/user_management/magic_auth', { method: 'POST', body: JSON.stringify({ email }) }));
  const magicAuthCode = async (email: string) => (await magicAuthRecord(email)).code;
  const magicAuth = (email: string, code: string) =>
    app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        email,
        code,
      }),
    });

  it('fails a wrong magic auth code with the plain shape and production code string', async () => {
    await createUser('wrongcode@test.com');
    await magicAuthCode('wrongcode@test.com');
    const res = await magicAuth('wrongcode@test.com', '000000');
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toEqual({ code: 'invalid_one_time_code', message: 'Invalid one-time code' });
  });

  // Production resolves the code by the email — the user, then their latest email challenge —
  // so there is nothing to compare a code against for an address without an account or an
  // account never sent one, and both are 404s rather than wrong codes.
  it('answers 404 for a magic auth email with no account or no code', async () => {
    expect((await magicAuth('nobody@test.com', '123456')).status).toBe(404);
    await createUser('no-code@test.com');
    expect((await magicAuth('no-code@test.com', '123456')).status).toBe(404);
  });

  // A code proves the inbox it was sent to: once the address changes, a code issued to the old
  // one has nothing to verify against the new one, as the confirm endpoint already holds.
  it('does not let a code sent to a previous address sign in the changed one', async () => {
    const user = await createUser('before@test.com');
    const code = await magicAuthCode('before@test.com');
    getWorkOSStore(store).users.update(user.id, { email: 'after@test.com' });
    expect((await magicAuth('after@test.com', code)).status).toBe(404);
    expect((await magicAuth('before@test.com', code)).status).toBe(404);
  });

  it('refuses a redeemed magic auth code as one_time_code_previously_used, before the code is compared', async () => {
    await createUser('reuse@test.com');
    const code = await magicAuthCode('reuse@test.com');
    expect((await magicAuth('reuse@test.com', code)).status).toBe(200);

    for (const replay of [code, '000000']) {
      const res = await magicAuth('reuse@test.com', replay);
      expect(res.status, replay).toBe(400);
      expect(await json(res)).toEqual({
        code: 'one_time_code_previously_used',
        message: "One-time code for 'reuse@test.com' was previously used.",
      });
    }
  });

  it('locks a magic auth code after three wrong codes, until a new one is issued', async () => {
    await createUser('locked@test.com');
    const code = await magicAuthCode('locked@test.com');
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await json(await magicAuth('locked@test.com', '000000'))).code, `attempt ${attempt}`).toBe(
        'invalid_one_time_code',
      );
    }

    // The right code no longer helps: the challenge is refused before any comparison.
    const res = await magicAuth('locked@test.com', code);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'one_time_code_too_many_attempts',
      message: "One-time code for 'locked@test.com' has had too many failed attempts.",
    });
    const ws = getWorkOSStore(store);
    expect(ws.sessions.findBy('user_id', ws.users.findOneBy('email', 'locked@test.com')!.id)).toHaveLength(0);

    // A fresh code starts over.
    expect((await magicAuth('locked@test.com', await magicAuthCode('locked@test.com'))).status).toBe(200);
  });

  it('compares a magic auth code against the latest one issued, retiring any earlier one', async () => {
    await createUser('resend@test.com');
    const ws = getWorkOSStore(store);
    // Known codes, since two random six-digit codes can coincide.
    const first = await magicAuthRecord('resend@test.com');
    ws.magicAuths.update(first.id, { code: '111111' });
    const second = await magicAuthRecord('resend@test.com');
    ws.magicAuths.update(second.id, { code: '222222' });

    // The first code is not the latest, so it is a miss — and the miss counts against the latest.
    expect((await json(await magicAuth('resend@test.com', '111111'))).code).toBe('invalid_one_time_code');
    expect(ws.magicAuths.get(second.id)!.attempts).toBe(1);
    // Issuing the second retired the first outright: its record is gone, not merely outranked.
    expect((await req(`/user_management/magic_auth/${first.id}`)).status).toBe(404);
    expect((await magicAuth('resend@test.com', '222222')).status).toBe(200);
  });

  it('fails a PKCE verifier mismatch OAuth-style, like any other bad authorization code', async () => {
    const user = await createUser('pkce@test.com');
    getWorkOSStore(store).authCodes.insert({
      object: 'authorization_code',
      code: 'pkce-code',
      user_id: user.id,
      organization_id: null,
      client_id: null,
      code_challenge: 'a-challenge-no-verifier-will-hash-to',
      code_challenge_method: 'S256',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    } as never);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code: 'pkce-code',
        code_verifier: 'wrong',
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_grant', error_description: 'Invalid code verifier.' });
  });

  it('fails device-code polling OAuth-style at every stage', async () => {
    const start = await req('/user_management/authorize/device', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client_device' }),
    });
    const { device_code } = await json(start);

    // Nobody has approved it yet.
    const pending = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
      }),
    });
    expect(pending.status).toBe(400);
    expect(await json(pending)).toEqual({
      error: 'authorization_pending',
      error_description: 'The authorization request is still pending.',
    });

    const unknown = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: 'nope',
      }),
    });
    expect(unknown.status).toBe(400);
    expect(await json(unknown)).toEqual({ error: 'invalid_grant', error_description: 'Invalid device code.' });

    // The third stage: the user walked away and the code aged out. Its own OAuth code, since a
    // polling client stops on expired_token where it would keep polling on authorization_pending.
    const ws = getWorkOSStore(store);
    const stored = ws.deviceAuthorizations.findOneBy('device_code', device_code)!;
    ws.deviceAuthorizations.update(stored.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });

    const expired = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
      }),
    });
    expect(expired.status).toBe(400);
    expect(await json(expired)).toEqual({
      error: 'expired_token',
      error_description: 'The device code has expired.',
    });
  });

  // The same hole the refresh_token grant had: an approved code whose user is gone fell through
  // to the shared lookup and answered a polling client with the one plain 404 this endpoint never
  // otherwise returns — a body it has no reason to be able to parse.
  it('fails an approved device code OAuth-style when its user was deleted', async () => {
    const user = await createUser('devicegone@test.com');
    const start = await req('/user_management/authorize/device', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client_device' }),
    });
    const { device_code } = await json(start);

    const ws = getWorkOSStore(store);
    const stored = ws.deviceAuthorizations.findOneBy('device_code', device_code)!;
    ws.deviceAuthorizations.update(stored.id, { user_id: user.id });
    ws.users.delete(user.id);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: 'invalid_grant', error_description: 'Invalid device code.' });
    // Nothing consumed on a failure the caller cannot fix by polling again.
    expect(ws.deviceAuthorizations.findOneBy('device_code', device_code)).toBeDefined();
  });

  it('fails an expired magic auth code with the production code string', async () => {
    const user = await createUser('expired@test.com');
    getWorkOSStore(store).magicAuths.insert({
      object: 'magic_auth',
      user_id: user.id,
      email: user.email,
      code: '123456',
      invitation_token: null,
      attempts: 0,
      verified_at: null,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        email: 'expired@test.com',
        code: '123456',
      }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toEqual({
      code: 'one_time_code_expired',
      message: "One-time code for 'expired@test.com' has expired.",
    });
  });

  // --- Impersonation tests ---

  it('includes impersonator in response when configured', async () => {
    await createUser('target@test.com', {
      impersonator: { email: 'admin@test.com', reason: 'debugging' },
    });

    // Authorize + authenticate to get the response
    const authRes = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    const body = await json(tokenRes);
    expect(body.impersonator).toEqual({ email: 'admin@test.com', reason: 'debugging' });
  });

  it('omits impersonator when not configured', async () => {
    await createUser('normal@test.com');

    const authRes = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    const body = await json(tokenRes);
    expect(body.impersonator).toBeUndefined();
  });

  // --- Sealed session tests ---
  // Production never returns sealed_session for API requests: session sealing is done
  // client-side by the SDKs with a caller-supplied cookie password the server never sees.
  // A non-null value here pushes authkit-nextjs session cookies past the 4096-byte browser
  // cap (issue #93), so the field is always null regardless of which credentials the
  // request carries.

  it('returns sealed_session: null even when client_secret is provided', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'sealed@test.com', password: 'correct-horse-battery', email_verified: true }),
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        grant_type: 'password',
        email: 'sealed@test.com',
        password: 'correct-horse-battery',
        client_secret: 'sk_test_auth',
      }),
    });
    const body = await json(res);
    expect(body.sealed_session).toBeNull();
  });

  it('returns sealed_session: null for the SDK refresh-token call shape', async () => {
    // @workos-inc/node's authenticateWithRefreshToken sends both an Authorization: Bearer
    // header (the API key) and the same key as client_secret in the body — exactly the
    // shape that used to opt into sealing via `clientSecret ?? apiKey`.
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({
        email: 'sealed-refresh@test.com',
        password: 'correct-horse-battery',
        email_verified: true,
      }),
    });

    const authRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'password',
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        email: 'sealed-refresh@test.com',
        password: 'correct-horse-battery',
      }),
    });
    expect(authRes.status).toBe(200);
    const authBody = await json(authRes);

    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk_test_auth' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: authBody.refresh_token,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = await json(refreshRes);
    expect(refreshBody.sealed_session).toBeNull();
    expect(refreshBody.access_token).toBeTruthy();
    expect(refreshBody.refresh_token).toBeTruthy();
  });

  // --- Grant type alias tests ---

  it('accepts new magic-auth:code grant type alias', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'magic@test.com' }),
    });

    // Create magic auth
    const magicRes = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 'magic@test.com' }),
    });
    const magicBody = await json(magicRes);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code: magicBody.code,
        email: 'magic@test.com',
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.authentication_method).toBe('MagicAuth');
  });

  it('rejects a non-string email on magic auth creation', async () => {
    const res = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 123 }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.code).toBe('invalid_request');
    // Named for what it is. Routing this into the presence check reported "email is required" for
    // an address that was supplied — the same backwards message the shape guard exists to avoid.
    expect(body.message).toBe('email must be a string');
  });

  // Every one of these paths type-asserted `email` and then lowercased it to resolve the account
  // case-insensitively, so a non-string arrived at `.toLowerCase()` and came back a 500 —
  // `server_error` in a consumer's suite reads as an emulator defect, not a malformed request.
  it('rejects a non-string email with the 422 production validates it with, on every grant that resolves one', async () => {
    const password = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 123,
        password: 'whatever',
      }),
    });
    expect(password.status).toBe(422);
    expect((await json(password)).errors).toEqual([
      { code: 'email_string_required', message: 'Email must be a string.' },
    ]);

    // Magic Auth's DTO checks IsEmail first, so a non-string is reported as an invalid address.
    const magic = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code: '123456',
        email: { not: 'a string' },
      }),
    });
    expect(magic.status).toBe(422);
    expect((await json(magic)).errors).toEqual([
      { code: 'email_required', message: 'Email must be a valid email address.' },
    ]);
  });

  // Creation trims before storing, so a read that skipped the trim could not find the account
  // creation had just written under the same address. The password grant is the exception:
  // production's DTO runs validator.js's isEmail on the value as sent, and padding fails it.
  it('trims a padded address on the paths that resolve one, except the grant production validates', async () => {
    const signup = await json(
      await req('/user_management/magic_auth', {
        method: 'POST',
        body: JSON.stringify({ email: '  padded@x.test  ' }),
      }),
    );
    expect(signup.email).toBe('padded@x.test');

    getWorkOSStore(store).users.update(signup.user_id, {
      password_hash: hashPassword('correct-horse-battery'),
      email_verified: true,
    });
    const password = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: ' padded@x.test ',
        password: 'correct-horse-battery',
      }),
    });
    expect(password.status).toBe(422);
    expect((await json(password)).errors).toEqual([
      { code: 'email_required', message: 'Email must be a valid email address.' },
    ]);

    const reset = await req('/user_management/password_reset', {
      method: 'POST',
      body: JSON.stringify({ email: ' padded@x.test ' }),
    });
    expect(reset.status).toBe(201);
  });

  it('creates the user at magic auth code creation for an unknown email', async () => {
    const magicRes = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 'signup@test.com' }),
    });
    expect(magicRes.status).toBe(201);
    const magicBody = await json(magicRes);
    expect(magicBody.user_id).toBeTruthy();

    const usersRes = await req('/user_management/users?email=signup%40test.com');
    const users = await json(usersRes);
    expect(users.data).toHaveLength(1);
    expect(users.data[0].id).toBe(magicBody.user_id);
    expect(users.data[0].email_verified).toBe(false);
  });

  // A sign-up that creates a user is a sign-up a webhook consumer expects to hear about, which is
  // a large part of why this endpoint creating one is useful to test against at all.
  it('emits user.created for a sign-up, and none when the user already existed', async () => {
    const ws = getWorkOSStore(store);
    const created = () =>
      ws.events.all().filter((e: { event: string; data: Record<string, unknown> }) => e.event === 'user.created');

    const signup = await json(
      await req('/user_management/magic_auth', { method: 'POST', body: JSON.stringify({ email: 'evented@test.com' }) }),
    );
    expect(created()).toHaveLength(1);
    expect(created()[0].data).toMatchObject({ id: signup.user_id, email: 'evented@test.com', email_verified: false });

    // A second code for the same address resolves the existing user, so nothing was created.
    await req('/user_management/magic_auth', { method: 'POST', body: JSON.stringify({ email: 'evented@test.com' }) });
    expect(created()).toHaveLength(1);
  });

  it('resolves an existing user case-insensitively instead of forking the account', async () => {
    const first = await json(
      await req('/user_management/magic_auth', {
        method: 'POST',
        body: JSON.stringify({ email: 'Casing@Test.com' }),
      }),
    );
    const second = await json(
      await req('/user_management/magic_auth', {
        method: 'POST',
        body: JSON.stringify({ email: 'casing@test.com' }),
      }),
    );

    expect(second.user_id).toBe(first.user_id);
    // Stored as first given — production preserves the case it was handed.
    const users = getWorkOSStore(store).users.all();
    expect(users).toHaveLength(1);
    expect(users[0].email).toBe('Casing@Test.com');

    // And the code is redeemable with the address it was requested for, not only the stored
    // casing. Resolving the user case-insensitively while matching the code exactly would
    // return a 201 carrying a code that this authenticate call could never spend.
    const auth = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code: second.code,
        email: 'casing@test.com',
      }),
    });
    expect(auth.status).toBe(200);
    expect((await json(auth)).user.id).toBe(first.user_id);
  });

  it('rejects an email that could only be a typo, rather than creating a ghost user', async () => {
    for (const email of ['', '   ', 'not-an-email', 'a b@test.com', '@test.com', 'nope@']) {
      const res = await req('/user_management/magic_auth', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      expect(res.status).toBe(400);
      expect((await json(res)).code).toBe('invalid_request');
    }
    expect(getWorkOSStore(store).users.all()).toHaveLength(0);
  });

  // Absent and malformed have the same fix only if the caller is told which one happened. `null`
  // counts as absent — it is how a JSON body spells it, and both creation paths agree on that.
  it('distinguishes a missing email from an unusable one', async () => {
    for (const body of [{}, { email: null }]) {
      const missing = await req('/user_management/magic_auth', { method: 'POST', body: JSON.stringify(body) });
      expect(missing.status).toBe(400);
      expect((await json(missing)).message).toBe('email is required');
    }

    const malformed = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 'not-an-email' }),
    });
    expect((await json(malformed)).message).toBe('email must be a valid email address');
  });

  // Magic Auth stores the case it was handed, so every other way in has to resolve that way too
  // — otherwise a sign-up creates an account the rest of the API cannot reach.
  it('reaches a Magic Auth account by any casing of its address', async () => {
    await req('/user_management/magic_auth', { method: 'POST', body: JSON.stringify({ email: 'Mixed@Case.test' }) });
    const user = getWorkOSStore(store).users.all()[0];
    getWorkOSStore(store).users.update(user.id, { password_hash: hashPassword('correct horse'), email_verified: true });

    const password = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'mixed@case.test',
        password: 'correct horse',
      }),
    });
    expect(password.status).toBe(200);
    expect((await json(password)).user.id).toBe(user.id);

    const reset = await req('/user_management/password_reset', {
      method: 'POST',
      body: JSON.stringify({ email: 'mixed@case.test' }),
    });
    expect(reset.status).toBe(201);
  });

  it('emits one user.updated per magic auth sign-in, and none for a no-op re-verify', async () => {
    const ws = getWorkOSStore(store);
    const countUpdates = () => ws.events.all().filter((e: { event: string }) => e.event === 'user.updated').length;

    await signInWithMagicAuth('quiet@test.com');
    const afterFirst = countUpdates();
    // The sign-up login verifies the email (a real attribute change), which emits
    // user.updated. last_sign_in_at rides along in the same write.
    expect(afterFirst).toBe(1);

    await signInWithMagicAuth('quiet@test.com');
    // The second login only stamps last_sign_in_at, which production writes silently via
    // updateWithSignIn (no user.updated); email_verified is already true. See #55.
    expect(countUpdates()).toBe(1);
  });

  it('magic auth sign-up verifies the email and yields an org-less session', async () => {
    const res = await signInWithMagicAuth('signup2@test.com');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.user.email_verified).toBe(true);
    expect(decodeJwt(body.access_token).org_id).toBeUndefined();
  });

  // --- Device code tests ---

  it('device authorization + device_code grant flow', async () => {
    await createUser('device@test.com');

    // Create device authorization
    const deviceRes = await req('/user_management/authorize/device', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client_test' }),
    });
    expect(deviceRes.status).toBe(200);
    const deviceBody = await json(deviceRes);
    expect(deviceBody.device_code).toBeDefined();
    expect(deviceBody.user_code).toBeDefined();

    // Exchange device code (auto-approved in emulator)
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: deviceBody.device_code,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await json(tokenRes);
    expect(tokenBody.access_token).toBeDefined();
    expect(tokenBody.user.email).toBe('device@test.com');
  });

  it('device authorization derives verification_uri from the server baseUrl', async () => {
    const local = createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:9999', apiKeys });
    const res = await local.app.request('/user_management/authorize/device', {
      method: 'POST',
      headers,
      body: JSON.stringify({ client_id: 'client_test' }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).verification_uri).toBe('http://localhost:9999/user_management/authorize/device/verify');
  });

  it('GET /user_management/authorize/device/verify serves an HTML confirmation page', async () => {
    const res = await app.request('/user_management/authorize/device/verify');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('Device approved');
  });

  it('device authorization accepts form-encoded bodies', async () => {
    await createUser('formdevice@test.com');
    const res = await app.request('/user_management/authorize/device', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer sk_test_auth',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ client_id: 'client_test' }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.device_code).toBeDefined();
    expect(body.user_code).toBeDefined();
  });

  it('device_code grant accepts form-encoded bodies', async () => {
    await createUser('formgrant@test.com');
    const start = await req('/user_management/authorize/device', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client_test' }),
    });
    const { device_code } = await json(start);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.access_token).toBeDefined();
    expect(body.user.email).toBe('formgrant@test.com');
  });

  it('password grant accepts form-encoded bodies', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'formpass@test.com', password: 'correct-horse-battery', email_verified: true }),
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'formpass@test.com',
        password: 'correct-horse-battery',
      }).toString(),
    });
    // Production accepts form-encoded on every /authenticate grant (Nest's default urlencoded
    // parser is active), not just device_code, so the emulator mirrors that rather than being
    // more restrictive and producing a false failure.
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.access_token).toBeDefined();
    expect(body.user.email).toBe('formpass@test.com');
    expect(body.authentication_method).toBe('Password');
  });

  // --- Organization selection grant tests ---

  it('organization-selection grant scopes session to selected org', async () => {
    const user = await createUser('orgsel@test.com');
    // The user must be an active member of the org they select — production issues no token
    // for an organization the user does not belong to.
    const org = joinOrg(user.id, 'Test Org');

    // Create a pending auth token
    const pendingToken = 'pending_test_token';
    store.setData(`pending_auth:${pendingToken}`, {
      user_id: user.id,
      organization_id: null,
      auth_method: 'Password',
      reason: 'OrganizationSelection',
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: pendingToken,
        organization_id: org.id,
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBe(org.id);
    expect(body.user.email).toBe('orgsel@test.com');
  });

  it('organization-selection grant rejects an org the user does not actively belong to', async () => {
    const user = await createUser('orgsel-outsider@test.com');
    const other = await createUser('orgsel-insider@test.com');
    const foreignOrg = joinOrg(other.id, 'Someone Elses Org');
    const invitedOrg = joinOrg(user.id, 'Invited But Unaccepted', { status: 'pending' });

    const pendingToken = 'pending_outsider_token';
    const setPending = () =>
      store.setData(`pending_auth:${pendingToken}`, {
        user_id: user.id,
        organization_id: null,
        auth_method: 'Password',
        reason: 'OrganizationSelection',
      });

    const select = (organizationId: string) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
          grant_type: 'urn:workos:oauth:grant-type:organization-selection',
          pending_authentication_token: pendingToken,
          organization_id: organizationId,
        }),
      });

    setPending();
    const foreignRes = await select(foreignOrg.id);
    expect(foreignRes.status).toBe(400);
    expect((await json(foreignRes)).code).toBe('organization_membership_not_found');

    // A rejected selection must not consume the pending token: the client retries with another
    // organization. An unaccepted invitation is not one it can pick.
    const pendingRes = await select(invitedOrg.id);
    expect(pendingRes.status).toBe(400);
    expect((await json(pendingRes)).code).toBe('organization_membership_not_found');
  });

  // --- Pending tokens are bound to the step that issued them ---

  /** Sign up with a password and an enrolled factor, and take the password grant to its mfa_challenge. */
  async function mfaGatedSignIn(email: string) {
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email, password: 'correct-horse-battery', email_verified: true }),
      }),
    );
    const ws = getWorkOSStore(store);
    ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });
    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email,
        password: 'correct-horse-battery',
      }),
    });
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.code).toBe('mfa_challenge');
    return { user, body };
  }

  const post = (payload: Record<string, unknown>) =>
    app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  it('an MFA challenge token cannot be spent on organization selection to skip the second factor', async () => {
    const { user, body: challenge } = await mfaGatedSignIn('mfa-skip@test.com');
    joinOrg(user.id, 'Skip One');
    const second = joinOrg(user.id, 'Skip Two');

    const skipped = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:organization-selection',
      pending_authentication_token: challenge.pending_authentication_token,
      organization_id: second.id,
    });
    expect(skipped.status).toBe(400);
    expect(await json(skipped)).toEqual({
      message: 'The pending_authentication_token is not valid for this request.',
    });
    expect(getWorkOSStore(store).sessions.findBy('user_id', user.id)).toHaveLength(0);

    // The token survives for the grant it was issued for.
    const stored = getWorkOSStore(store).authChallenges.get(challenge.authentication_challenge.id)!;
    const completed = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
      pending_authentication_token: challenge.pending_authentication_token,
      authentication_challenge_id: stored.id,
      code: stored.code,
    });
    expect(completed.status).toBe(403);
    expect((await json(completed)).code).toBe('organization_selection_required');
  });

  it('an organization-selection token cannot be spent on the verification or MFA grants', async () => {
    const user = await createUser('orgsel-token@test.com');
    joinOrg(user.id, 'Choice One');
    joinOrg(user.id, 'Choice Two');
    const selection = await json(await signInWithMagicAuth('orgsel-token@test.com'));
    expect(selection.code).toBe('organization_selection_required');

    for (const payload of [
      {
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        code: '123456',
      },
      {
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        authentication_challenge_id: 'auth_challenge_whatever',
        code: '123456',
      },
    ]) {
      const res = await post({ ...payload, pending_authentication_token: selection.pending_authentication_token });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        message: 'The pending_authentication_token is not valid for this request.',
      });
    }
    expect(getWorkOSStore(store).sessions.findBy('user_id', user.id)).toHaveLength(0);
  });

  it('mfa-totp refuses a challenge that belongs to another user than the pending token', async () => {
    const { user, body: challenge } = await mfaGatedSignIn('mfa-owner@test.com');
    const { body: othersChallenge } = await mfaGatedSignIn('mfa-other@test.com');
    const ws = getWorkOSStore(store);
    const theirs = ws.authChallenges.get(othersChallenge.authentication_challenge.id)!;

    // Production compares the challenge's factor's user with the pending token's user before it
    // verifies the code, and consumes neither on a mismatch.
    const res = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
      pending_authentication_token: challenge.pending_authentication_token,
      authentication_challenge_id: theirs.id,
      code: theirs.code,
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'user_mismatch',
      message:
        'The pending_authentication_token is associated with a different user than the authentication_challenge.',
    });
    expect(ws.sessions.findBy('user_id', user.id)).toHaveLength(0);
    expect(ws.authChallenges.get(theirs.id)).toBeDefined();
    expect(store.getData(`pending_auth:${challenge.pending_authentication_token}`)).toBeDefined();

    // The right challenge still completes it.
    const mine = ws.authChallenges.get(challenge.authentication_challenge.id)!;
    const completed = await post({
      client_id: 'client_test',
      client_secret: 'sk_test_auth',
      grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
      pending_authentication_token: challenge.pending_authentication_token,
      authentication_challenge_id: mine.id,
      code: mine.code,
    });
    expect(completed.status).toBe(200);
  });

  // --- Organization resolution on fresh logins ---

  it('magic-auth resolves the single active organization onto the session and token', async () => {
    const user = await createUser('solo-org@test.com');
    const org = joinOrg(user.id, 'Solo Corp', { role: 'admin' });

    const res = await signInWithMagicAuth('solo-org@test.com');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBe(org.id);

    const claims = decodeJwt(body.access_token);
    expect(claims.org_id).toBe(org.id);
    expect(claims.role).toBe('admin');
    expect(claims.roles).toEqual(['admin']);
    // AuthKit access tokens carry a ULID jti, matching production and the M2M path.
    expect(claims.jti).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    // The session records the same organization the token claims.
    const session = getWorkOSStore(store).sessions.get(claims.sid);
    expect(session?.organization_id).toBe(org.id);
  });

  it('mints the permissions claim from the organization role when it shadows an environment role', async () => {
    const ws = getWorkOSStore(store);

    // Environment 'admin' role inserted first
    const envPerm = ws.permissions.insert({ object: 'permission', slug: 'env:perm', name: 'Env', description: null });
    const envRole = ws.roles.insert({
      object: 'role',
      slug: 'admin',
      name: 'Admin',
      description: null,
      type: 'EnvironmentRole',
      organization_id: null,
      is_default_role: false,
      priority: 0,
    });
    ws.rolePermissions.insert({ role_id: envRole.id, permission_id: envPerm.id });

    const user = await createUser('shadowed-role@test.com');
    const org = joinOrg(user.id, 'Shadow Corp', { role: 'admin' });

    // Org-scoped 'admin' shadows the environment role — the token must agree
    // with /check and effective-permissions, which resolve the org role.
    const orgPerm = ws.permissions.insert({ object: 'permission', slug: 'org:perm', name: 'Org', description: null });
    const orgRole = ws.roles.insert({
      object: 'role',
      slug: 'admin',
      name: 'Org Admin',
      description: null,
      type: 'OrganizationRole',
      organization_id: org.id,
      is_default_role: false,
      priority: 0,
    });
    ws.rolePermissions.insert({ role_id: orgRole.id, permission_id: orgPerm.id });

    const res = await signInWithMagicAuth('shadowed-role@test.com');
    expect(res.status).toBe(200);
    const claims = decodeJwt((await json(res)).access_token);
    expect(claims.role).toBe('admin');
    expect(claims.permissions).toEqual(['org:perm']);
  });

  it('mints every role the membership holds and the union of their permissions', async () => {
    const ws = getWorkOSStore(store);
    const write = ws.permissions.insert({ object: 'permission', slug: 'doc:write', name: 'Write', description: null });
    const read = ws.permissions.insert({ object: 'permission', slug: 'doc:read', name: 'Read', description: null });
    const defineRole = (slug: string, permissionIds: string[]) => {
      const role = ws.roles.insert({
        object: 'role',
        slug,
        name: slug,
        description: null,
        type: 'EnvironmentRole',
        organization_id: null,
        is_default_role: false,
        priority: 0,
      });
      for (const permissionId of permissionIds)
        ws.rolePermissions.insert({ role_id: role.id, permission_id: permissionId });
    };
    defineRole('editor', [write.id]);
    defineRole('viewer', [read.id, write.id]);

    const user = await createUser('many-roles@test.com');
    const org = joinOrg(user.id, 'Many Roles Corp', { role: 'editor' });
    const membership = ws.organizationMemberships.findBy('organization_id', org.id)[0];
    const put = await req(`/user_management/organization_memberships/${membership.id}`, {
      method: 'PUT',
      body: JSON.stringify({ role_slugs: ['editor', 'viewer'] }),
    });
    expect(put.status).toBe(200);

    const res = await signInWithMagicAuth('many-roles@test.com');
    expect(res.status).toBe(200);
    const claims = decodeJwt((await json(res)).access_token);
    expect(claims.role).toBe('editor');
    expect(claims.roles).toEqual(['editor', 'viewer']);
    // The union, deduplicated in role order.
    expect(claims.permissions).toEqual(['doc:write', 'doc:read']);
  });

  it('includes client_id on the access token when the authorize flow carries one', async () => {
    await createUser('cid@test.com');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=cid@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    expect(decodeJwt(body.access_token).client_id).toBe('client_test');
  });

  it('includes auth_time as a Unix-seconds number on the access token', async () => {
    await createUser('authtime@test.com');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=authtime@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    const claims = decodeJwt(body.access_token);
    expect(claims.auth_time).toBeNumber();
    expect(Number.isInteger(claims.auth_time)).toBe(true);
    // Stamped at sign-in, so it is within a few seconds of now.
    expect(Math.abs(claims.auth_time - Math.floor(Date.now() / 1000))).toBeLessThan(60);
  });

  it('carries auth_time unchanged across a refresh_token grant', async () => {
    await createUser('authtime-refresh@test.com');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=authtime-refresh@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await json(tokenRes);
    const originalAuthTime = decodeJwt(tokenBody.access_token).auth_time;
    expect(originalAuthTime).toBeNumber();

    // A refresh reuses the existing session, so auth_time must not advance.
    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
        client_id: 'client_test',
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = await json(refreshRes);
    expect(decodeJwt(refreshBody.access_token).auth_time).toBe(originalAuthTime);
  });

  it('binds client_id to the authorization grant, not the redemption request', async () => {
    await createUser('cid-mismatch@test.com');

    // Authorize with one client_id…
    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=cid-mismatch@test.com&client_id=client_original',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    // …then redeem the code with a different one. The token must carry the originating client.
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_spoofed',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    const claims = decodeJwt(body.access_token);
    expect(claims.client_id).toBe('client_original');
    expect(claims.aud).toBe('client_original');
  });

  it('carries the bound client_id across a refresh_token rotation', async () => {
    await createUser('cid-refresh@test.com');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=cid-refresh@test.com&client_id=client_original',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_original',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await json(tokenRes);
    expect(decodeJwt(tokenBody.access_token).client_id).toBe('client_original');

    // Refresh with a different client_id — the bound value must persist.
    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
        client_id: 'client_spoofed',
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = await json(refreshRes);
    expect(decodeJwt(refreshBody.access_token).client_id).toBe('client_original');
  });

  it('includes the RFC 8693 act claim when the session is impersonated', async () => {
    await createUser('impersonated@test.com', {
      impersonator: { email: 'admin@test.com', reason: 'debugging' },
    });

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=impersonated@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    // The session-tokens reference puts the impersonator's email in the nested sub.
    expect(decodeJwt(body.access_token).act).toEqual({ sub: 'admin@test.com' });
  });

  it('keeps the act claim across a refresh_token grant', async () => {
    await createUser('impersonated-refresh@test.com', {
      impersonator: { email: 'admin@test.com', reason: 'debugging' },
    });

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=impersonated-refresh@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await json(tokenRes);
    expect(decodeJwt(tokenBody.access_token).act).toEqual({ sub: 'admin@test.com' });

    // A refreshed token still represents the same impersonated session.
    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
        client_id: 'client_test',
      }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = await json(refreshRes);
    expect(decodeJwt(refreshBody.access_token).act).toEqual({ sub: 'admin@test.com' });
  });

  it('mints the organization entitlements on org-scoped tokens and re-reads them on refresh', async () => {
    const user = await createUser('entitled@test.com');
    const org = joinOrg(user.id, 'Entitled Corp', { entitlements: ['audit-logs', 'sso'] });

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=entitled@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await json(tokenRes);
    expect(decodeJwt(tokenBody.access_token).entitlements).toEqual(['audit-logs', 'sso']);

    // Re-read at every mint: a plan change shows up in the next refreshed token.
    getWorkOSStore(store).organizations.update(org.id, { entitlements: ['audit-logs'] });
    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
        client_id: 'client_test',
      }),
    });
    expect(refreshRes.status).toBe(200);
    expect(decodeJwt((await json(refreshRes)).access_token).entitlements).toEqual(['audit-logs']);
  });

  it('mints feature_flags from flags resolving on for the user', async () => {
    const user = await createUser('flags@test.com');
    createFlag('on-by-default');
    createFlag('switched-off', { enabled: false });
    // Enabled but off by default: only the user target switches it on.
    createFlag('targeted-on', { default_value: false });
    targetFlag('targeted-on', user.id);
    createFlag('untargeted', { default_value: false });

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=flags@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    // Enabled default and the user target are in; a disabled flag and an untargeted
    // default-false flag are not.
    expect(decodeJwt(body.access_token).feature_flags!.sort()).toEqual(['on-by-default', 'targeted-on']);
  });

  it('resolves org-targeted flags for org-scoped sessions', async () => {
    const user = await createUser('org-flags@test.com');
    const org = joinOrg(user.id, 'Flag Corp');
    createFlag('org-flag', { default_value: false });
    targetFlag('org-flag', org.id, 'organization');
    // Targeted at some other organization, so this session never sees it.
    createFlag('other-org-flag', { default_value: false });
    targetFlag('other-org-flag', 'org_elsewhere', 'organization');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=org-flags@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    const flags = decodeJwt(body.access_token).feature_flags!;
    expect(flags).toContain('org-flag');
    expect(flags).not.toContain('other-org-flag');
  });

  it('re-resolves feature_flags on refresh and omits the claim when nothing is on', async () => {
    await createUser('flag-toggle@test.com');
    const flag = createFlag('beta');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=flag-toggle@test.com&client_id=client_test',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;
    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
      }),
    });
    expect(tokenRes.status).toBe(200);
    const tokenBody = await json(tokenRes);
    expect(decodeJwt(tokenBody.access_token).feature_flags).toEqual(['beta']);

    // The toggle lands in the next mint; with nothing on, the claim is omitted, not [].
    getWorkOSStore(store).featureFlags.update(flag.id, { enabled: false });
    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tokenBody.refresh_token,
        client_id: 'client_test',
      }),
    });
    expect(refreshRes.status).toBe(200);
    expect(decodeJwt((await json(refreshRes)).access_token).feature_flags).toBeUndefined();
  });

  it('gives each AuthKit access token a distinct jti', async () => {
    await createUser('jti-a@test.com');
    await createUser('jti-b@test.com');
    const first = decodeJwt((await json(await signInWithMagicAuth('jti-a@test.com'))).access_token);
    const second = decodeJwt((await json(await signInWithMagicAuth('jti-b@test.com'))).access_token);
    expect(first.jti).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(second.jti).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(first.jti).not.toBe(second.jti);
  });

  it('resolves the single active organization through the AuthKit hosted flow', async () => {
    const user = await createUser('hosted@test.com');
    const org = joinOrg(user.id, 'Hosted Corp');

    // Codes are minted with organization_id: null, so the hosted flow relies entirely on the
    // resolution step at the token endpoint.
    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code&login_hint=hosted@test.com',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    expect(body.organization_id).toBe(org.id);
    expect(decodeJwt(body.access_token).org_id).toBe(org.id);
  });

  it('resolves the single active organization on password, email-verification and device_code', async () => {
    const created = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'multi-grant@test.com', password: 'correct-horse-battery', email_verified: true }),
    });
    const user = await json(created);
    const org = joinOrg(user.id, 'Grant Corp');

    const passwordRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'multi-grant@test.com',
        password: 'correct-horse-battery',
      }),
    });
    expect((await json(passwordRes)).organization_id).toBe(org.id);

    const ws = getWorkOSStore(store);
    const verification = ws.emailVerifications.insert({
      object: 'email_verification',
      user_id: user.id,
      email: user.email,
      code: '424242',
      attempts: 0,
      verified_at: null,
      expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    store.setData('pending_auth:pending_multi_grant', {
      user_id: user.id,
      organization_id: null,
      auth_method: 'Password',
      reason: 'EmailVerification',
    });
    const verifyRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        code: verification.code,
        pending_authentication_token: 'pending_multi_grant',
      }),
    });
    expect((await json(verifyRes)).organization_id).toBe(org.id);

    const deviceRes = await req('/user_management/authorize/device', {
      method: 'POST',
      body: JSON.stringify({ client_id: 'client_test' }),
    });
    const device = await json(deviceRes);
    const deviceTokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.device_code,
      }),
    });
    expect((await json(deviceTokenRes)).organization_id).toBe(org.id);
  });

  it('returns organization_selection_required for a user with several active organizations', async () => {
    const created = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'multi-org@test.com', password: 'correct-horse-battery', email_verified: true }),
    });
    const user = await json(created);
    const first = joinOrg(user.id, 'Alpha Corp');
    const second = joinOrg(user.id, 'Beta Corp');

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'multi-org@test.com',
        password: 'correct-horse-battery',
      }),
    });
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.code).toBe('organization_selection_required');
    expect(body.pending_authentication_token).toBeTruthy();
    expect(body.user.id).toBe(user.id);
    expect(body.organizations).toEqual([
      { id: first.id, name: 'Alpha Corp' },
      { id: second.id, name: 'Beta Corp' },
    ]);
    // No session and no sign-in: the authentication is not finished until an org is chosen.
    expect(body.access_token).toBeUndefined();
    const ws = getWorkOSStore(store);
    expect(ws.sessions.findBy('user_id', user.id)).toHaveLength(0);
    expect(ws.users.get(user.id)?.last_sign_in_at).toBeNull();

    // The pending token it hands back completes the sign-in against a chosen organization.
    const selected = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: body.pending_authentication_token,
        organization_id: second.id,
      }),
    });
    expect(selected.status).toBe(200);
    const selectedBody = await json(selected);
    expect(selectedBody.organization_id).toBe(second.id);
    expect(decodeJwt(selectedBody.access_token).org_id).toBe(second.id);
    // The pending token recorded the primary factor, so the session reports it.
    expect(selectedBody.authentication_method).toBe('Password');
  });

  it('requires the second factor before organization selection', async () => {
    const created = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({
        email: 'mfa-multi-org@test.com',
        password: 'correct-horse-battery',
        email_verified: true,
      }),
    });
    const user = await json(created);
    joinOrg(user.id, 'Gamma Corp');
    const chosen = joinOrg(user.id, 'Delta Corp');

    const ws = getWorkOSStore(store);
    ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    // MFA comes first: the org is not resolved while the login is still unauthenticated.
    const passwordRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'mfa-multi-org@test.com',
        password: 'correct-horse-battery',
      }),
    });
    expect(passwordRes.status).toBe(403);
    const challengeBody = await json(passwordRes);
    expect(challengeBody.code).toBe('mfa_challenge');

    // The response withholds the one-time code, as production does; read it off the challenge.
    const challengeCode = ws.authChallenges.get(challengeBody.authentication_challenge.id)!.code;

    // Clearing the factor surfaces the organization choice, on a fresh pending token.
    const mfaRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        code: challengeCode,
        pending_authentication_token: challengeBody.pending_authentication_token,
        authentication_challenge_id: challengeBody.authentication_challenge.id,
      }),
    });
    expect(mfaRes.status).toBe(403);
    const selectionBody = await json(mfaRes);
    expect(selectionBody.code).toBe('organization_selection_required');
    expect(selectionBody.pending_authentication_token).not.toBe(challengeBody.pending_authentication_token);

    const selected = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: selectionBody.pending_authentication_token,
        organization_id: chosen.id,
      }),
    });
    expect(selected.status).toBe(200);
    const selectedBody = await json(selected);
    expect(selectedBody.organization_id).toBe(chosen.id);
    // The primary factor survives both hops, so the session reports 'Password', not 'MFA'.
    expect(selectedBody.authentication_method).toBe('Password');
  });

  it('ignores pending and inactive memberships when resolving an organization', async () => {
    const user = await createUser('not-yet@test.com');
    joinOrg(user.id, 'Unaccepted Invite', { status: 'pending' });
    joinOrg(user.id, 'Deactivated', { status: 'inactive' });

    const res = await signInWithMagicAuth('not-yet@test.com');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBeNull();
    expect(decodeJwt(body.access_token).org_id).toBeUndefined();
  });

  it('leaves an unscoped session unscoped across a refresh', async () => {
    const user = await createUser('later-member@test.com');

    const signIn = await signInWithMagicAuth('later-member@test.com');
    const { refresh_token } = await json(signIn);

    // Joining an org mid-session must not silently upgrade the session's scope on refresh —
    // only an explicit organization_id moves an existing session between organizations.
    const org = joinOrg(user.id, 'Joined Later');

    const refreshed = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token,
      }),
    });
    expect(refreshed.status).toBe(200);
    const refreshedBody = await json(refreshed);
    expect(refreshedBody.organization_id).toBeNull();

    const switched = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token: refreshedBody.refresh_token,
        organization_id: org.id,
      }),
    });
    expect((await json(switched)).organization_id).toBe(org.id);
  });

  it('switches a session only into an organization the user is an active member of', async () => {
    const user = await createUser('switcher@test.com');
    const home = joinOrg(user.id, 'Home Corp');
    const signIn = await json(await signInWithMagicAuth('switcher@test.com'));
    expect(signIn.organization_id).toBe(home.id);

    const other = await createUser('someone-else@test.com');
    const foreign = joinOrg(other.id, 'Foreign Corp');
    const lapsed = joinOrg(user.id, 'Lapsed Corp', { status: 'inactive' });

    // Production authorizes the requested organization against the session's user before it
    // mints anything: no membership, or one that is not active, and the refresh fails
    // OAuth-style with production's code and description.
    for (const orgId of [foreign.id, lapsed.id]) {
      const res = await refresh(signIn.refresh_token, { organization_id: orgId });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        error: 'organization_membership_not_found',
        error_description: 'User is not a member of the organization.',
      });
    }
    const missing = await refresh(signIn.refresh_token, { organization_id: 'org_does_not_exist' });
    expect(missing.status).toBe(400);
    expect(await json(missing)).toEqual({
      error: 'organization_not_found',
      error_description: 'Organization not found.',
    });

    // None of those refusals rotated the token: the client keeps it, and the session is still on
    // the organization it started in.
    const unchanged = await refresh(signIn.refresh_token);
    expect(unchanged.status).toBe(200);
    expect((await json(unchanged)).organization_id).toBe(home.id);
  });

  it('a valid switch mints the roles the membership holds, as a fresh login would', async () => {
    const user = await createUser('switch-roles@test.com');
    joinOrg(user.id, 'First Corp');
    const signIn = await json(await signInWithMagicAuth('switch-roles@test.com'));
    const target = joinOrg(user.id, 'Target Corp', { role: 'admin' });

    const res = await refresh(signIn.refresh_token, { organization_id: target.id });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBe(target.id);
    const claims = decodeJwt(body.access_token);
    expect(claims.org_id).toBe(target.id);
    expect(claims.role).toBe('admin');
    expect(claims.roles).toEqual(['admin']);
    expect(claims.sid).toBe(decodeJwt(signIn.access_token).sid);
  });

  // --- invitation_token ---

  it('accepts an invitation_token, joining the org and scoping the session', async () => {
    await createUser('invited@test.com');
    const org = createOrg('Invited Corp');
    const invitation = await invite('invited@test.com', org.id, 'admin');

    const magicRes = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 'invited@test.com' }),
    });
    const { code } = await json(magicRes);

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code,
        email: 'invited@test.com',
        invitation_token: invitation.token,
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBe(org.id);

    const claims = decodeJwt(body.access_token);
    expect(claims.org_id).toBe(org.id);
    // The invitation's role_slug becomes the membership role, so the token carries it.
    expect(claims.role).toBe('admin');
    expect(claims.roles).toEqual(['admin']);

    expect((await readInvitation(invitation.token)).state).toBe('accepted');
    const memberships = await membershipsIn(org.id);
    expect(memberships).toHaveLength(1);
    expect(memberships[0].status).toBe('active');
  });

  it('lets an invitation_token settle the organization for a multi-org user', async () => {
    const user = await createUser('invited-multi@test.com');
    joinOrg(user.id, 'Existing One');
    joinOrg(user.id, 'Existing Two');
    const invitedOrg = createOrg('Third Corp');
    const invitation = await invite('invited-multi@test.com', invitedOrg.id);

    // Without the invitation this user would get organization_selection_required; the invitation
    // names an organization, so there is nothing left to choose.
    const res = await signInWithMagicAuth('invited-multi@test.com', invitation.token);
    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBe(invitedOrg.id);
  });

  it('reactivates a deactivated membership on a fresh invitation', async () => {
    const user = await createUser('returning@test.com');
    const org = joinOrg(user.id, 'Boomerang Corp', { status: 'inactive' });
    const invitation = await invite('returning@test.com', org.id, 'admin');

    const res = await signInWithMagicAuth('returning@test.com', invitation.token);
    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBe(org.id);

    // Reused, not duplicated.
    const memberships = await membershipsIn(org.id);
    expect(memberships).toHaveLength(1);
    expect(memberships[0].status).toBe('active');
    expect(memberships[0].role.slug).toBe('admin');
  });

  it('rejects an invitation issued for a different email', async () => {
    await createUser('recipient@test.com');
    await createUser('interloper@test.com');
    const org = createOrg('Not Yours Corp');
    const invitation = await invite('recipient@test.com', org.id);

    const res = await signInWithMagicAuth('interloper@test.com', invitation.token);
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invitation_cannot_be_used_for_email');
    expect((await readInvitation(invitation.token)).state).toBe('pending');
    expect(await membershipsIn(org.id)).toHaveLength(0);
  });

  it('rejects a revoked or unknown invitation without consuming the one-time code', async () => {
    await createUser('revoked@test.com');
    const org = createOrg('Revoked Corp');
    const invitation = await invite('revoked@test.com', org.id);
    await req(`/user_management/invitations/${invitation.id}/revoke`, { method: 'POST' });

    const magicRes = await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 'revoked@test.com' }),
    });
    const { code } = await json(magicRes);

    const exchange = (invitationToken?: string) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
          grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
          code,
          email: 'revoked@test.com',
          invitation_token: invitationToken,
        }),
      });

    const revokedRes = await exchange(invitation.token);
    expect(revokedRes.status).toBe(400);
    expect((await json(revokedRes)).code).toBe('invitation_invalid');

    const unknownRes = await exchange('inv_tok_does_not_exist');
    expect(unknownRes.status).toBe(400);
    expect((await json(unknownRes)).code).toBe('invitation_invalid');

    // The invitation is checked before the grant runs, so the magic auth code survives both
    // rejections and the user can still sign in.
    const retry = await exchange();
    expect(retry.status).toBe(200);
    expect((await json(retry)).organization_id).toBeNull();
  });

  it('ignores invitation_token on a grant that does not accept one', async () => {
    await createUser('refresh-invite@test.com');
    const org = createOrg('Ignored Corp');
    const invitation = await invite('refresh-invite@test.com', org.id);

    const signIn = await signInWithMagicAuth('refresh-invite@test.com');
    const { refresh_token } = await json(signIn);

    const refreshed = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token,
        invitation_token: invitation.token,
      }),
    });
    expect(refreshed.status).toBe(200);
    expect((await json(refreshed)).organization_id).toBeNull();
    // refresh_token has no invitation_token in its schema, so production would never accept it.
    expect((await readInvitation(invitation.token)).state).toBe('pending');
  });

  it('holds an invitation until the second factor clears', async () => {
    const created = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'mfa-invite@test.com', password: 'correct-horse-battery', email_verified: true }),
    });
    const user = await json(created);
    const org = createOrg('Second Factor Corp');
    const invitation = await invite('mfa-invite@test.com', org.id);

    const ws = getWorkOSStore(store);
    ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    const passwordRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'mfa-invite@test.com',
        password: 'correct-horse-battery',
        invitation_token: invitation.token,
      }),
    });
    expect(passwordRes.status).toBe(403);
    const challengeBody = await json(passwordRes);
    expect(challengeBody.code).toBe('mfa_challenge');
    // Nothing is accepted while the login is still unproven.
    expect((await readInvitation(invitation.token)).state).toBe('pending');

    const mfaRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        code: ws.authChallenges.get(challengeBody.authentication_challenge.id)!.code,
        pending_authentication_token: challengeBody.pending_authentication_token,
        authentication_challenge_id: challengeBody.authentication_challenge.id,
      }),
    });
    expect(mfaRes.status).toBe(200);
    expect((await json(mfaRes)).organization_id).toBe(org.id);
    expect((await readInvitation(invitation.token)).state).toBe('accepted');
  });

  it('reports the same error when a deferred invitation dies mid-challenge', async () => {
    const created = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'mfa-revoked@test.com', password: 'correct-horse-battery', email_verified: true }),
    });
    const user = await json(created);
    const org = createOrg('Vanishing Corp');
    const invitation = await invite('mfa-revoked@test.com', org.id);

    const ws = getWorkOSStore(store);
    ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    const passwordRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'mfa-revoked@test.com',
        password: 'correct-horse-battery',
        invitation_token: invitation.token,
      }),
    });
    const challengeBody = await json(passwordRes);
    const challengeCode = ws.authChallenges.get(challengeBody.authentication_challenge.id)!.code;

    // The invitation is withdrawn while the user is still entering their code.
    await req(`/user_management/invitations/${invitation.id}/revoke`, { method: 'POST' });

    const completeMfa = () =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
          grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
          code: challengeCode,
          pending_authentication_token: challengeBody.pending_authentication_token,
          authentication_challenge_id: challengeBody.authentication_challenge.id,
        }),
      });

    const first = await completeMfa();
    expect(first.status).toBe(400);
    expect((await json(first)).code).toBe('invitation_invalid');

    // The challenge and pending token are revalidated before they are consumed, so a retry reports
    // the same cause rather than decaying into invalid_pending_authentication_token.
    const second = await completeMfa();
    expect(second.status).toBe(400);
    expect((await json(second)).code).toBe('invitation_invalid');

    expect(ws.sessions.findBy('user_id', user.id)).toHaveLength(0);
  });

  it('defers an organization-less invitation until selection completes', async () => {
    // An invitation naming no organization cannot settle the choice for a multi-org user. It is
    // sent before the account exists, as production refuses one for an existing account.
    const invitation = await invite('org-less-invite@test.com', null);
    const user = await createUser('org-less-invite@test.com');
    joinOrg(user.id, 'Alpha Existing');
    const beta = joinOrg(user.id, 'Beta Existing');

    const res = await signInWithMagicAuth('org-less-invite@test.com', invitation.token);
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.code).toBe('organization_selection_required');
    // Not spent on a response that issued no session.
    expect((await readInvitation(invitation.token)).state).toBe('pending');

    const selected = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: body.pending_authentication_token,
        organization_id: beta.id,
      }),
    });
    expect(selected.status).toBe(200);
    expect((await json(selected)).organization_id).toBe(beta.id);
    expect((await readInvitation(invitation.token)).state).toBe('accepted');
  });

  // --- invitation_token on magic auth creation ---

  const createMagicAuth = (email: string, invitationToken?: unknown) =>
    req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email, invitation_token: invitationToken }),
    });

  const redeemMagicAuth = (email: string, code: string, invitationToken?: string) =>
    app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code,
        email,
        invitation_token: invitationToken,
      }),
    });

  const usersWithEmail = async (email: string) =>
    (await json(await req(`/user_management/users?email=${encodeURIComponent(email)}`))).data;

  const INVITATION_INVALID = {
    error: 'invitation_invalid',
    error_description: 'The invitation is invalid, expired, or has already been accepted',
  };

  it('joins the invitation organization when a code created with the token is redeemed without one', async () => {
    const org = createOrg('Create Token Corp');
    const invitation = await invite('create-token@test.com', org.id, 'admin');

    const created = await createMagicAuth('create-token@test.com', invitation.token);
    expect(created.status).toBe(201);
    const { code } = await json(created);

    // Creating the code proves nothing about the mailbox, so nothing is accepted yet.
    expect((await readInvitation(invitation.token)).state).toBe('pending');

    const res = await redeemMagicAuth('create-token@test.com', code);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBe(org.id);
    expect(decodeJwt(body.access_token).org_id).toBe(org.id);

    expect((await readInvitation(invitation.token)).state).toBe('accepted');
    const memberships = await membershipsIn(org.id);
    expect(memberships).toHaveLength(1);
    expect(memberships[0].status).toBe('active');
    expect(memberships[0].role).toEqual({ slug: 'admin' });
    expect(memberships[0].user_id).toBe(body.user.id);
  });

  it('accepts an organization-less invitation for an address the code creates', async () => {
    const invitation = await invite('create-orgless@test.com', null);

    const { code } = await json(await createMagicAuth('create-orgless@test.com', invitation.token));
    const res = await redeemMagicAuth('create-orgless@test.com', code);

    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.organization_id).toBeNull();
    const accepted = await readInvitation(invitation.token);
    expect(accepted.state).toBe('accepted');
    expect(accepted.accepted_user_id).toBe(body.user.id);
  });

  it('matches the invited address regardless of letter case', async () => {
    const org = createOrg('Case Corp');
    const invitation = await invite('Case-Token@test.com', org.id);

    const created = await createMagicAuth('case-token@test.com', invitation.token);
    expect(created.status).toBe(201);
    const res = await redeemMagicAuth('case-token@test.com', (await json(created)).code);

    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBe(org.id);
  });

  it('keeps the token for a second code and retires the first', async () => {
    const org = createOrg('Second Code Corp');
    const invitation = await invite('second-code@test.com', org.id);

    // Known codes, since two random six-digit codes can coincide.
    const ws = getWorkOSStore(store);
    const first = await json(await createMagicAuth('second-code@test.com', invitation.token));
    ws.magicAuths.update(first.id, { code: '111111' });
    const second = await json(await createMagicAuth('second-code@test.com', invitation.token));
    ws.magicAuths.update(second.id, { code: '222222' });

    const stale = await redeemMagicAuth('second-code@test.com', '111111');
    expect(stale.status).toBe(400);
    expect((await json(stale)).code).toBe('invalid_one_time_code');
    expect((await readInvitation(invitation.token)).state).toBe('pending');

    const res = await redeemMagicAuth('second-code@test.com', '222222');
    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBe(org.id);
    expect((await readInvitation(invitation.token)).state).toBe('accepted');
  });

  it('carries no invitation on a code issued without a token', async () => {
    const org = createOrg('Dropped Token Corp');
    const invitation = await invite('dropped-token@test.com', org.id);

    await createMagicAuth('dropped-token@test.com', invitation.token);
    const later = await json(await createMagicAuth('dropped-token@test.com'));

    const res = await redeemMagicAuth('dropped-token@test.com', later.code);
    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBeNull();
    expect((await readInvitation(invitation.token)).state).toBe('pending');
  });

  it('refuses an empty, unknown, revoked or accepted token on create', async () => {
    const org = createOrg('Refused Corp');
    const revoked = await invite('refused-revoked@test.com', org.id);
    await req(`/user_management/invitations/${revoked.id}/revoke`, { method: 'POST' });
    const accepted = await invite('refused-accepted@test.com', org.id);
    expect((await signInWithMagicAuth('refused-accepted@test.com', accepted.token)).status).toBe(200);

    const cases: Array<[string, string, string]> = [
      ['empty', 'refused-empty@test.com', ''],
      ['unknown', 'refused-unknown@test.com', 'inv_not_a_real_token'],
      ['revoked', 'refused-revoked@test.com', revoked.token],
      ['accepted', 'refused-accepted@test.com', accepted.token],
    ];
    for (const [label, email, token] of cases) {
      const res = await createMagicAuth(email, token);
      expect([label, res.status, await json(res)]).toEqual([label, 400, INVITATION_INVALID]);
    }
    expect(await usersWithEmail('refused-empty@test.com')).toEqual([]);
    expect(await usersWithEmail('refused-unknown@test.com')).toEqual([]);
  });

  it('refuses an expired token on create', async () => {
    const org = createOrg('Expired Corp');
    const invitation = await invite('refused-expired@test.com', org.id);
    setSystemTime(new Date(Date.now() + 8 * 24 * 60 * 60 * 1000));

    const res = await createMagicAuth('refused-expired@test.com', invitation.token);
    expect([res.status, await json(res)]).toEqual([400, INVITATION_INVALID]);
  });

  it('leaves an earlier code redeemable when a later create is refused for its token', async () => {
    await createUser('earlier-code@test.com');
    const { code } = await json(await createMagicAuth('earlier-code@test.com'));

    const refused = await createMagicAuth('earlier-code@test.com', 'inv_not_a_real_token');
    expect(refused.status).toBe(400);
    expect(await json(refused)).toEqual(INVITATION_INVALID);

    expect((await redeemMagicAuth('earlier-code@test.com', code)).status).toBe(200);
  });

  it('refuses a token issued for another address without creating a user', async () => {
    const org = createOrg('Other Address Corp');
    const invitation = await invite('invitee@test.com', org.id);

    const res = await createMagicAuth('someone-else@test.com', invitation.token);

    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      error: 'invitation_cannot_be_used_for_email',
      error_description: 'The invitation was issued for a different email address',
    });
    expect(await usersWithEmail('someone-else@test.com')).toEqual([]);
    expect((await readInvitation(invitation.token)).state).toBe('pending');
  });

  it('rejects an invitation_token that is not a string', async () => {
    const res = await createMagicAuth('not-a-string@test.com', 123);

    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invalid_request');
    expect(await usersWithEmail('not-a-string@test.com')).toEqual([]);
  });

  it('treats a null invitation_token as none', async () => {
    const res = await createMagicAuth('null-token@test.com', null);
    expect(res.status).toBe(201);
  });

  it('signs in with no organization when the invitation is revoked after create', async () => {
    const org = createOrg('Revoked Later Corp');
    const invitation = await invite('revoked-later@test.com', org.id);
    const { code } = await json(await createMagicAuth('revoked-later@test.com', invitation.token));
    await req(`/user_management/invitations/${invitation.id}/revoke`, { method: 'POST' });

    // Production accepts only an invitation that is still pending, so the code is not blocked.
    const res = await redeemMagicAuth('revoked-later@test.com', code);
    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBeNull();

    expect((await readInvitation(invitation.token)).state).toBe('revoked');
    expect(await membershipsIn(org.id)).toHaveLength(0);

    // The code was spent, as for a redemption with no invitation.
    const again = await redeemMagicAuth('revoked-later@test.com', code);
    expect(again.status).toBe(400);
    expect((await json(again)).code).toBe('one_time_code_previously_used');
  });

  it('still honors a token on the request when the stored invitation is revoked', async () => {
    const org = createOrg('Revoked Stored Corp');
    const invitation = await invite('revoked-stored@test.com', org.id);
    const { code } = await json(await createMagicAuth('revoked-stored@test.com', invitation.token));
    await req(`/user_management/invitations/${invitation.id}/revoke`, { method: 'POST' });

    const otherOrg = createOrg('Replacement Corp');
    const replacement = await invite('revoked-stored@test.com', otherOrg.id);
    const res = await redeemMagicAuth('revoked-stored@test.com', code, replacement.token);
    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBe(otherOrg.id);
  });

  it('reports a wrong code as a wrong code when the stored invitation is revoked', async () => {
    const org = createOrg('Wrong Code Corp');
    const invitation = await invite('wrong-code@test.com', org.id);
    const { code } = await json(await createMagicAuth('wrong-code@test.com', invitation.token));
    await req(`/user_management/invitations/${invitation.id}/revoke`, { method: 'POST' });

    const wrong = await redeemMagicAuth('wrong-code@test.com', code === '000000' ? '111111' : '000000');
    expect(wrong.status).toBe(400);
    expect((await json(wrong)).code).toBe('invalid_one_time_code');
  });

  it('prefers the token on the authenticate request over the one stored on the code', async () => {
    const stored = createOrg('Stored Corp');
    const requested = createOrg('Requested Corp');
    const storedInvitation = await invite('which-token@test.com', stored.id);
    const requestedInvitation = await invite('which-token@test.com', requested.id);
    const { code } = await json(await createMagicAuth('which-token@test.com', storedInvitation.token));

    const res = await redeemMagicAuth('which-token@test.com', code, requestedInvitation.token);

    expect(res.status).toBe(200);
    expect((await json(res)).organization_id).toBe(requested.id);
    expect((await readInvitation(storedInvitation.token)).state).toBe('pending');
    expect((await readInvitation(requestedInvitation.token)).state).toBe('accepted');
  });

  it('defers a stored organization-less invitation until organization selection completes', async () => {
    const invitation = await invite('create-select@test.com', null);
    const user = await createUser('create-select@test.com');
    joinOrg(user.id, 'Select Alpha');
    const beta = joinOrg(user.id, 'Select Beta');

    const { code } = await json(await createMagicAuth('create-select@test.com', invitation.token));
    const res = await redeemMagicAuth('create-select@test.com', code);
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.code).toBe('organization_selection_required');
    expect((await readInvitation(invitation.token)).state).toBe('pending');

    const selected = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: body.pending_authentication_token,
        organization_id: beta.id,
      }),
    });
    expect(selected.status).toBe(200);
    expect((await readInvitation(invitation.token)).state).toBe('accepted');
  });

  it('never exposes the stored token in the response, the GET by id or the created event', async () => {
    const org = createOrg('Hidden Token Corp');
    const invitation = await invite('hidden-token@test.com', org.id);

    const created = await createMagicAuth('hidden-token@test.com', invitation.token);
    const body = await json(created);
    const fetched = await json(await req(`/user_management/magic_auth/${body.id}`));
    const event = getWorkOSStore(store)
      .events.all()
      .find((e) => e.event === 'magic_auth.created');

    const expectedKeys = ['code', 'created_at', 'email', 'expires_at', 'id', 'object', 'updated_at', 'user_id'];
    expect(Object.keys(body).sort()).toEqual(expectedKeys);
    expect(Object.keys(fetched).sort()).toEqual(expectedKeys);
    expect(Object.keys(event!.data).sort()).toEqual(expectedKeys);
  });

  // --- MFA TOTP grant tests ---

  it('mfa-totp grant with valid code succeeds', async () => {
    const user = await createUser('mfa@test.com');
    const ws = getWorkOSStore(store);

    // Create an auth factor
    const factor = ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    // Create a challenge
    const challenge = ws.authChallenges.insert({
      object: 'authentication_challenge',
      user_id: user.id,
      factor_id: factor.id,
      expires_at: new Date(Date.now() + 600000).toISOString(),
      code: '123456',
      attempts: 0,
      verified_at: null,
    });

    // Create pending auth. MFA is a second factor; the pending token records the *primary*
    // method (here 'Password') so the completed session and response report that, not 'MFA'.
    const pendingToken = 'pending_mfa_token';
    store.setData(`pending_auth:${pendingToken}`, {
      user_id: user.id,
      organization_id: null,
      auth_method: 'Password',
      reason: 'MfaChallenge',
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        code: '123456',
        pending_authentication_token: pendingToken,
        authentication_challenge_id: challenge.id,
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.access_token).toBeDefined();
    // The response reports the primary method the MFA challenge was issued over, not 'MFA'.
    expect(body.authentication_method).toBe('Password');
  });

  it('mfa-totp grant with invalid code returns error', async () => {
    const user = await createUser('mfa2@test.com');
    const ws = getWorkOSStore(store);

    const factor = ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    const challenge = ws.authChallenges.insert({
      object: 'authentication_challenge',
      user_id: user.id,
      factor_id: factor.id,
      expires_at: new Date(Date.now() + 600000).toISOString(),
      code: '123456',
      attempts: 0,
      verified_at: null,
    });

    const pendingToken = 'pending_mfa_bad';
    store.setData(`pending_auth:${pendingToken}`, {
      user_id: user.id,
      organization_id: null,
      auth_method: 'MFA',
      reason: 'MfaChallenge',
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        code: wrongTotpCode('JBSWY3DPEHPK3PXP', ['123456']),
        pending_authentication_token: pendingToken,
        authentication_challenge_id: challenge.id,
      }),
    });
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body).toEqual({ code: 'invalid_one_time_code', message: 'Invalid one-time code' });
  });

  /** A verified factor, a challenge for it in the given state, and a pending token to finish with. */
  function mfaFixture(
    email: string,
    challengeState: Partial<{ expires_at: string; attempts: number; verified_at: string }> = {},
  ) {
    const ws = getWorkOSStore(store);
    const pendingToken = `pending_${email}`;
    return createUser(email).then((user) => {
      const factor = ws.authFactors.insert({
        object: 'authentication_factor',
        user_id: user.id,
        type: 'totp',
        last_verified_at: new Date().toISOString(),
        totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
      });
      const challenge = ws.authChallenges.insert({
        object: 'authentication_challenge',
        user_id: user.id,
        factor_id: factor.id,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        code: '123456',
        attempts: 0,
        verified_at: null,
        ...challengeState,
      });
      store.setData(`pending_auth:${pendingToken}`, {
        user_id: user.id,
        organization_id: null,
        auth_method: 'Password',
        reason: 'MfaChallenge',
      });
      const totp = (code: string) =>
        app.request('/user_management/authenticate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_id: 'client_test',
            client_secret: 'sk_test_auth',
            grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
            code,
            pending_authentication_token: pendingToken,
            authentication_challenge_id: challenge.id,
          }),
        });
      return { user, factor, challenge, totp };
    });
  }

  // The MFA grant's failures name the challenge, not an email: production hides that Magic Auth
  // and email verification are challenges underneath, but an MFA challenge is one on the wire.
  it('mfa-totp locks the challenge after three wrong codes, naming the challenge', async () => {
    const { challenge, totp } = await mfaFixture('mfa-locked@test.com');
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await json(await totp(wrongTotpCode('JBSWY3DPEHPK3PXP', ['123456'])))).code, `attempt ${attempt}`).toBe(
        'invalid_one_time_code',
      );
    }
    const res = await totp('123456');
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'one_time_code_too_many_attempts',
      message: `One-time code for '${challenge.id}' has had too many failed attempts.`,
    });
  });

  it('mfa-totp refuses a challenge already verified as one_time_code_previously_used', async () => {
    const { challenge, totp } = await mfaFixture('mfa-reused@test.com', { verified_at: new Date().toISOString() });
    const res = await totp('123456');
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'one_time_code_previously_used',
      message: `One-time code for '${challenge.id}' was previously used.`,
    });
  });

  it('mfa-totp reports an expired challenge as one_time_code_expired', async () => {
    const { challenge, totp } = await mfaFixture('mfa-stale@test.com', {
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const res = await totp('123456');
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'one_time_code_expired',
      message: `One-time code for '${challenge.id}' has expired.`,
    });
  });

  // Enrolled means verified, as production counts it: a factor whose enrollment challenge never
  // cleared is not a second factor the password grant can demand.
  it('password grant ignores a factor whose enrollment was never verified', async () => {
    const user = await createUser('unverified-factor@test.com');
    const ws = getWorkOSStore(store);
    ws.users.update(user.id, { password_hash: hashPassword('pw') });
    ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: null,
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'unverified-factor@test.com',
        password: 'pw',
      }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).access_token).toBeDefined();
  });

  describe('GET /user_management/authorize with an SSO selector', () => {
    const callback = 'http://localhost:3000/callback';

    /** An organization holding a SAML connection, seeded the way a config file would. */
    function seedSsoOrg(name: string, domain: string) {
      seedFromConfig(store, 'http://localhost:0', {
        organizations: [{ name }],
        connections: [{ name: `${name} SAML`, organization: name, connection_type: 'GenericSAML', domains: [domain] }],
      });
      const ws = getWorkOSStore(store);
      const org = ws.organizations.findOneBy('name', name)!;
      const conn = ws.connections.findOneBy('organization_id', org.id)!;
      return { org, conn };
    }

    /** Join `userId` to an organization that already exists. */
    function join(userId: string, orgId: string) {
      getWorkOSStore(store).organizationMemberships.insert({
        object: 'organization_membership',
        organization_id: orgId,
        user_id: userId,
        role: { slug: 'member' },
        status: 'active',
        external_id: null,
        metadata: {},
      });
    }

    /**
     * Start at the hosted endpoint and follow its redirects to the app's callback, as a browser
     * would, returning the hop to /sso/authorize if there was one.
     */
    async function follow(query: string) {
      const first = await app.request(`/user_management/authorize?${query}`);
      expect(first.status).toBe(302);
      const hop = first.headers.get('location')!;
      if (!hop.startsWith('/sso/authorize?')) return { hop: null, landed: new URL(hop) };
      const second = await app.request(hop);
      expect(second.status).toBe(302);
      return { hop: new URL(hop, 'http://localhost:0'), landed: new URL(second.headers.get('location')!) };
    }

    const exchange = (code: string, extra: Record<string, unknown> = {}) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: 'client_x',
          client_secret: 'sk_test_auth',
          ...extra,
        }),
      });

    it('connection_id sends the request to that connection, and the exchange is an SSO login', async () => {
      const { org, conn } = seedSsoOrg('Acme', 'acme.example.com');
      // The first seeded user, in another organization: who the hosted flow signed in before.
      const other = await createUser('first@elsewhere.example.com');
      joinOrg(other.id, 'Elsewhere');

      const { hop, landed } = await follow(
        `client_id=client_x&redirect_uri=${callback}&state=abc&connection_id=${conn.id}&login_hint=jo%40acme.example.com`,
      );
      expect(hop?.searchParams.get('connection')).toBe(conn.id);
      expect(hop?.searchParams.get('client_id')).toBe('client_x');
      expect(hop?.searchParams.get('redirect_uri')).toBe(callback);
      expect(hop?.searchParams.get('state')).toBe('abc');
      expect(hop?.searchParams.get('login_hint')).toBe('jo@acme.example.com');
      expect(landed.origin + landed.pathname).toBe(callback);
      expect(landed.searchParams.get('state')).toBe('abc');

      const res = await exchange(landed.searchParams.get('code')!);
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.authentication_method).toBe('SSO');
      expect(body.organization_id).toBe(org.id);
      expect(body.user.email).toBe('jo@acme.example.com');
      expect(getWorkOSStore(store).authCodes.all()).toHaveLength(0);
    });

    it('binds the token to the client that started the authorization, not the one redeeming it', async () => {
      const { conn } = seedSsoOrg('Acme', 'acme.example.com');
      const { landed } = await follow(`client_id=client_original&redirect_uri=${callback}&connection_id=${conn.id}`);

      const body = await json(await exchange(landed.searchParams.get('code')!, { client_id: 'client_other' }));
      expect(decodeJwt(body.access_token).client_id).toBe('client_original');
      expect(decodeJwt(body.access_token).aud).toBe('client_original');
    });

    it('organization_id alone initiates SSO when the organization holds a connection', async () => {
      const { org } = seedSsoOrg('Acme', 'acme.example.com');

      const { hop, landed } = await follow(`client_id=client_x&redirect_uri=${callback}&organization_id=${org.id}`);
      expect(hop?.searchParams.get('organization')).toBe(org.id);

      const body = await json(await exchange(landed.searchParams.get('code')!));
      expect(body.authentication_method).toBe('SSO');
      expect(body.organization_id).toBe(org.id);
    });

    it('provider=authkit keeps organization_id as a pre-selection on the hosted flow', async () => {
      const { org } = seedSsoOrg('Acme', 'acme.example.com');
      const user = await createUser('member@acme.example.com');
      join(user.id, org.id);

      const { hop, landed } = await follow(
        `client_id=client_x&provider=authkit&redirect_uri=${callback}&organization_id=${org.id}&login_hint=member%40acme.example.com`,
      );
      expect(hop).toBeNull();
      expect(landed.origin + landed.pathname).toBe(callback);
      const ws = getWorkOSStore(store);
      expect(ws.authCodes.findOneBy('code', landed.searchParams.get('code')!)?.organization_id).toBe(org.id);
      expect(ws.ssoAuthorizations.all()).toHaveLength(0);
    });

    it('organization_id for an organization without an SSO connection stays on the hosted flow', async () => {
      const user = await createUser('member@plain.example.com');
      const org = joinOrg(user.id, 'Plain Org');

      const { hop, landed } = await follow(`client_id=client_x&redirect_uri=${callback}&organization_id=${org.id}`);
      expect(hop).toBeNull();
      expect(landed.origin + landed.pathname).toBe(callback);
      const code = landed.searchParams.get('code')!;
      expect(getWorkOSStore(store).authCodes.findOneBy('code', code)?.organization_id).toBe(org.id);
    });

    it('a PKCE challenge travels with the request and binds the SSO code', async () => {
      const { conn } = seedSsoOrg('Acme', 'acme.example.com');
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      const challenge = createHash('sha256').update(verifier).digest('base64url');

      const { hop, landed } = await follow(
        `client_id=client_x&redirect_uri=${callback}&connection_id=${conn.id}&code_challenge=${challenge}&code_challenge_method=S256`,
      );
      expect(hop?.searchParams.get('code_challenge')).toBe(challenge);
      expect(hop?.searchParams.get('code_challenge_method')).toBe('S256');
      const code = landed.searchParams.get('code')!;

      const missing = await exchange(code);
      expect(missing.status).toBe(400);
      expect((await json(missing)).error).toBe('invalid_grant');

      const wrong = await exchange(code, { code_verifier: 'not-the-verifier' });
      expect(wrong.status).toBe(400);
      expect((await json(wrong)).error).toBe('invalid_grant');

      // The standalone endpoint also requires a verifier for a bound code.
      const standalone = await app.request('/sso/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: 'client_x',
          client_secret: 'sk_test_auth',
        }),
      });
      expect(standalone.status).toBe(400);
      expect((await json(standalone)).error).toBe('invalid_grant');

      // None of the failures spent the code.
      const right = await exchange(code, { code_verifier: verifier });
      expect(right.status).toBe(200);
      expect((await json(right)).authentication_method).toBe('SSO');
    });

    it('with --interactive, a connection-bound request lands on the SSO login page', async () => {
      store.setData(STORE_KEYS.interactiveAuth, true);
      const { conn } = seedSsoOrg('Acme', 'acme.example.com');

      const first = await app.request(
        `/user_management/authorize?client_id=client_x&redirect_uri=${callback}&connection_id=${conn.id}`,
      );
      expect(first.status).toBe(302);
      const page = await app.request(first.headers.get('location')!);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('SSO Login');
      expect(html).toContain('action="/sso/authorize"');
    });
  });
});

describe('AuthKit interactive auth', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
    store.setData(STORE_KEYS.interactiveAuth, true);
  });

  const json = (res: Response) => res.json() as Promise<any>;

  /** Mirrors createOrg/joinOrg in the 'Auth routes' block above, which are out of scope here. */
  const createOrg = (name: string) =>
    getWorkOSStore(store).organizations.insert({
      object: 'organization',
      name,
      external_id: null,
      metadata: {},
      stripe_customer_id: null,
      allow_profiles_outside_organization: false,
      entitlements: [],
    });

  const joinOrg = (userId: string, name: string) => {
    const org = createOrg(name);
    getWorkOSStore(store).organizationMemberships.insert({
      object: 'organization_membership',
      organization_id: org.id,
      user_id: userId,
      role: { slug: 'member' },
      status: 'active',
      external_id: null,
      metadata: {},
    });
    return org;
  };

  const seedUser = (ws: ReturnType<typeof getWorkOSStore>, email: string, name: string | null = null) =>
    ws.users.insert({
      object: 'user',
      name,
      email,
      first_name: null,
      last_name: null,
      email_verified: false,
      profile_picture_url: null,
      last_sign_in_at: null,
      external_id: null,
      metadata: {},
      locale: null,
      password_hash: null,
      impersonator: null,
    });

  it('GET /user_management/authorize returns HTML login page', async () => {
    const ws = getWorkOSStore(store);
    ws.users.insert({
      object: 'user',
      name: null,
      email: 'alice@test.com',
      first_name: null,
      last_name: null,
      email_verified: false,
      profile_picture_url: null,
      last_sign_in_at: null,
      external_id: null,
      metadata: {},
      locale: null,
      password_hash: null,
      impersonator: null,
    });

    const res = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback&state=abc');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Sign In');
    expect(html).toContain('<form');
    expect(html).toContain('name="email"');
    expect(html).toContain('name="redirect_uri"');
  });

  it('GET /user_management/authorize offers the stored accounts as a picker', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'alice@test.com', 'Alice Smith');
    seedUser(ws, 'bob@test.com');

    const res = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const html = await res.text();

    expect(html).toContain('<summary>Pick an account (2)</summary>');
    // A submit button per account, so picking one posts that email directly. Named where a
    // name is known, bare where it is not.
    expect(html).toContain('name="email" value="alice@test.com"');
    expect(html).toContain('Alice Smith');
    expect(html).toContain('name="email" value="bob@test.com"');
    // The free-text field is still there, so an unseeded address can still be typed.
    expect(html).toContain('name="email"');
    expect(html).toContain('type="email"');
  });

  it('GET /user_management/authorize lists accounts in email order', async () => {
    const ws = getWorkOSStore(store);
    // Inserted out of order, so store order and email order disagree.
    seedUser(ws, 'zoe@test.com', 'Zoe Last');
    seedUser(ws, 'alice@test.com', 'Alice First');
    seedUser(ws, 'mo@test.com', 'Mo Middle');

    const res = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const html = await res.text();

    const positions = ['alice@test.com', 'mo@test.com', 'zoe@test.com'].map((email) =>
      html.indexOf(`value="${email}"`),
    );
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('GET /user_management/authorize lists a user created after startup', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'seeded@test.com', 'Seeded User');

    // A user created through the API mid-session, which is exactly the account someone testing a
    // sign-up then wants to sign in as.
    const created = await app.request('/user_management/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: 'later@test.com', first_name: 'Later', last_name: 'User' }),
    });
    expect(created.status).toBe(201);

    const res = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const html = await res.text();

    expect(html).toContain('<summary>Pick an account (2)</summary>');
    expect(html).toContain('name="email" value="later@test.com"');
  });

  it('GET /user_management/authorize omits the picker when the store is empty', async () => {
    const res = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const html = await res.text();

    expect(html).not.toContain('<details');
    expect(html).not.toContain('Pick an account');
  });

  it('GET /user_management/authorize shows only the email field when the accounts are hidden', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'alice@test.com', 'Alice Smith');
    seedUser(ws, 'bob@test.com');
    store.setData(STORE_KEYS.interactiveHideAccounts, true);

    const res = await app.request('/user_management/authorize?redirect_uri=http://localhost:3000/callback');
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).not.toContain('<details');
    expect(html).not.toContain('Pick an account');
    expect(html).not.toContain('alice@test.com');
    expect(html).not.toContain('Alice Smith');
    expect(html).toContain('type="email"');
  });

  it('POST /user_management/authorize signs in a typed email when the accounts are hidden', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'alice@test.com');
    store.setData(STORE_KEYS.interactiveHideAccounts, true);

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ redirect_uri: 'http://localhost:3000/callback', email: 'alice@test.com' }),
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('code=');
  });

  it('POST /user_management/authorize asks which organization when a user has several', async () => {
    const ws = getWorkOSStore(store);
    const user = seedUser(ws, 'multi@test.com');
    joinOrg(user.id, 'Acme');
    joinOrg(user.id, 'Beta');

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ redirect_uri: 'http://localhost:3000/callback', email: 'multi@test.com' }),
    });

    // A page, not a redirect: production asks here rather than handing the client
    // organization_selection_required at the exchange, which a browser cannot act on.
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Select an organization');
    expect(html).toContain('name="organization_id"');
    expect(html).toContain('Acme');
    expect(html).toContain('Beta');
  });

  it('POST /user_management/authorize mints a code scoped to the chosen organization', async () => {
    const ws = getWorkOSStore(store);
    const user = seedUser(ws, 'multi2@test.com');
    const chosen = joinOrg(user.id, 'Chosen');

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: 'http://localhost:3000/callback',
        email: 'multi2@test.com',
        organization_id: chosen.id,
      }),
    });

    expect(res.status).toBe(302);
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
    expect(ws.authCodes.findOneBy('code', code)?.organization_id).toBe(chosen.id);
  });

  /** Mint an organization-scoped code the way the selection page does. */
  const mintScopedCode = async (email: string, organizationId: string) => {
    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: 'http://localhost:3000/callback',
        email,
        organization_id: organizationId,
      }),
    });
    return new URL(res.headers.get('location')!).searchParams.get('code')!;
  };

  const revokeMembership = async (userId: string, organizationId: string) => {
    const membership = getWorkOSStore(store)
      .organizationMemberships.findBy('user_id', userId)
      .find((m) => m.organization_id === organizationId)!;
    const res = await app.request(`/user_management/organization_memberships/${membership.id}/deactivate`, {
      method: 'PUT',
      headers,
    });
    expect(res.status).toBe(200);
  };

  const redeem = (code: string) =>
    app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });

  it('refuses a code whose organization membership was revoked before redemption', async () => {
    const ws = getWorkOSStore(store);
    const user = seedUser(ws, 'revoked@test.com');
    const org = joinOrg(user.id, 'Acme');

    const code = await mintScopedCode('revoked@test.com', org.id);
    await revokeMembership(user.id, org.id);

    const res = await redeem(code);

    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe('invalid_grant');
  });

  it('refuses rather than silently signing the user into their other organization', async () => {
    const ws = getWorkOSStore(store);
    const user = seedUser(ws, 'switcheroo@test.com');
    const picked = joinOrg(user.id, 'Picked');
    const other = joinOrg(user.id, 'Other');

    const code = await mintScopedCode('switcheroo@test.com', picked.id);
    await revokeMembership(user.id, picked.id);

    // Exactly one active membership is left, so re-resolving would have found it and signed the
    // user into a tenant they never chose.
    const res = await redeem(code);

    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.error).toBe('invalid_grant');
    expect(JSON.stringify(body)).not.toContain(other.id);
  });

  it('POST /user_management/authorize refuses an organization the user is not in', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'outsider@test.com');
    const other = createOrg('Someone Else');

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: 'http://localhost:3000/callback',
        email: 'outsider@test.com',
        organization_id: other.id,
      }),
    });

    // Not a redirect: a code scoped to an organization with no membership behind it puts that
    // org_id on the token with no role or permissions, which is the wrong tenant for anything
    // authorizing on it.
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('invalid_request');
  });

  it('POST /user_management/authorize refuses an organization that does not exist', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'nobody@test.com');

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: 'http://localhost:3000/callback',
        email: 'nobody@test.com',
        organization_id: 'org_does_not_exist',
      }),
    });

    expect(res.status).toBe(400);
  });

  it('POST /user_management/authorize redirects straight through for a single-organization user', async () => {
    const ws = getWorkOSStore(store);
    seedUser(ws, 'single@test.com');

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ redirect_uri: 'http://localhost:3000/callback', email: 'single@test.com' }),
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('code=');
  });

  it('GET /user_management/authorize carries organization_id through the login page, skipping the selection page', async () => {
    const ws = getWorkOSStore(store);
    const user = seedUser(ws, 'preset@test.com');
    const chosen = joinOrg(user.id, 'Preset Org');
    joinOrg(user.id, 'Other Org');

    // A caller that already knows the organization pins it on the GET. It must travel through the
    // login page as a hidden field so the POST can mint a scoped code without stopping on the
    // selection page — even though this user belongs to several organizations.
    const page = await app.request(
      `/user_management/authorize?redirect_uri=http://localhost:3000/callback&login_hint=preset@test.com&organization_id=${chosen.id}`,
    );
    const html = await page.text();
    expect(html).toContain(`name="organization_id" value="${chosen.id}"`);

    const res = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        redirect_uri: 'http://localhost:3000/callback',
        email: 'preset@test.com',
        organization_id: chosen.id,
      }),
    });

    expect(res.status).toBe(302);
    const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
    expect(ws.authCodes.findOneBy('code', code)?.organization_id).toBe(chosen.id);
  });

  describe('with --skip-organization-selection', () => {
    beforeEach(() => {
      store.setData(STORE_KEYS.interactiveSkipOrganizationSelection, true);
    });

    const signIn = (email: string, extra: Record<string, string> = {}) =>
      app.request('/user_management/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ redirect_uri: 'http://localhost:3000/callback', email, ...extra }),
      });

    it('mints a code with no organization instead of serving the selection page', async () => {
      const ws = getWorkOSStore(store);
      const user = seedUser(ws, 'deferred@test.com');
      joinOrg(user.id, 'Acme');
      joinOrg(user.id, 'Beta');

      const res = await signIn('deferred@test.com');

      expect(res.status).toBe(302);
      const code = new URL(res.headers.get('location')!).searchParams.get('code')!;
      expect(ws.authCodes.findOneBy('code', code)?.organization_id).toBeNull();
    });

    it('leaves the choice to the exchange, which the organization-selection grant then finishes', async () => {
      const ws = getWorkOSStore(store);
      const user = seedUser(ws, 'chooser@test.com');
      const acme = joinOrg(user.id, 'Acme');
      const beta = joinOrg(user.id, 'Beta');

      const code = new URL((await signIn('chooser@test.com')).headers.get('location')!).searchParams.get('code')!;
      const exchanged = await redeem(code);

      // What a headless sign-in of the same user gets: the client chooses.
      expect(exchanged.status).toBe(403);
      const selection = await json(exchanged);
      expect(selection.code).toBe('organization_selection_required');
      expect(selection.organizations.map((o: { id: string }) => o.id).sort()).toEqual([acme.id, beta.id].sort());

      const selected = await app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: 'client_test',
          client_secret: 'sk_test_auth',
          grant_type: 'urn:workos:oauth:grant-type:organization-selection',
          pending_authentication_token: selection.pending_authentication_token,
          organization_id: beta.id,
        }),
      });
      expect(selected.status).toBe(200);
      expect((await json(selected)).organization_id).toBe(beta.id);
    });

    it('still honors an organization_id the caller pre-selected, and still refuses one the user is not in', async () => {
      const ws = getWorkOSStore(store);
      const user = seedUser(ws, 'preselected@test.com');
      const chosen = joinOrg(user.id, 'Chosen');
      joinOrg(user.id, 'Other');
      const outside = createOrg('Outside');

      const scoped = await signIn('preselected@test.com', { organization_id: chosen.id });
      expect(scoped.status).toBe(302);
      const code = new URL(scoped.headers.get('location')!).searchParams.get('code')!;
      expect(ws.authCodes.findOneBy('code', code)?.organization_id).toBe(chosen.id);

      const refused = await signIn('preselected@test.com', { organization_id: outside.id });
      expect(refused.status).toBe(400);
      expect((await json(refused)).code).toBe('invalid_request');
    });

    it('signs a single-organization user into that organization at the exchange, and one in none into none, as before', async () => {
      const ws = getWorkOSStore(store);
      const user = seedUser(ws, 'only-one@test.com');
      const only = joinOrg(user.id, 'Only');
      seedUser(ws, 'no-org@test.com');

      const code = new URL((await signIn('only-one@test.com')).headers.get('location')!).searchParams.get('code')!;
      const res = await redeem(code);
      expect(res.status).toBe(200);
      expect((await json(res)).organization_id).toBe(only.id);

      const unscoped = new URL((await signIn('no-org@test.com')).headers.get('location')!).searchParams.get('code')!;
      const none = await redeem(unscoped);
      expect(none.status).toBe(200);
      expect((await json(none)).organization_id).toBeNull();
    });

    it('leaves out a deactivated membership, so one active organization is chosen at the exchange', async () => {
      const ws = getWorkOSStore(store);
      const user = seedUser(ws, 'lapsed@test.com');
      const active = joinOrg(user.id, 'Active');
      ws.organizationMemberships.insert({
        object: 'organization_membership',
        organization_id: createOrg('Lapsed').id,
        user_id: user.id,
        role: { slug: 'member' },
        status: 'inactive',
        external_id: null,
        metadata: {},
      });

      const code = new URL((await signIn('lapsed@test.com')).headers.get('location')!).searchParams.get('code')!;
      const res = await redeem(code);
      expect(res.status).toBe(200);
      expect((await json(res)).organization_id).toBe(active.id);
    });
  });

  it('GET /user_management/authorize pre-fills login_hint', async () => {
    const res = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&login_hint=bob@test.com',
    );
    const html = await res.text();
    expect(html).toContain('value="bob@test.com"');
  });

  it('POST /user_management/authorize processes form and redirects with code', async () => {
    const ws = getWorkOSStore(store);
    ws.users.insert({
      object: 'user',
      name: null,
      email: 'post@test.com',
      first_name: null,
      last_name: null,
      email_verified: false,
      profile_picture_url: null,
      last_sign_in_at: null,
      external_id: null,
      metadata: {},
      locale: null,
      password_hash: null,
      impersonator: null,
    });

    const formBody = new URLSearchParams({
      email: 'post@test.com',
      redirect_uri: 'http://localhost:3000/callback',
      state: 'xyz',
    });

    const res = await app.request('/user_management/authorize', {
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

  it('full interactive flow: form submit → code → authenticate', async () => {
    const ws = getWorkOSStore(store);
    ws.users.insert({
      object: 'user',
      name: null,
      email: 'e2e@test.com',
      first_name: null,
      last_name: null,
      email_verified: false,
      profile_picture_url: null,
      last_sign_in_at: null,
      external_id: null,
      metadata: {},
      locale: null,
      password_hash: null,
      impersonator: null,
    });

    const formBody = new URLSearchParams({
      email: 'e2e@test.com',
      redirect_uri: 'http://localhost:3000/callback',
    });

    const authRes = await app.request('/user_management/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    const tokenRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const body = await json(tokenRes);
    expect(body.user.email).toBe('e2e@test.com');
    expect(body.access_token).toBeDefined();
  });
});

describe('authentication events (spec-named, spec-shaped)', () => {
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

  async function registerUser(email: string, password: string, emailVerified = true) {
    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email, password, email_verified: emailVerified }),
    });
    return json(res);
  }

  it('emits authentication.password_succeeded with the spec payload', async () => {
    const user = await registerUser('evt-pass@test.com', 'correct-horse-battery');

    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'spec-agent' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'evt-pass@test.com',
        password: 'correct-horse-battery',
      }),
    });

    const [event] = eventsNamed('authentication.password_succeeded');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'password',
      status: 'succeeded',
      user_id: user.id,
      email: 'evt-pass@test.com',
      user_agent: 'spec-agent',
    });
    expect(event.data).toHaveProperty('ip_address');
  });

  it('emits authentication.password_failed with a required error object', async () => {
    await registerUser('evt-fail@test.com', 'correct-horse-battery');

    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'evt-fail@test.com',
        password: 'wrong',
      }),
    });
    expect(res.status).toBe(400);

    const [event] = eventsNamed('authentication.password_failed');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'password',
      status: 'failed',
      email: 'evt-fail@test.com',
      error: { code: 'invalid_credentials', message: "Invalid credentials for 'evt-fail@test.com'." },
    });
  });

  it('emits authentication.oauth_succeeded for the authorization code flow', async () => {
    await registerUser('evt-oauth@test.com', 'correct-horse-battery');

    const authRes = await app.request(
      '/user_management/authorize?redirect_uri=http://localhost:3000/callback&response_type=code',
    );
    const code = new URL(authRes.headers.get('location')!).searchParams.get('code')!;

    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code,
      }),
    });

    const [event] = eventsNamed('authentication.oauth_succeeded');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({ type: 'oauth', status: 'succeeded' });
  });

  it('emits authentication.oauth_failed for an invalid code', async () => {
    const res = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'authorization_code',
        code: 'bogus',
      }),
    });
    expect(res.status).toBe(400);

    const [event] = eventsNamed('authentication.oauth_failed');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({
      type: 'oauth',
      status: 'failed',
      error: { code: 'invalid_grant', message: "The code 'bogus' has expired or is invalid." },
    });
  });

  it('emits magic_auth.created on code request and magic_auth_succeeded on exchange', async () => {
    const user = await registerUser('evt-magic@test.com', 'correct-horse-battery');

    await req('/user_management/magic_auth', {
      method: 'POST',
      body: JSON.stringify({ email: 'evt-magic@test.com' }),
    });

    const [created] = eventsNamed('magic_auth.created');
    expect(created).toBeDefined();
    expect(created.data).toMatchObject({ user_id: user.id, email: 'evt-magic@test.com' });
    const code = created.data.code as string;

    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
        code,
        email: 'evt-magic@test.com',
      }),
    });

    const [succeeded] = eventsNamed('authentication.magic_auth_succeeded');
    expect(succeeded).toBeDefined();
    expect(succeeded.data).toMatchObject({ type: 'magic_auth', status: 'succeeded', user_id: user.id });
  });

  it('emits email_verification.created and email_verification_succeeded', async () => {
    // Unverified: production refuses to send a code to a verified mailbox.
    const user = await registerUser('evt-verify@test.com', 'correct-horse-battery', false);

    await req(`/user_management/users/${user.id}/email_verification/send`, { method: 'POST' });
    const verification = getWorkOSStore(store).emailVerifications.findBy('user_id', user.id).at(-1)!;

    const [created] = eventsNamed('email_verification.created');
    expect(created).toBeDefined();
    expect(created.data).toMatchObject({ user_id: user.id, email: 'evt-verify@test.com' });

    store.setData('pending_auth:pending_evt_verify', {
      user_id: user.id,
      organization_id: null,
      auth_method: 'Password',
      reason: 'EmailVerification',
    });
    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        code: verification.code,
        pending_authentication_token: 'pending_evt_verify',
      }),
    });

    const [succeeded] = eventsNamed('authentication.email_verification_succeeded');
    expect(succeeded).toBeDefined();
    expect(succeeded.data).toMatchObject({ type: 'email_verification', status: 'succeeded', user_id: user.id });
  });

  it('creates sessions with spec-required fields (auth_method, status, expires_at)', async () => {
    await registerUser('evt-session@test.com', 'correct-horse-battery');

    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'evt-session@test.com',
        password: 'correct-horse-battery',
      }),
    });

    const [event] = eventsNamed('session.created');
    expect(event).toBeDefined();
    expect(event.data).toMatchObject({ auth_method: 'password', status: 'active', ended_at: null });
    expect(event.data.expires_at).toBeTruthy();
  });

  it('sign-in stamps last_sign_in_at without emitting a spurious user.updated', async () => {
    // Production's sign-in stamps last_sign_in_at via a dedicated, silent updateWithSignIn
    // path — a raw DB write that bypasses the event-emitting update() — so a login fires
    // session.created alone, not user.updated. See https://github.com/workos/emulate/issues/55.
    await registerUser('evt-no-user-updated@test.com', 'correct-horse-battery');

    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'evt-no-user-updated@test.com',
        password: 'correct-horse-battery',
      }),
    });

    expect(eventsNamed('session.created')).toHaveLength(1);
    expect(eventsNamed('user.updated')).toHaveLength(0);
  });

  it('MFA session falls back to auth_method: unknown when the pending token records no mapped primary', async () => {
    const user = await registerUser('evt-mfa@test.com', 'correct-horse-battery');
    const ws = getWorkOSStore(store);

    const factor = ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });
    const challenge = ws.authChallenges.insert({
      object: 'authentication_challenge',
      user_id: user.id,
      factor_id: factor.id,
      expires_at: new Date(Date.now() + 600000).toISOString(),
      code: '123456',
      attempts: 0,
      verified_at: null,
    });
    const pendingToken = 'pending_evt_mfa';
    store.setData(`pending_auth:${pendingToken}`, {
      user_id: user.id,
      organization_id: null,
      auth_method: 'MFA',
      reason: 'MfaChallenge',
    });

    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        code: '123456',
        pending_authentication_token: pendingToken,
        authentication_challenge_id: challenge.id,
      }),
    });

    // The pending token here records only 'MFA' (not a primary factor), so the session falls
    // back to the valid 'unknown' rather than an out-of-enum value like 'mfa'.
    const [session] = eventsNamed('session.created');
    expect(session).toBeDefined();
    expect(session.data).toMatchObject({ auth_method: 'unknown' });
  });

  it('email-verification session falls back to auth_method: unknown when the pending token records no mapped primary', async () => {
    const user = await registerUser('evt-verify-session@test.com', 'correct-horse-battery', false);

    await req(`/user_management/users/${user.id}/email_verification/send`, { method: 'POST' });
    const verification = getWorkOSStore(store).emailVerifications.findBy('user_id', user.id).at(-1)!;

    // Like the MFA case above: the gate is not a primary method, so a token recording only it
    // leaves the session on the valid 'unknown' rather than an out-of-enum value.
    store.setData('pending_auth:pending_evt_verify_session', {
      user_id: user.id,
      organization_id: null,
      auth_method: 'EmailVerification',
      reason: 'EmailVerification',
    });
    await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:email-verification:code',
        code: verification.code,
        pending_authentication_token: 'pending_evt_verify_session',
      }),
    });

    const [session] = eventsNamed('session.created');
    expect(session).toBeDefined();
    expect(session.data).toMatchObject({ auth_method: 'unknown' });
  });

  it('token refresh rotates tokens without emitting login or session events', async () => {
    await registerUser('evt-refresh@test.com', 'correct-horse-battery');

    const loginRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'evt-refresh@test.com',
        password: 'correct-horse-battery',
      }),
    });
    const { refresh_token } = await json(loginRes);

    const authEventsAfterLogin = getWorkOSStore(store)
      .events.all()
      .filter((e) => e.event.startsWith('authentication.')).length;

    const refreshRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'refresh_token',
        refresh_token,
      }),
    });
    expect(refreshRes.status).toBe(200);
    // Rotation still hands back fresh tokens.
    expect((await json(refreshRes)).refresh_token).toBeTruthy();

    // A rotation is not a fresh login, so it must add no authentication.* event...
    const authEventsAfterRefresh = getWorkOSStore(store)
      .events.all()
      .filter((e) => e.event.startsWith('authentication.')).length;
    expect(authEventsAfterRefresh).toBe(authEventsAfterLogin);
    // ...no spurious oauth_succeeded, which the OAuth authMethod would otherwise fire...
    expect(eventsNamed('authentication.oauth_succeeded')).toHaveLength(0);
    // ...and it reuses the existing session rather than minting a new one.
    expect(eventsNamed('session.created')).toHaveLength(1);
    expect(getWorkOSStore(store).sessions.all()).toHaveLength(1);
  });

  it('password login for an MFA-enrolled user challenges, then keys the session to the primary factor', async () => {
    const user = await registerUser('evt-mfa-flow@test.com', 'correct-horse-battery');
    const ws = getWorkOSStore(store);
    ws.authFactors.insert({
      object: 'authentication_factor',
      user_id: user.id,
      type: 'totp',
      last_verified_at: new Date().toISOString(),
      totp: { issuer: 'Test', user: user.email, secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://...' },
    });

    // First factor: password returns an mfa_challenge carrying a pending token + challenge,
    // and creates neither a session nor a login event.
    const challengeRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'password',
        email: 'evt-mfa-flow@test.com',
        password: 'correct-horse-battery',
      }),
    });
    expect(challengeRes.status).toBe(403);
    const challengeBody = await json(challengeRes);
    expect(challengeBody.code).toBe('mfa_challenge');
    expect(challengeBody.pending_authentication_token).toBeTruthy();
    expect(challengeBody.authentication_challenge.id).toBeTruthy();
    expect(eventsNamed('session.created')).toHaveLength(0);
    expect(eventsNamed('authentication.password_succeeded')).toHaveLength(0);

    // Second factor: completing mfa-totp issues the session (code read from the store, since
    // the spec excludes it from the challenge response).
    const challengeId = challengeBody.authentication_challenge.id as string;
    const code = ws.authChallenges.get(challengeId)!.code!;
    const mfaRes = await app.request('/user_management/authenticate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: 'sk_test_auth',
        grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
        code,
        pending_authentication_token: challengeBody.pending_authentication_token,
        authentication_challenge_id: challengeId,
      }),
    });
    expect(mfaRes.status).toBe(200);

    // The event is mfa_succeeded, but the session records the primary factor (password).
    expect(eventsNamed('authentication.mfa_succeeded')).toHaveLength(1);
    const [session] = eventsNamed('session.created');
    expect(session.data).toMatchObject({ auth_method: 'password' });
  });
});
