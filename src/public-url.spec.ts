/**
 * `publicUrl` (`--public-url`, `WORKOS_EMULATE_PUBLIC_URL`): the URL the emulator is reached at
 * from outside, which every link it mints is built from instead of the bound URL.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { createEmulator, type Emulator } from './index.js';
import { runCli, withCli } from './cli.test-utils.js';
import { normalizePublicUrl } from './public-url.js';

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
  });

  it('survives reset(): links minted after it still use the public URL', async () => {
    emulator = await createEmulator({ port: 0, publicUrl: PUBLIC, seed: { users: [{ email: 'public@example.com' }] } });
    emulator.reset();
    const reset = await json(await post('/user_management/password_reset', { email: 'public@example.com' }));
    expect(reset.password_reset_url).toStartWith(`${PUBLIC}/reset-password?token=`);
  });

  it('is the default issuer, as the bound URL is without it', async () => {
    emulator = await createEmulator({ port: 0, publicUrl: PUBLIC });
    const discovery = await json(
      await fetch(`${emulator.url}/user_management/client_123/.well-known/openid-configuration`),
    );
    expect(discovery.issuer).toBe(`${PUBLIC}/user_management/client_123`);
  });

  it('leaves a pinned issuer alone', async () => {
    emulator = await createEmulator({ port: 0, publicUrl: PUBLIC, issuer: 'https://issuer.example.test' });
    const discovery = await json(
      await fetch(`${emulator.url}/user_management/client_123/.well-known/openid-configuration`),
    );
    expect(discovery.issuer).toBe('https://issuer.example.test/user_management/client_123');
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

  it.each(['workos.example.test', 'ftp://workos.example.test', 'https://workos.example.test/?a=b'])(
    'refuses %s before binding',
    async (value) => {
      await expect(createEmulator({ port: 0, publicUrl: value })).rejects.toThrow(`Invalid publicUrl: ${value}`);
    },
  );

  it.each([
    ['https://admin:hunter2@workos.example.test', 'https://***@workos.example.test'],
    ['https://admin:hunter 2@workos.example.test', 'https://***@workos.example.test'],
    ['admin:hunter2@workos.example.test', '***@workos.example.test'],
  ])('refuses %s without printing the credentials', async (value, shown) => {
    const error = await createEmulator({ port: 0, publicUrl: value }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const { message } = error as Error;
    expect(message).toContain(`Invalid publicUrl: ${shown} `);
    expect(message).not.toContain('hunter');
    expect(message).not.toContain('admin');
  });

  it('keeps a path prefix', () => {
    expect(normalizePublicUrl('https://example.test/workos//', 'x')).toBe('https://example.test/workos');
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
    expect(flag.stderr).toContain('Invalid --public-url: not a url');

    const env = await runCli([], { WORKOS_EMULATE_PUBLIC_URL: 'ftp://example.test' });
    expect(env.exitCode).toBe(1);
    expect(env.stderr).toContain('Invalid WORKOS_EMULATE_PUBLIC_URL: ftp://example.test');
  }, 20000);
});
