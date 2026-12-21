/**
 * `publicUrl` (`--public-url`, `WORKOS_EMULATE_PUBLIC_URL`): the URL the emulator is reached at
 * from outside, which every link it mints is built from instead of the bound URL.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { createEmulator, type Emulator } from './index.js';
import { runCli, withCli } from './cli.test-utils.js';
import { normalizePublicUrl, publicPath } from './public-url.js';
import { getWorkOSStore } from './workos/store.js';

const PUBLIC = 'https://workos.example.test';

describe('publicUrl', () => {
  let emulator: Emulator | undefined;

  afterEach(async () => {
    await emulator?.close();
    emulator = undefined;
  });

  const post = (path: string, body: unknown) =>
    fetch(`${emulator!.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${emulator!.apiKey}` },
      body: JSON.stringify(body),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, any>;

  it('is the base of every link the emulator mints, while the emulator keeps listening on its bound URL', async () => {
    emulator = await createEmulator({
      port: 0,
      publicUrl: `${PUBLIC}/`,
      seed: {
        users: [{ email: 'public@example.com' }],
        organizations: [{ id: 'org_01PUBLICURL', name: 'Acme' }],
        invitations: [{ email: 'seeded-invite@example.com', organization_id: 'org_01PUBLICURL' }],
      },
    });
    expect(emulator.url).toStartWith('http://localhost:');
    // The trailing slash is dropped, as every link appends `/<route>` to it.
    expect(emulator.publicUrl).toBe(PUBLIC);

    const reset = await json(await post('/user_management/password_reset', { email: 'public@example.com' }));
    expect(reset.password_reset_url).toBe(`${PUBLIC}/reset-password?token=${reset.password_reset_token}`);

    const invitation = await json(await post('/user_management/invitations', { email: 'invite@example.com' }));
    expect(invitation.accept_invitation_url).toStartWith(`${PUBLIC}/user_management/invitations/accept?token=`);

    const seeded = await json(
      await fetch(`${emulator.url}/user_management/invitations?email=seeded-invite@example.com`, {
        headers: { Authorization: `Bearer ${emulator.apiKey}` },
      }),
    );
    expect(seeded.data[0].accept_invitation_url).toStartWith(`${PUBLIC}/user_management/invitations/accept?token=`);

    const device = await json(await post('/user_management/authorize/device', { client_id: 'client_public' }));
    expect(device.verification_uri).toBe(`${PUBLIC}/user_management/authorize/device/verify`);

    const portal = await json(await post('/portal/generate_link', { intent: 'sso', organization: 'org_01PUBLICURL' }));
    expect(portal.link).toBe(`${PUBLIC}/portal/sso/org_01PUBLICURL`);

    // No response contains the setup link of an IT contact. The test gets it from the store.
    const contact = await json(await post('/organizations/org_01PUBLICURL/it_contacts', { email: 'it@example.com' }));
    await post(`/organizations/org_01PUBLICURL/it_contacts/${contact.id}/invite`, { intents: ['sso'] });
    const invited = getWorkOSStore(emulator.store).itContacts.get(contact.id);
    expect(invited?.invite_setup_link).toBe(`${PUBLIC}/portal/setup/${contact.id}`);
  });

  it('survives reset(): links minted after it still use the public URL', async () => {
    emulator = await createEmulator({ port: 0, publicUrl: PUBLIC, seed: { users: [{ email: 'public@example.com' }] } });
    emulator.reset();
    const reset = await json(await post('/user_management/password_reset', { email: 'public@example.com' }));
    expect(reset.password_reset_url).toStartWith(`${PUBLIC}/reset-password?token=`);
  });

  it('uses the public URL and its path for the AuthKit issuer and discovery endpoints', async () => {
    const base = `${PUBLIC}/workos`;
    emulator = await createEmulator({ port: 0, publicUrl: base });
    const discovery = await json(
      await fetch(`${emulator.url}/user_management/client_123/.well-known/openid-configuration`),
    );
    expect(discovery).toMatchObject({
      issuer: `${base}/user_management/client_123`,
      authorization_endpoint: `${base}/user_management/authorize`,
      token_endpoint: `${base}/user_management/authenticate`,
      jwks_uri: `${base}/sso/jwks/client_123`,
    });
  });

  it.each(['oauth-authorization-server', 'openid-configuration'])(
    'uses the public URL and its path for /.well-known/%s discovery',
    async (document) => {
      const base = `${PUBLIC}/workos`;
      emulator = await createEmulator({ port: 0, publicUrl: base });
      const discovery = await json(await fetch(`${emulator.url}/.well-known/${document}`));
      expect(discovery).toMatchObject({
        issuer: base,
        authorization_endpoint: `${base}/oauth2/authorize`,
        token_endpoint: `${base}/oauth2/token`,
        jwks_uri: `${base}/oauth2/jwks`,
      });
      if (document === 'oauth-authorization-server') {
        expect(discovery.registration_endpoint).toBe(`${base}/oauth2/register`);
      }
    },
  );

  it('leaves a pinned issuer alone', async () => {
    emulator = await createEmulator({ port: 0, publicUrl: PUBLIC, issuer: 'https://issuer.example.test' });
    const discovery = await json(
      await fetch(`${emulator.url}/user_management/client_123/.well-known/openid-configuration`),
    );
    expect(discovery.issuer).toBe('https://issuer.example.test/user_management/client_123');
    expect(discovery.jwks_uri).toBe(`${PUBLIC}/sso/jwks/client_123`);
  });

  it('changes nothing when absent: links and the issuer use the bound URL', async () => {
    emulator = await createEmulator({ port: 0, seed: { users: [{ email: 'public@example.com' }] } });
    expect(emulator.publicUrl).toBeUndefined();
    const reset = await json(await post('/user_management/password_reset', { email: 'public@example.com' }));
    expect(reset.password_reset_url).toStartWith(`${emulator.url}/reset-password?token=`);
    const discovery = await json(
      await fetch(`${emulator.url}/user_management/client_123/.well-known/openid-configuration`),
    );
    expect(discovery.issuer).toBe(`${emulator.url}/user_management/client_123`);
  });

  it.each([
    'workos.example.test',
    'ftp://workos.example.test',
    'https://workos.example.test/?a=b',
    'https://workos.example.test/?',
    'https://workos.example.test/#',
    'https://u:p@workos.example.test',
  ])('refuses %s before binding', async (value) => {
    await expect(createEmulator({ port: 0, publicUrl: value })).rejects.toThrow(/^Invalid publicUrl: must /);
  });

  it('keeps a path prefix', () => {
    expect(normalizePublicUrl('https://example.test/workos//', 'x')).toBe('https://example.test/workos');
  });

  it('keeps a double-slash path on the public origin', () => {
    const href = publicPath(`${PUBLIC}//workos`, '/reset-password');
    expect(new URL(href, PUBLIC).href).toBe(`${PUBLIC}//workos/reset-password`);
  });
});

describe('--public-url / WORKOS_EMULATE_PUBLIC_URL', () => {
  const resetUrl = async (startup: { url: string; apiKey: string }) => {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${startup.apiKey}` };
    await fetch(`${startup.url}/user_management/users`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: 'cli@example.com' }),
    });
    const res = await fetch(`${startup.url}/user_management/password_reset`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: 'cli@example.com' }),
    });
    return ((await res.json()) as { password_reset_url: string }).password_reset_url;
  };

  it('reads the flag, in both forms, and reports it in the startup JSON', async () => {
    await withCli(['--public-url', `${PUBLIC}/`], {}, async (startup) => {
      expect(startup.publicUrl).toBe(PUBLIC);
      expect(await resetUrl(startup)).toStartWith(`${PUBLIC}/reset-password?token=`);
    });
    await withCli([`--public-url=${PUBLIC}`], {}, async (startup) => {
      expect(await resetUrl(startup)).toStartWith(`${PUBLIC}/`);
    });
  }, 20000);

  it('reads the environment variable', async () => {
    await withCli([], { WORKOS_EMULATE_PUBLIC_URL: PUBLIC }, async (startup) => {
      expect(startup.publicUrl).toBe(PUBLIC);
      expect(await resetUrl(startup)).toStartWith(`${PUBLIC}/`);
    });
  }, 20000);

  it('prefers the flag over the environment', async () => {
    await withCli(
      ['--public-url', PUBLIC],
      { WORKOS_EMULATE_PUBLIC_URL: 'https://env.example.test' },
      async (startup) => {
        expect(await resetUrl(startup)).toStartWith(`${PUBLIC}/`);
      },
    );
  }, 20000);

  it('leaves the startup JSON and the links as they were without it', async () => {
    await withCli([], {}, async (startup) => {
      expect(startup.publicUrl).toBeUndefined();
      expect(await resetUrl(startup)).toStartWith(`${startup.url}/`);
    });
  }, 20000);

  it('exits naming the flag or the variable a bad value came from', async () => {
    const flag = await runCli(['--public-url', 'not a url']);
    expect(flag.exitCode).toBe(1);
    expect(flag.stderr).toContain('Invalid --public-url: must be an absolute http or https URL');
    expect(flag.stderr).not.toContain('not a url');

    const value = 'https://user:fixture-password@example.test';
    const env = await runCli([], { WORKOS_EMULATE_PUBLIC_URL: value });
    expect(env.exitCode).toBe(1);
    expect(env.stderr).toContain('Invalid WORKOS_EMULATE_PUBLIC_URL: must not carry a query, fragment or credentials');
    expect(env.stderr).not.toContain('fixture-password');
  }, 20000);
});
