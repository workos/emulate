/**
 * TOTP verification: a code computed from the enrolled secret (RFC 6238, with production's otplib
 * parameters) verifies a challenge on every route that takes one, so a client using an
 * authenticator library completes enrollment and the mfa-totp grant as it does live.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { createServer, type ApiKeyMap } from '../core/index.js';
import { workosPlugin } from './index.js';
import { getWorkOSStore } from './store.js';
import { totpCode, totpCodeMatches, TOTP_STEP_SECONDS } from './helpers.js';
import { wrongTotpCode } from './totp.test-utils.js';

// RFC 6238 appendix B: the SHA-1 secret "12345678901234567890" (Base32 below) gives 94287082 at
// T = 59 s and 07081804 at T = 1111111109 s; six digits keep the last six.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('totpCode', () => {
  it('reproduces the RFC 6238 test vectors', () => {
    expect(totpCode(RFC_SECRET, 59_000)).toBe('287082');
    expect(totpCode(RFC_SECRET, 1_111_111_109_000)).toBe('081804');
    expect(totpCode(RFC_SECRET, 1_234_567_890_000)).toBe('005924');
  });

  it("matches the current step and one either side, production's window", () => {
    const now = 1_111_111_109_000;
    const step = TOTP_STEP_SECONDS * 1000;
    expect(totpCodeMatches(RFC_SECRET, totpCode(RFC_SECRET, now), now)).toBe(true);
    expect(totpCodeMatches(RFC_SECRET, totpCode(RFC_SECRET, now - step), now)).toBe(true);
    expect(totpCodeMatches(RFC_SECRET, totpCode(RFC_SECRET, now + step), now)).toBe(true);
    expect(totpCodeMatches(RFC_SECRET, totpCode(RFC_SECRET, now - 2 * step), now)).toBe(false);
    expect(totpCodeMatches(RFC_SECRET, '12345', now)).toBe(false);
    expect(totpCodeMatches('not base32!', '123456', now)).toBe(false);
  });
});

const apiKeys: ApiKeyMap = { sk_test_totp: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_totp', 'Content-Type': 'application/json' };

describe('TOTP verification on the routes', () => {
  let server: ReturnType<typeof createServer>;

  beforeEach(() => {
    server = createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
  });

  const req = (path: string, init?: RequestInit) => server.app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  it('verifies a legacy challenge with a code computed from the enrolled secret', async () => {
    const factor = await json(
      await req('/auth/factors/enroll', {
        method: 'POST',
        body: JSON.stringify({ type: 'totp', totp_issuer: 'TestApp', totp_user: 'user@test.com' }),
      }),
    );
    const challenge = await json(await req(`/auth/factors/${factor.id}/challenge`, { method: 'POST' }));

    const wrong = await json(
      await req(`/auth/challenges/${challenge.id}/verify`, {
        method: 'POST',
        body: JSON.stringify({ code: wrongTotpCode(factor.totp.secret) }),
      }),
    );
    expect(wrong.valid).toBe(false);

    const res = await req(`/auth/challenges/${challenge.id}/verify`, {
      method: 'POST',
      body: JSON.stringify({ code: totpCode(factor.totp.secret) }),
    });
    expect(res.status).toBe(201);
    expect((await json(res)).valid).toBe(true);

    // Spent: production answers the same 422 for a second verify of the same challenge.
    const again = await req(`/auth/challenges/${challenge.id}/verify`, {
      method: 'POST',
      body: JSON.stringify({ code: totpCode(factor.totp.secret) }),
    });
    expect(again.status).toBe(422);
    expect((await json(again)).code).toBe('authentication_challenge_previously_verified');
  });

  it('still verifies the code the emulator stored on the challenge', async () => {
    const factor = await json(
      await req('/auth/factors/enroll', { method: 'POST', body: JSON.stringify({ type: 'totp' }) }),
    );
    const challenge = await json(await req(`/auth/factors/${factor.id}/challenge`, { method: 'POST' }));
    const stored = getWorkOSStore(server.store).authChallenges.get(challenge.id)!.code;
    const res = await req(`/auth/challenges/${challenge.id}/verify`, {
      method: 'POST',
      body: JSON.stringify({ code: stored }),
    });
    expect((await json(res)).valid).toBe(true);
  });

  it('completes enrollment and the mfa-totp grant with computed codes, as an authenticator app would', async () => {
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'totp@test.com', password: 'correct-horse-battery', email_verified: true }),
      }),
    );
    const enrolled = await json(
      await req(`/user_management/users/${user.id}/auth_factors`, {
        method: 'POST',
        body: JSON.stringify({ type: 'totp', totp_issuer: 'TestApp', totp_user: 'totp@test.com' }),
      }),
    );
    const secret = enrolled.authentication_factor.totp.secret;
    const verified = await req(`/auth/challenges/${enrolled.authentication_challenge.id}/verify`, {
      method: 'POST',
      body: JSON.stringify({ code: totpCode(secret) }),
    });
    expect((await json(verified)).valid).toBe(true);
    expect((await json(await req(`/user_management/users/${user.id}/auth_factors`))).data).toHaveLength(1);

    const authenticate = (body: Record<string, unknown>) =>
      server.app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: 'client_test', client_secret: 'sk_test_totp', ...body }),
      });
    const gate = await authenticate({
      grant_type: 'password',
      email: 'totp@test.com',
      password: 'correct-horse-battery',
    });
    expect(gate.status).toBe(403);
    const challenge = await json(gate);
    expect(challenge.code).toBe('mfa_challenge');

    const res = await authenticate({
      grant_type: 'urn:workos:oauth:grant-type:mfa-totp',
      pending_authentication_token: challenge.pending_authentication_token,
      authentication_challenge_id: challenge.authentication_challenge.id,
      code: totpCode(secret),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).user.id).toBe(user.id);
  });
});
