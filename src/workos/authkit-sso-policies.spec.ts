/**
 * Hosted AuthKit applies organization and domain policies once the email is known: an
 * organization that requires SSO takes the sign-in to its IdP. Both settings are seeded, and a
 * seed that sets neither keeps the hosted flow.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { createEmulator, type Emulator, type EmulatorSeedConfig, type InteractiveAuthOptions } from '../index.js';
import { validateSeedConfig } from './config-validator.js';
import { getWorkOSStore } from './store.js';

const callback = 'http://localhost:3000/callback';

describe('Hosted AuthKit SSO policies', () => {
  let emulator: Emulator | undefined;

  afterEach(async () => {
    await emulator?.close();
    emulator = undefined;
  });

  /**
   * Acme requires SSO and its domain policy covers acme.test. Globex requires SSO with no domain
   * policy, Initech allows other methods; both verify shared.test. Plain has no connection.
   */
  const seed: EmulatorSeedConfig = {
    users: [
      { email: 'first@elsewhere.test' },
      { email: 'ann@acme.test' },
      { email: 'gus@shared.test' },
      { email: 'ian@shared.test' },
      { email: 'both@shared.test' },
      { email: 'guest@elsewhere.test' },
    ],
    organizations: [
      {
        name: 'Plain',
        memberships: [{ email: 'first@elsewhere.test' }, { email: 'ann@acme.test' }],
      },
      {
        name: 'Acme',
        domains: [{ domain: 'acme.test', state: 'verified' }],
        require_sso: true,
        domain_policy: ['acme.test'],
      },
      {
        name: 'Globex',
        domains: [{ domain: 'shared.test', state: 'verified' }],
        require_sso: true,
        memberships: [{ email: 'gus@shared.test' }, { email: 'both@shared.test' }, { email: 'guest@elsewhere.test' }],
      },
      {
        name: 'Initech',
        domains: [{ domain: 'shared.test', state: 'verified' }],
        memberships: [{ email: 'ian@shared.test' }, { email: 'both@shared.test' }],
      },
    ],
    connections: [
      { name: 'Acme SAML', organization: 'Acme', connection_type: 'GenericSAML' },
      { name: 'Globex SAML', organization: 'Globex', connection_type: 'GenericSAML' },
      { name: 'Initech SAML', organization: 'Initech', connection_type: 'GenericSAML' },
    ],
  };

  async function boot(options: { interactiveAuth?: boolean | InteractiveAuthOptions } = {}) {
    emulator = await createEmulator({ port: 0, seed, ...options });
    const res = await fetch(`${emulator.url}/organizations`, { headers: { Authorization: 'Bearer sk_test_default' } });
    const { data } = (await res.json()) as { data: Array<{ id: string; name: string }> };
    return Object.fromEntries(data.map((o) => [o.name, o.id]));
  }

  /** Start at the hosted endpoint and follow to the callback, reporting the SSO hop if any. */
  async function follow(query: Record<string, string>) {
    const params = new URLSearchParams({
      client_id: 'client_x',
      provider: 'authkit',
      redirect_uri: callback,
      ...query,
    });
    const first = await fetch(`${emulator!.url}/user_management/authorize?${params}`, { redirect: 'manual' });
    expect(first.status).toBe(302);
    const location = first.headers.get('location')!;
    if (!location.startsWith('/sso/authorize?')) return { hop: null, landed: new URL(location) };
    const second = await fetch(`${emulator!.url}${location}`, { redirect: 'manual' });
    expect(second.status).toBe(302);
    return { hop: new URL(location, emulator!.url), landed: new URL(second.headers.get('location')!) };
  }

  async function exchange(code: string, extra: Record<string, string> = {}) {
    const res = await fetch(`${emulator!.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: 'client_x',
        client_secret: 'sk_test_default',
        ...extra,
      }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it('a domain policy that requires SSO wins over the selected organization', async () => {
    const orgs = await boot();
    const { hop, landed } = await follow({
      login_hint: 'ann@acme.test',
      organization_id: orgs.Plain,
      state: 'abc',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    });
    expect(hop?.searchParams.get('organization')).toBe(orgs.Acme);
    expect(hop?.searchParams.get('client_id')).toBe('client_x');
    expect(hop?.searchParams.get('redirect_uri')).toBe(callback);
    expect(hop?.searchParams.get('state')).toBe('abc');
    expect(hop?.searchParams.get('login_hint')).toBe('ann@acme.test');
    expect(hop?.searchParams.get('code_challenge_method')).toBe('S256');
    expect(landed.searchParams.get('state')).toBe('abc');

    const { status, body } = await exchange(landed.searchParams.get('code')!, {
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    });
    expect(status).toBe(200);
    expect(body.authentication_method).toBe('SSO');
    expect(body.organization_id).toBe(orgs.Acme);
    expect(body.user.email).toBe('ann@acme.test');
  });

  it('a domain policy governs an address with no account yet', async () => {
    const orgs = await boot();
    const { hop, landed } = await follow({ login_hint: 'new@acme.test' });
    expect(hop?.searchParams.get('organization')).toBe(orgs.Acme);

    const { body } = await exchange(landed.searchParams.get('code')!);
    expect(body.authentication_method).toBe('SSO');
    expect(body.user.email).toBe('new@acme.test');
  });

  it('pre-selecting an organization that requires SSO sends its member to SSO', async () => {
    const orgs = await boot();
    const { hop, landed } = await follow({ login_hint: 'guest@elsewhere.test', organization_id: orgs.Globex });
    expect(hop?.searchParams.get('organization')).toBe(orgs.Globex);

    const { body } = await exchange(landed.searchParams.get('code')!);
    expect(body.authentication_method).toBe('SSO');
    expect(body.organization_id).toBe(orgs.Globex);
  });

  it('the sole membership among the organizations that verified the domain decides', async () => {
    const orgs = await boot();
    const sso = await follow({ login_hint: 'gus@shared.test' });
    expect(sso.hop?.searchParams.get('organization')).toBe(orgs.Globex);

    // Initech verified the same domain and allows other methods.
    const hosted = await follow({ login_hint: 'ian@shared.test' });
    expect(hosted.hop).toBeNull();
    expect((await exchange(hosted.landed.searchParams.get('code')!)).body.authentication_method).not.toBe('SSO');
  });

  it('stays on the hosted flow when no single organization decides', async () => {
    const orgs = await boot();
    // A member of both organizations that verified the domain.
    expect((await follow({ login_hint: 'both@shared.test' })).hop).toBeNull();
    // A guest of an SSO-only organization who did not select it.
    expect((await follow({ login_hint: 'guest@elsewhere.test' })).hop).toBeNull();
    // Selecting the organization that allows other methods.
    expect((await follow({ login_hint: 'both@shared.test', organization_id: orgs.Initech })).hop).toBeNull();
    // No login_hint: the first user, whom no policy governs.
    expect((await follow({})).hop).toBeNull();
  });

  it('with --interactive, the email page hands a governed address to the SSO login page', async () => {
    const orgs = await boot({ interactiveAuth: true });
    const res = await fetch(`${emulator!.url}/user_management/authorize`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ client_id: 'client_x', redirect_uri: callback, email: 'ann@acme.test' }),
    });
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(location.startsWith('/sso/authorize?')).toBe(true);
    expect(new URLSearchParams(location.split('?')[1]).get('organization')).toBe(orgs.Acme);

    const html = await (await fetch(`${emulator!.url}${location}`)).text();
    expect(html).toContain('SSO Login');
    expect(html).toContain('ann@acme.test');
  });

  it('an organization that requires SSO but holds no connection keeps the hosted flow', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: {
        users: [{ email: 'ann@acme.test' }],
        organizations: [
          {
            name: 'Acme',
            domains: [{ domain: 'acme.test', state: 'verified' }],
            require_sso: true,
            domain_policy: ['acme.test'],
          },
        ],
      },
    });
    expect((await follow({ login_hint: 'ann@acme.test' })).hop).toBeNull();
  });

  it('a selection the person is not a member of ends the search', async () => {
    const orgs = await boot();
    // Gus alone would go to Globex. Production branches on the selection before it looks the
    // email up, so selecting Plain does not fall back to his Globex membership.
    const params = new URLSearchParams({
      client_id: 'client_x',
      provider: 'authkit',
      redirect_uri: callback,
      login_hint: 'gus@shared.test',
      organization_id: orgs.Plain,
    });
    const res = await fetch(`${emulator!.url}/user_management/authorize?${params}`, { redirect: 'manual' });
    expect(res.headers.get('location') ?? '').not.toContain('/sso/authorize');
  });

  it('matches a domain policy written with padding or capitals', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: {
        organizations: [
          {
            name: 'Padded',
            domains: [{ domain: ' Padded.test ', state: 'verified' }],
            require_sso: true,
            domain_policy: [' PADDED.test '],
          },
        ],
        connections: [{ name: 'Padded SAML', organization: 'Padded', connection_type: 'GenericSAML' }],
      },
    });
    const { hop } = await follow({ login_hint: 'new@padded.test' });
    expect(hop?.pathname).toBe('/sso/authorize');
  });

  it('rejects a domain policy the seed cannot back', () => {
    const { valid, errors } = validateSeedConfig({
      organizations: [
        {
          name: 'Acme',
          domains: [
            { domain: 'acme.test', state: 'verified' },
            { domain: 'pending.test', state: 'pending' },
          ],
          require_sso: 'yes' as unknown as boolean,
          domain_policy: ['ACME.test', 'pending.test', 'other.test'],
        },
        {
          name: 'Rival',
          domains: [{ domain: 'acme.test', state: 'verified' }],
          domain_policy: ['acme.test'],
        },
      ],
    });
    expect(valid).toBe(false);
    expect(errors.map((e) => e.path)).toEqual([
      'organizations[0].require_sso',
      'organizations[0].domain_policy[1]',
      'organizations[0].domain_policy[2]',
      'organizations[1].domain_policy[0]',
    ]);
  });

  it('refuses selecting an SSO-required organization through organization-selection under skipOrganizationSelection', async () => {
    const orgs = await boot({ interactiveAuth: { skipOrganizationSelection: true } });
    const connsRes = await fetch(`${emulator!.url}/connections?organization_id=${orgs.Globex}`, {
      headers: { Authorization: 'Bearer sk_test_default' },
    });
    const globexConnId = ((await connsRes.json()) as { data: Array<{ id: string }> }).data[0].id;

    // both@shared.test belongs to Globex (require_sso) and Initech (non-SSO), both verifying
    // shared.test, so authorize cannot decide yet and defers the choice to the exchange.
    const submit = await fetch(`${emulator!.url}/user_management/authorize`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ client_id: 'client_x', redirect_uri: callback, email: 'both@shared.test' }),
    });
    expect(submit.status).toBe(302);
    const code = new URL(submit.headers.get('location')!).searchParams.get('code')!;

    const exchanged = await exchange(code);
    expect(exchanged.status).toBe(403);
    expect(exchanged.body.code).toBe('organization_selection_required');
    const pendingToken = exchanged.body.pending_authentication_token as string;

    const refused = await fetch(`${emulator!.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: pendingToken,
        organization_id: orgs.Globex,
        client_id: 'client_x',
        client_secret: 'sk_test_default',
      }),
    });
    expect(refused.status).toBe(400);
    const refusedBody = (await refused.json()) as Record<string, unknown>;
    expect(refusedBody).toEqual({
      error: 'sso_required',
      error_description: 'User must authenticate using one of the matching connections.',
      email: 'both@shared.test',
      connection_ids: [globexConnId],
      pending_authentication_token: pendingToken,
    });
    expect(getWorkOSStore(emulator!.store).sessions.all()).toHaveLength(0);

    // The pending token was not consumed, so choosing the non-SSO organization still succeeds.
    const allowed = await fetch(`${emulator!.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: pendingToken,
        organization_id: orgs.Initech,
        client_id: 'client_x',
        client_secret: 'sk_test_default',
      }),
    });
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { organization_id: string }).organization_id).toBe(orgs.Initech);
  });

  it('still allows organization-selection for a require_sso organization that holds no SSO connection', async () => {
    emulator = await createEmulator({
      port: 0,
      interactiveAuth: { skipOrganizationSelection: true },
      seed: {
        users: [{ email: 'both@shared.test' }],
        organizations: [
          { name: 'NoConnSSO', require_sso: true, memberships: [{ email: 'both@shared.test' }] },
          { name: 'Plain', memberships: [{ email: 'both@shared.test' }] },
        ],
      },
    });
    const submit = await fetch(`${emulator.url}/user_management/authorize`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ client_id: 'client_x', redirect_uri: callback, email: 'both@shared.test' }),
    });
    const code = new URL(submit.headers.get('location')!).searchParams.get('code')!;
    const exchanged = await exchange(code);
    expect(exchanged.status).toBe(403);
    const noConn = (exchanged.body.organizations as Array<{ id: string; name: string }>).find(
      (o) => o.name === 'NoConnSSO',
    )!;

    const selected = await fetch(`${emulator.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:workos:oauth:grant-type:organization-selection',
        pending_authentication_token: exchanged.body.pending_authentication_token,
        organization_id: noConn.id,
        client_id: 'client_x',
        client_secret: 'sk_test_default',
      }),
    });
    expect(selected.status).toBe(200);
    expect(((await selected.json()) as { organization_id: string }).organization_id).toBe(noConn.id);
  });
});
