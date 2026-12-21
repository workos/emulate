import { describe, expect, it } from 'bun:test';
import { createEmulator, type Emulator, type EmulatorSeedConfig } from '../../index.js';
import { validateSeedConfig } from '../config-validator.js';

type PasswordPolicy = NonNullable<EmulatorSeedConfig['passwordPolicy']>;

// zxcvbn scores, with the dictionaries the emulator uses: 'test1234' is 1 (8 characters),
// 'summer2024' is 1 (10 characters), 'password123' is 0, 'orange-tabby' is 3 and
// 'correct horse battery staple' is 4.
function seed(passwordPolicy?: PasswordPolicy): EmulatorSeedConfig {
  return {
    ...(passwordPolicy === undefined ? {} : { passwordPolicy }),
    users: [{ email: 'seeded@example.test', password: 'seeded-password', email_verified: true }],
  };
}

function start(passwordPolicy?: PasswordPolicy) {
  return createEmulator({ port: 0, seed: seed(passwordPolicy) });
}

function request(emulator: Emulator, method: string, path: string, body: unknown) {
  return fetch(`${emulator.url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${emulator.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

let created = 0;
/** Create a user with `password`. Returns the status and the codes of the rules that it breaks. */
async function create(emulator: Emulator, password: string) {
  const response = await request(emulator, 'POST', '/user_management/users', {
    email: `user-${++created}@example.test`,
    password,
  });
  const body = (await response.json()) as { id?: string; errors?: Array<Record<string, unknown>> };
  return {
    status: response.status,
    id: body.id,
    errors: body.errors ?? [],
    codes: (body.errors ?? []).map((e) => e.code),
  };
}

describe('seeded password policy', () => {
  it('applies the seeded policy to create, update and reset, survives reset, and stays local to its instance', async () => {
    const relaxed = await start({ minimum_length: 8, minimum_strength: 0 });
    const standard = await start();
    try {
      // Production's default refuses this password for the two rules. The relaxed policy accepts it.
      const refused = await create(standard, 'test1234');
      expect(refused.status).toBe(400);
      expect(refused.codes).toEqual(['password_too_short', 'password_too_weak']);
      expect(refused.errors[0]).toMatchObject({ minimum_length: 10 });

      const user = await create(relaxed, 'test1234');
      expect(user.status).toBe(201);

      const updated = await request(relaxed, 'PUT', `/user_management/users/${user.id}`, { password: 'password123' });
      expect(updated.status).toBe(200);

      const reset = (await (
        await request(relaxed, 'POST', '/user_management/password_reset', { email: 'seeded@example.test' })
      ).json()) as { password_reset_token: string };
      const confirmed = await request(relaxed, 'POST', '/user_management/password_reset/confirm', {
        token: reset.password_reset_token,
        new_password: 'test1234',
      });
      expect(confirmed.status).toBe(200);

      // The error names the seeded length.
      const tooShort = await create(relaxed, 'abcdefg');
      expect(tooShort.status).toBe(400);
      expect(tooShort.codes).toEqual(['password_too_short']);
      expect(tooShort.errors[0]).toMatchObject({
        minimum_length: 8,
        message:
          'The provided password does not meet the minimum length requirements. ' +
          'Please try a password with 8 or more characters.',
      });

      relaxed.reset();
      expect((await create(relaxed, 'test1234')).status).toBe(201);
    } finally {
      await standard.close();
      await relaxed.close();
    }
  });

  it('uses the default for a setting that the seed omits', async () => {
    const shorter = await start({ minimum_length: 8 });
    const weaker = await start({ minimum_strength: 1 });
    try {
      expect((await create(shorter, 'test1234')).codes).toEqual(['password_too_weak']);
      expect((await create(weaker, 'test1234')).codes).toEqual(['password_too_short']);
      expect((await create(weaker, 'summer2024')).status).toBe(201);
    } finally {
      await weaker.close();
      await shorter.close();
    }
  });

  it('can be stricter than the default', async () => {
    const strict = await start({ minimum_length: 16, minimum_strength: 4 });
    try {
      const refused = await create(strict, 'orange-tabby');
      expect(refused.codes).toEqual(['password_too_short', 'password_too_weak']);
      expect(refused.errors[0]).toMatchObject({ minimum_length: 16 });
      expect((await create(strict, 'correct horse battery staple')).status).toBe(201);
    } finally {
      await strict.close();
    }
  });

  it.each([
    [{ minimum_length: -1 }, 'passwordPolicy.minimum_length'],
    [{ minimum_length: 73 }, 'passwordPolicy.minimum_length'],
    [{ minimum_length: 8.5 }, 'passwordPolicy.minimum_length'],
    [{ minimum_length: '8' }, 'passwordPolicy.minimum_length'],
    [{ minimum_length: null }, 'passwordPolicy.minimum_length'],
    [{ minimum_strength: -1 }, 'passwordPolicy.minimum_strength'],
    [{ minimum_strength: 5 }, 'passwordPolicy.minimum_strength'],
    [{ minimum_strength: 2.5 }, 'passwordPolicy.minimum_strength'],
    [{ minimum_strength: 'strong' }, 'passwordPolicy.minimum_strength'],
  ])('refuses %j at startup and in the validator', async (passwordPolicy, path) => {
    const config = seed(passwordPolicy as never);
    const validation = validateSeedConfig(config);
    expect(validation.valid).toBe(false);
    expect(validation.errors.map((error) => error.path)).toEqual([path]);
    await expect(createEmulator({ port: 0, seed: config })).rejects.toThrow(path);
  });

  it('rejects a passwordPolicy that is not an object', () => {
    const validation = validateSeedConfig(seed(8 as never));
    expect(validation.errors.map((error) => error.path)).toEqual(['passwordPolicy']);
  });

  it('accepts an empty block and the two ends of each range', () => {
    for (const passwordPolicy of [
      {},
      { minimum_length: 0, minimum_strength: 0 },
      { minimum_length: 72, minimum_strength: 4 },
    ]) {
      expect(validateSeedConfig(seed(passwordPolicy)).valid).toBe(true);
    }
  });
});
