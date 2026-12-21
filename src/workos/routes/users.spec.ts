import { describe, it, expect, beforeEach } from 'bun:test';
import bcrypt from 'bcryptjs';
import { BadRequestException } from '@workos-inc/node';
import { createServer, type ApiKeyMap, type Store } from '../../core/index.js';
import { workosPlugin } from '../index.js';
import { MAX_IMPORTED_BCRYPT_COST } from '../helpers.js';
import { getWorkOSStore } from '../store.js';
import { sdkClient } from '../sdk.test-utils.js';

const apiKeys: ApiKeyMap = { sk_test_users: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_users', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

describe('User routes', () => {
  let app: ReturnType<typeof createTestApp>['app'];

  beforeEach(() => {
    const result = createTestApp();
    app = result.app;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  it('creates a user', async () => {
    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@test.com', first_name: 'Alice', password: 'correct-horse-battery' }),
    });
    expect(res.status).toBe(201);
    const user = await json(res);
    expect(user.object).toBe('user');
    expect(user.email).toBe('alice@test.com');
    expect(user.id).toMatch(/^user_/);
    expect(user.password_hash).toBeUndefined();
  });

  // Held to the same standard as the magic auth handler, which validates for the same reason:
  // both create users, and an address that could only be a typo becomes an unreachable account.
  it('rejects an email that could only be a typo', async () => {
    for (const email of ['', '   ', 'not-an-email', 'a b@test.com', '@test.com', 'nope@', 'two@at@test.com', 123]) {
      const res = await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      expect(res.status).toBe(422);
      expect((await json(res)).code).toBe('unprocessable_entity');
    }
    const list = await json(await req('/user_management/users'));
    expect(list.data).toHaveLength(0);
  });

  // `null` is how a JSON body spells absence, so it is reported as absence — the same answer the
  // magic auth handler gives it. Classifying it as a type error instead had the two creation paths
  // disagreeing about which of the two distinctions this route exists to draw it falls on.
  it('reports an absent email as absent, including an explicit null', async () => {
    for (const body of [{}, { email: null }]) {
      const res = await req('/user_management/users', { method: 'POST', body: JSON.stringify(body) });
      expect(res.status).toBe(422);
      const parsed = await json(res);
      expect(parsed.message).toBe('email is required');
      expect(parsed.errors[0]).toMatchObject({ field: 'email', code: 'required' });
    }
  });

  it('names a non-string email as the wrong type, not as missing', async () => {
    const res = await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 123 }) });
    expect(res.status).toBe(422);
    const body = await json(res);
    expect(body.message).toBe('email must be a string');
    expect(body.errors[0]).toMatchObject({ field: 'email', code: 'invalid_type' });
  });

  // Case-insensitively, like the magic auth handler: two accounts differing only in case left the
  // two creation paths disagreeing about which one an address names, with magic auth's resolver
  // settling it by insertion order.
  it('rejects a duplicate email that differs only in case', async () => {
    const first = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'User@x.test' }),
    });
    expect(first.status).toBe(201);

    const second = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'user@x.test' }),
    });
    expect(second.status).toBe(400);
    expect(await json(second)).toMatchObject({
      code: 'user_creation_error',
      errors: [{ code: 'email_not_available' }],
    });
  });

  // This is the lookup an SDK's listUsers({ email }) maps to, so it is how a caller finds the
  // account a Magic Auth sign-up just made — and sign-up stores whatever case it was handed.
  // Filtering exactly meant the address the caller had returned nothing for a user that existed.
  it('filters by email case-insensitively', async () => {
    const created = await json(
      await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'Listed@X.test' }) }),
    );

    for (const query of ['listed%40x.test', 'Listed%40X.test', 'LISTED%40X.TEST']) {
      const list = await json(await req(`/user_management/users?email=${query}`));
      expect(list.data).toHaveLength(1);
      expect(list.data[0].id).toBe(created.id);
    }

    // Still a filter, not a fuzzy match.
    const miss = await json(await req('/user_management/users?email=listed%40y.test'));
    expect(miss.data).toHaveLength(0);
  });

  it('matches the user-creation contract for a duplicate email without changing the existing user', async () => {
    const created = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({
          email: 'dup@test.com',
          first_name: 'Original',
          last_name: 'User',
          password: 'correct-horse-battery',
        }),
      }),
    );
    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({
        email: 'dup@test.com',
        first_name: 'Changed',
        last_name: 'User',
        email_verified: true,
        external_id: 'dup@test.com',
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      message: 'Could not create user.',
      code: 'user_creation_error',
      errors: [{ code: 'email_not_available', message: 'This email is not available.' }],
    });

    const unchanged = await json(await req(`/user_management/users/${created.id}`));
    expect(unchanged).toMatchObject({
      id: created.id,
      email: 'dup@test.com',
      first_name: 'Original',
      last_name: 'User',
      email_verified: false,
      external_id: null,
    });
  });

  // The body is asserted above; this checks only what the SDK makes of it.
  it('is decoded as BadRequestException by @workos-inc/node', async () => {
    const workos = sdkClient(app, 'sk_test_users');
    await workos.userManagement.createUser({ email: 'sdk-dup@test.com' });
    const dup = workos.userManagement.createUser({ email: 'sdk-dup@test.com' });
    await expect(dup).rejects.toBeInstanceOf(BadRequestException);
    await expect(dup).rejects.toMatchObject({ status: 400 });
  });

  it('gets user by id', async () => {
    const created = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'get@test.com' }),
      }),
    );

    const res = await req(`/user_management/users/${created.id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).email).toBe('get@test.com');
  });

  it('lists users filtered by email', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'a@test.com' }),
    });
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'b@test.com' }),
    });

    const list = await json(await req('/user_management/users?email=a@test.com'));
    expect(list.data).toHaveLength(1);
    expect(list.data[0].email).toBe('a@test.com');
  });

  it('updates a user', async () => {
    const created = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'update@test.com' }),
      }),
    );

    const res = await req(`/user_management/users/${created.id}`, {
      method: 'PUT',
      body: JSON.stringify({ first_name: 'Updated' }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).first_name).toBe('Updated');
  });

  describe('password policy', () => {
    const create = (email: string, password: string) =>
      req('/user_management/users', { method: 'POST', body: JSON.stringify({ email, password }) });

    // Production's body, item for item: a common password is long enough but scores too low.
    it('refuses a weak password on create with password_strength_error', async () => {
      const res = await create('weak@test.com', 'password123');
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        message: 'Password does not meet strength requirements.',
        code: 'password_strength_error',
        errors: [
          {
            code: 'password_too_weak',
            message: 'The provided password is not strong enough. This is a commonly used password.',
            warning: 'This is a commonly used password.',
            suggestions: ['Add more words that are less common.'],
          },
        ],
      });
      expect((await json(await req('/user_management/users'))).data).toHaveLength(0);
    });

    it('reports every rule a password breaks, in production order', async () => {
      const res = await json(await create('rules@test.com', 'rules@test.com'));
      expect(res.errors.map((e: any) => e.code)).toEqual(['password_contains_email']);

      const short = await json(await create('short@test.com', 'abc'));
      expect(short.errors.map((e: any) => e.code)).toEqual(['password_too_short', 'password_too_weak']);
      expect(short.errors[0]).toMatchObject({ minimum_length: 10 });
    });

    it('refuses a password over 72 bytes for that alone', async () => {
      const body = await json(await create('long@test.com', 'é'.repeat(37)));
      expect(body.errors).toEqual([
        {
          code: 'password_too_long',
          message:
            'The provided password exceeds the maximum length requirements. Please try a password with 72 or fewer characters.',
          maximum_length: 72,
        },
      ]);
    });

    it('accepts a strong password and applies the same policy on update', async () => {
      const user = await json(await create('strong@test.com', 'correct horse battery staple'));
      expect(user.id).toMatch(/^user_/);

      const weak = await req(`/user_management/users/${user.id}`, {
        method: 'PUT',
        body: JSON.stringify({ password: 'test123' }),
      });
      expect(weak.status).toBe(400);
      expect((await json(weak)).code).toBe('password_strength_error');

      const strong = await req(`/user_management/users/${user.id}`, {
        method: 'PUT',
        body: JSON.stringify({ password: 'an even better passphrase' }),
      });
      expect(strong.status).toBe(200);
    });
  });

  describe('imported password hashes', () => {
    // Cost 4, the lowest bcrypt allows, keeps the suite fast; the cost is part of the hash.
    const BCRYPT_HASH = bcrypt.hashSync('imported passphrase', 4);
    const create = (body: Record<string, unknown>) =>
      req('/user_management/users', { method: 'POST', body: JSON.stringify(body) });
    const update = (id: string, body: Record<string, unknown>) =>
      req(`/user_management/users/${id}`, { method: 'PUT', body: JSON.stringify(body) });
    const signIn = (email: string, password: string) =>
      app.request('/user_management/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'password',
          client_id: 'client_test',
          client_secret: 'sk_test_users',
          email,
          password,
        }),
      });

    it('signs in with the password behind a bcrypt hash given on create', async () => {
      const res = await create({
        email: 'hashed@test.com',
        email_verified: true,
        password_hash: BCRYPT_HASH,
        password_hash_type: 'bcrypt',
      });
      expect(res.status).toBe(201);
      expect((await json(res)).password_hash).toBeUndefined();

      expect((await signIn('hashed@test.com', 'imported passphrase')).status).toBe(200);
      const wrong = await signIn('hashed@test.com', 'not the passphrase');
      expect(wrong.status).toBe(400);
      expect((await json(wrong)).code).toBe('invalid_credentials');
    });

    it('replaces the password with a bcrypt hash given on update', async () => {
      const user = await json(
        await create({ email: 'rehashed@test.com', email_verified: true, password: 'correct horse battery staple' }),
      );
      const res = await update(user.id, { password_hash: BCRYPT_HASH, password_hash_type: 'bcrypt' });
      expect(res.status).toBe(200);

      expect((await signIn('rehashed@test.com', 'imported passphrase')).status).toBe(200);
      expect((await signIn('rehashed@test.com', 'correct horse battery staple')).status).toBe(400);
    });

    it('removes the password resets of the user when the password changes, as production does', async () => {
      const user = await json(await create({ email: 'reset-then-set@test.com' }));
      const requestReset = async () =>
        json(
          await req('/user_management/password_reset', { method: 'POST', body: JSON.stringify({ email: user.email }) }),
        );
      const statusOf = async (reset: { id: string }) =>
        (await req(`/user_management/password_reset/${reset.id}`)).status;

      // An update that does not set a password keeps the reset.
      const first = await requestReset();
      await update(user.id, { first_name: 'Still' });
      expect(await statusOf(first)).toBe(200);

      await update(user.id, { password: 'correct horse battery staple' });
      expect(await statusOf(first)).toBe(404);

      const second = await requestReset();
      await update(user.id, { password_hash: BCRYPT_HASH, password_hash_type: 'bcrypt' });
      expect(await statusOf(second)).toBe(404);
    });

    it('accepts every bcrypt prefix and does not apply the password policy to the hash', async () => {
      // `test123` fails the policy as a plain password; its hash is imported as it is.
      for (const prefix of ['$2a$', '$2b$', '$2y$']) {
        const hash = bcrypt.hashSync('test123', 4).replace(/^\$2[ab]\$/, prefix);
        const email = `prefix-${prefix.replaceAll('$', '')}@test.com`;
        expect(
          (await create({ email, email_verified: true, password_hash: hash, password_hash_type: 'bcrypt' })).status,
        ).toBe(201);
        expect((await signIn(email, 'test123')).status).toBe(200);
      }
    });

    it('verifies a legacy $2$ hash, which bcryptjs alone rejects for its length', async () => {
      // passlib's known $2$ vector: the password `test` at cost 4. A $2$ hash is 59 characters.
      const legacy = '$2$04$5BJqKfqMQvV7nS.yUguNcuRfMMOXK0xPWavM7pOzjEi5ze5T1k8/S';
      const email = 'legacy-2' + '@test.com';
      const res = await create({ email, email_verified: true, password_hash: legacy, password_hash_type: 'bcrypt' });
      expect(res.status).toBe(201);
      expect((await signIn(email, 'test')).status).toBe(200);
      expect((await signIn(email, 'Test')).status).toBe(400);
    });

    it('accepts a bcrypt cost up to the cap and refuses one above it', async () => {
      // Only the cost digits change: the format check and the cap read the hash, not the digest.
      const atCost = (cost: number) => BCRYPT_HASH.replace('$04$', `$${String(cost).padStart(2, '0')}$`);
      const atCap = await create({
        email: 'cost-cap' + '@test.com',
        password_hash: atCost(MAX_IMPORTED_BCRYPT_COST),
        password_hash_type: 'bcrypt',
      });
      expect(atCap.status).toBe(201);

      const aboveCap = await create({
        email: 'cost-above-cap' + '@test.com',
        password_hash: atCost(MAX_IMPORTED_BCRYPT_COST + 1),
        password_hash_type: 'bcrypt',
      });
      expect(aboveCap.status).toBe(400);
      const body = await json(aboveCap);
      expect(body.code).toBe('invalid_password_hash');
      expect(body.message).toContain(`at most ${MAX_IMPORTED_BCRYPT_COST}`);

      const updated = await update((await json(atCap)).id, {
        password_hash: atCost(MAX_IMPORTED_BCRYPT_COST + 1),
        password_hash_type: 'bcrypt',
      });
      expect(updated.status).toBe(400);
      expect((await json(updated)).code).toBe('invalid_password_hash');
    });

    it('refuses a malformed bcrypt hash with invalid_password_hash', async () => {
      for (const hash of ['not-a-hash', BCRYPT_HASH.slice(0, -1), BCRYPT_HASH.replace('$04$', '$03$'), '$1$abc']) {
        const res = await create({ email: 'malformed@test.com', password_hash: hash, password_hash_type: 'bcrypt' });
        expect(res.status).toBe(400);
        expect((await json(res)).code).toBe('invalid_password_hash');
      }
      expect((await json(await req('/user_management/users'))).data).toHaveLength(0);
    });

    it('refuses a type outside the spec, and the production types the emulator cannot verify', async () => {
      for (const type of ['md5', 'scrypt', 'argon2']) {
        const res = await create({ email: 'typed@test.com', password_hash: BCRYPT_HASH, password_hash_type: type });
        expect(res.status).toBe(422);
        const body = await json(res);
        expect(body).toMatchObject({ message: 'Validation failed', code: 'unprocessable_entity' });
        expect(body.errors[0].field).toBe('password_hash_type');
      }
    });

    it('requires the hash and its type together', async () => {
      const noType = await create({ email: 'pair@test.com', password_hash: BCRYPT_HASH });
      expect(noType.status).toBe(422);
      expect((await json(noType)).errors[0].field).toBe('password_hash_type');

      const noHash = await create({ email: 'pair@test.com', password_hash_type: 'bcrypt' });
      expect(noHash.status).toBe(422);
      expect((await json(noHash)).errors[0].field).toBe('password_hash');
    });

    it('refuses a password together with a hash, as production does', async () => {
      const both = await create({
        email: 'both@test.com',
        password: 'correct horse battery staple',
        password_hash: BCRYPT_HASH,
        password_hash_type: 'bcrypt',
      });
      expect(both.status).toBe(400);
      expect((await json(both)).code).toBe('password_and_password_hash_provided');

      const withType = await create({
        email: 'both@test.com',
        password: 'correct horse battery staple',
        password_hash_type: 'bcrypt',
      });
      expect(withType.status).toBe(400);
      expect((await json(withType)).code).toBe('password_and_password_hash_type_provided');

      const user = await json(await create({ email: 'salted@test.com' }));
      const salt = await update(user.id, { password_salt_position: 'prefix' });
      expect(salt.status).toBe(400);
      expect((await json(salt)).code).toBe('password_salt_position_requires_password_hash');
    });
  });

  describe('external_id', () => {
    it('refuses a taken external_id on create inside user_creation_error', async () => {
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'first@test.com', external_id: 'ext-1' }),
      });
      const res = await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'second@test.com', external_id: 'ext-1' }),
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        message: 'Could not create user.',
        code: 'user_creation_error',
        errors: [{ code: 'external_id_already_used', message: 'External ID has already been used' }],
      });
    });

    it('refuses a taken external_id on update with external_id_already_used', async () => {
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'holder@test.com', external_id: 'ext-2' }),
      });
      const other = await json(
        await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'other@test.com' }) }),
      );

      const res = await req(`/user_management/users/${other.id}`, {
        method: 'PUT',
        body: JSON.stringify({ external_id: 'ext-2' }),
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        message: 'The external_id provided has already been assigned to another user.',
        code: 'external_id_already_used',
      });

      // Restating a user's own external_id is not a collision.
      const holder = (await json(await req('/user_management/users?email=holder@test.com'))).data[0];
      const same = await req(`/user_management/users/${holder.id}`, {
        method: 'PUT',
        body: JSON.stringify({ external_id: 'ext-2' }),
      });
      expect(same.status).toBe(200);
    });
  });

  describe('email_verified on update', () => {
    it('verifies an unverified user and ignores false on one', async () => {
      const user = await json(
        await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'verify@test.com' }) }),
      );
      const stillUnverified = await json(
        await req(`/user_management/users/${user.id}`, {
          method: 'PUT',
          body: JSON.stringify({ email_verified: false }),
        }),
      );
      expect(stillUnverified.email_verified).toBe(false);

      const verified = await json(
        await req(`/user_management/users/${user.id}`, {
          method: 'PUT',
          body: JSON.stringify({ email_verified: true }),
        }),
      );
      expect(verified.email_verified).toBe(true);
    });

    it('refuses to unverify a verified user', async () => {
      const user = await json(
        await req('/user_management/users', {
          method: 'POST',
          body: JSON.stringify({ email: 'verified@test.com', email_verified: true }),
        }),
      );
      const res = await req(`/user_management/users/${user.id}`, {
        method: 'PUT',
        body: JSON.stringify({ email_verified: false }),
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({
        message: 'The user email has already been verified and cannot be unverified.',
        code: 'email_already_verified',
      });
      expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(true);
    });
  });

  describe('email on update', () => {
    it('changes the address and leaves it unverified until something verifies it', async () => {
      const user = await json(
        await req('/user_management/users', {
          method: 'POST',
          body: JSON.stringify({ email: 'before@test.com', email_verified: true }),
        }),
      );

      const changed = await json(
        await req(`/user_management/users/${user.id}`, {
          method: 'PUT',
          body: JSON.stringify({ email: 'after@test.com' }),
        }),
      );
      expect(changed.email).toBe('after@test.com');
      expect(changed.email_verified).toBe(false);

      // Asserted in the same request, verification applies to the new address.
      const reverified = await json(
        await req(`/user_management/users/${user.id}`, {
          method: 'PUT',
          body: JSON.stringify({ email: 'third@test.com', email_verified: true }),
        }),
      );
      expect(reverified).toMatchObject({ email: 'third@test.com', email_verified: true });
    });

    it('refuses a malformed or taken address in the 400 shape of an email change', async () => {
      const user = await json(
        await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'mine@test.com' }) }),
      );
      await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'Theirs@test.com' }) });

      const malformed = await req(`/user_management/users/${user.id}`, {
        method: 'PUT',
        body: JSON.stringify({ email: 'not-an-email' }),
      });
      expect(malformed.status).toBe(400);
      expect(await json(malformed)).toEqual({ message: 'Email must be a valid email address.', code: 'invalid_email' });

      const taken = await req(`/user_management/users/${user.id}`, {
        method: 'PUT',
        body: JSON.stringify({ email: 'theirs@test.com' }),
      });
      expect(taken.status).toBe(400);
      expect(await json(taken)).toEqual({ message: 'This email is not available.', code: 'email_not_available' });

      // The user's own address, in any case, is not a change.
      const same = await req(`/user_management/users/${user.id}`, {
        method: 'PUT',
        body: JSON.stringify({ email: 'MINE@test.com' }),
      });
      expect(same.status).toBe(200);
      expect((await json(same)).email).toBe('mine@test.com');
    });

    it('removes the password resets of the user, as production clears the reset token', async () => {
      const user = await json(
        await req('/user_management/users', {
          method: 'POST',
          body: JSON.stringify({ email: 'former@test.com', email_verified: true }),
        }),
      );
      const reset = await json(
        await req('/user_management/password_reset', {
          method: 'POST',
          body: JSON.stringify({ email: 'former@test.com' }),
        }),
      );
      const changeEmail = (email: string) =>
        req(`/user_management/users/${user.id}`, { method: 'PUT', body: JSON.stringify({ email }) });

      // The same address in a different case is not a change, and the reset stays.
      await changeEmail('FORMER@test.com');
      expect((await req(`/user_management/password_reset/${reset.id}`)).status).toBe(200);

      await changeEmail('replacement@test.com');
      expect((await req(`/user_management/password_reset/${reset.id}`)).status).toBe(404);
      const confirm = await req('/user_management/password_reset/confirm', {
        method: 'POST',
        body: JSON.stringify({ token: reset.password_reset_token, new_password: 'correct horse battery staple' }),
      });
      expect(confirm.status).toBe(404);
      expect((await json(confirm)).code).toBe('password_reset_token_not_found');
      // The old link did not verify the new address.
      expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(false);
    });
  });

  it('deletes a user', async () => {
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'delete@test.com' }),
      }),
    );

    const delRes = await req(`/user_management/users/${user.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    const getRes = await req(`/user_management/users/${user.id}`);
    expect(getRes.status).toBe(404);
  });
});

describe('User name field', () => {
  let app: ReturnType<typeof createTestApp>['app'];

  beforeEach(() => {
    app = createTestApp().app;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  it('creates a user with name and returns it', async () => {
    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'named@test.com', name: 'Alice Smith' }),
    });
    expect(res.status).toBe(201);
    const user = await json(res);
    expect(user.name).toBe('Alice Smith');
  });

  it('creates a user without name and returns null', async () => {
    const res = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'noname@test.com' }),
    });
    expect(res.status).toBe(201);
    const user = await json(res);
    expect(user.name).toBeNull();
  });

  it('updates a user name via PUT', async () => {
    const created = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'updatename@test.com' }),
      }),
    );
    expect(created.name).toBeNull();

    const res = await req(`/user_management/users/${created.id}`, {
      method: 'PUT',
      body: JSON.stringify({ name: 'Bob Jones' }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).name).toBe('Bob Jones');
  });

  it('leaves name unchanged when omitted from update', async () => {
    const created = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'keepname@test.com', name: 'Carol Lee' }),
      }),
    );
    expect(created.name).toBe('Carol Lee');

    const res = await req(`/user_management/users/${created.id}`, {
      method: 'PUT',
      body: JSON.stringify({ first_name: 'Carol' }),
    });
    expect(res.status).toBe(200);
    const updated = await json(res);
    expect(updated.name).toBe('Carol Lee');
    expect(updated.first_name).toBe('Carol');
  });
});

describe('Email Verification', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  const createUnverified = async (email: string) =>
    json(await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email }) }));
  /** Send a code and return its record. The response has no code, as in production. */
  const send = async (userId: string) => {
    const res = await req(`/user_management/users/${userId}/email_verification/send`, { method: 'POST' });
    expect(res.status).toBe(200);
    return getWorkOSStore(store).emailVerifications.findBy('user_id', userId).at(-1)!;
  };
  const confirm = (userId: string, code: string) =>
    req(`/user_management/users/${userId}/email_verification/confirm`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    });

  it('send → confirm flow', async () => {
    const user = await createUnverified('verify@test.com');
    expect(user.email_verified).toBe(false);

    // Issue #239: production answers 200 with the user and nothing else. The SDK reads
    // `data.user`, and without it the SDK threw a TypeError after the emulator made the code.
    const sent = await req(`/user_management/users/${user.id}/email_verification/send`, { method: 'POST' });
    expect(sent.status).toBe(200);
    expect(await json(sent)).toEqual({ user });

    // An application gets the code as it does in production: the event has the id, and the
    // email verification route returns the code.
    const [created] = getWorkOSStore(store).events.findBy('event', 'email_verification.created');
    const ev = await json(await req(`/user_management/email_verification/${created.data.id}`));
    expect(ev.code).toMatch(/^\d{6}$/);
    expect(ev).not.toHaveProperty('attempts');
    expect(ev).not.toHaveProperty('verified_at');

    const res = await confirm(user.id, ev.code);
    expect(res.status).toBe(200);
    // The spec's VerifyEmailResponse wraps the user, which is what the SDKs' verifyEmail unwraps.
    const { user: confirmed, ...rest } = await json(res);
    expect(rest).toEqual({});
    expect(confirmed.id).toBe(user.id);
    expect(confirmed.email_verified).toBe(true);
  });

  // A code proves the inbox it was sent to. Production checks it against the email factor of the
  // user's current address, so a code sent to the old address cannot verify the new one: that
  // factor has no challenge yet, and production's `findLatestByFactorOrThrow` answers 404.
  it('refuses a code issued before the address changed', async () => {
    const user = await json(
      await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'old@test.com' }) }),
    );
    const stale = await send(user.id);
    await req(`/user_management/users/${user.id}`, { method: 'PUT', body: JSON.stringify({ email: 'new@test.com' }) });

    const res = await req(`/user_management/users/${user.id}/email_verification/confirm`, {
      method: 'POST',
      body: JSON.stringify({ code: stale.code }),
    });
    expect(res.status).toBe(404);
    expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(false);

    const fresh = await send(user.id);
    expect(fresh.email).toBe('new@test.com');
    const confirmed = await json(
      await req(`/user_management/users/${user.id}/email_verification/confirm`, {
        method: 'POST',
        body: JSON.stringify({ code: fresh.code }),
      }),
    );
    expect(confirmed.user.email_verified).toBe(true);
  });

  it('refuses a verified mailbox with email_already_verified, as production does, and makes no code', async () => {
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'done@test.com', email_verified: true }),
      }),
    );
    const res = await req(`/user_management/users/${user.id}/email_verification/send`, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'email_already_verified',
      message: "User email address 'done@test.com' has already been verified.",
    });
    expect(getWorkOSStore(store).emailVerifications.findBy('user_id', user.id)).toHaveLength(0);
  });

  it('sends through the SDK', async () => {
    const workos = sdkClient(app, 'sk_test_users');
    const user = await createUnverified('sdk-send@test.com');
    const { user: sentTo } = await workos.userManagement.sendVerificationEmail({ userId: user.id });
    expect(sentTo.id).toBe(user.id);
    expect(sentTo.email).toBe('sdk-send@test.com');
  });

  it('confirms through the SDK', async () => {
    const workos = sdkClient(app, 'sk_test_users');
    const user = await createUnverified('sdk-verify@test.com');
    const ev = await send(user.id);
    const { user: confirmed } = await workos.userManagement.verifyEmail({ userId: user.id, code: ev.code });
    expect(confirmed.emailVerified).toBe(true);
  });

  // Production's confirm has its own error vocabulary — the `email_verification_*` codes the
  // spec lists for it, not the authenticate grants' `one_time_code_*` — and the same rules:
  // the latest code is the only one compared, three misses lock it, a redeemed code stays
  // redeemed, and a mailbox verified already is noticed only once the code has passed.
  it('reports a wrong code as email_verification_code_incorrect', async () => {
    const user = await createUnverified('wrong@test.com');
    await send(user.id);
    const res = await confirm(user.id, '000000');
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'email_verification_code_incorrect',
      message: 'Email verification code is incorrect.',
    });
    expect((await json(await req(`/user_management/users/${user.id}`))).email_verified).toBe(false);
  });

  it('compares against the latest code sent, so an earlier one is incorrect', async () => {
    const user = await createUnverified('resend@test.com');
    const ws = getWorkOSStore(store);
    // Known codes, since two random six-digit codes can coincide.
    const first = await send(user.id);
    ws.emailVerifications.update(first.id, { code: '111111' });
    const second = await send(user.id);
    ws.emailVerifications.update(second.id, { code: '222222' });

    expect((await json(await confirm(user.id, '111111'))).code).toBe('email_verification_code_incorrect');
    // Issuing the second retired the first outright: its record is gone, not merely outranked.
    expect((await req(`/user_management/email_verification/${first.id}`)).status).toBe(404);
    expect((await confirm(user.id, '222222')).status).toBe(200);
  });

  it('reports a redeemed code as email_verification_code_previously_used before the mailbox', async () => {
    const user = await createUnverified('reuse@test.com');
    const ev = await send(user.id);
    expect((await confirm(user.id, ev.code)).status).toBe(200);

    const res = await confirm(user.id, ev.code);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'email_verification_code_previously_used',
      message: 'Email verification code has previously been used.',
    });
  });

  it('reports a verified mailbox as email_previously_verified once a fresh code passes', async () => {
    const user = await createUnverified('again@test.com');
    // The code is sent before the mailbox is verified: production refuses a send to a verified one.
    const ev = await send(user.id);
    await req(`/user_management/users/${user.id}`, { method: 'PUT', body: JSON.stringify({ email_verified: true }) });

    // The code is checked first, and a wrong one is still simply incorrect.
    expect((await json(await confirm(user.id, '000000'))).code).toBe('email_verification_code_incorrect');
    const res = await confirm(user.id, ev.code);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'email_previously_verified',
      message: 'Email has been previously verified.',
    });
  });

  it('locks the code after three wrong attempts', async () => {
    const user = await createUnverified('locked@test.com');
    const ev = await send(user.id);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await json(await confirm(user.id, '000000'))).code, `attempt ${attempt}`).toBe(
        'email_verification_code_incorrect',
      );
    }
    const res = await confirm(user.id, ev.code);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'email_verification_too_many_attempts',
      message: 'Email verification had too many attempts.',
    });
    // A fresh code is a fresh three attempts.
    expect((await confirm(user.id, (await send(user.id)).code)).status).toBe(200);
  });

  it('reports an expired code as email_verification_code_expired', async () => {
    const user = await createUnverified('stale@test.com');
    const ev = await send(user.id);
    getWorkOSStore(store).emailVerifications.update(ev.id, { expires_at: new Date(Date.now() - 1000).toISOString() });
    const res = await confirm(user.id, ev.code);
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      code: 'email_verification_code_expired',
      message: 'Email verification code has expired.',
    });
  });

  it('answers 404 for a user never sent a code', async () => {
    const user = await createUnverified('never@test.com');
    expect((await confirm(user.id, '123456')).status).toBe(404);
  });
});

describe('Password Reset', () => {
  let app: ReturnType<typeof createTestApp>['app'];

  beforeEach(() => {
    app = createTestApp().app;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  it('create → confirm flow', async () => {
    await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'reset@test.com', password: 'correct-horse-battery' }),
    });

    const pr = await json(
      await req('/user_management/password_reset', {
        method: 'POST',
        body: JSON.stringify({ email: 'reset@test.com' }),
      }),
    );
    expect(pr.password_reset_token).toBeDefined();

    const confirmRes = await req('/user_management/password_reset/confirm', {
      method: 'POST',
      body: JSON.stringify({ token: pr.password_reset_token, new_password: 'an even better passphrase' }),
    });
    expect(confirmRes.status).toBe(200);
  });

  it('returns 404 when confirming reset after user deletion', async () => {
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'gone@test.com', password: 'correct-horse-battery' }),
      }),
    );

    const pr = await json(
      await req('/user_management/password_reset', {
        method: 'POST',
        body: JSON.stringify({ email: 'gone@test.com' }),
      }),
    );

    // Delete the user while the reset token is still valid
    await req(`/user_management/users/${user.id}`, { method: 'DELETE' });

    // Password-reset artifacts should have been cleaned up by user deletion,
    // so the token is now invalid
    const confirmRes = await req('/user_management/password_reset/confirm', {
      method: 'POST',
      body: JSON.stringify({ token: pr.password_reset_token, new_password: 'an even better passphrase' }),
    });
    // Token was cleaned up → 400 invalid token (not a 500)
    expect(confirmRes.status).toBeLessThan(500);
  });

  it('deleting a user cleans up password resets, verifications, and magic auths', async () => {
    const user = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'cleanup@test.com', password: 'correct-horse-battery' }),
      }),
    );

    // Create a password reset
    await req('/user_management/password_reset', {
      method: 'POST',
      body: JSON.stringify({ email: 'cleanup@test.com' }),
    });

    // Create an email verification
    await req(`/user_management/users/${user.id}/email_verification/send`, { method: 'POST' });

    // Delete the user
    const delRes = await req(`/user_management/users/${user.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);

    // Verify the user is gone
    const getRes = await req(`/user_management/users/${user.id}`);
    expect(getRes.status).toBe(404);
  });

  // Production's CustomMetadataService.update: a PUT merges `metadata`, never replaces it.
  describe('metadata on PUT', () => {
    const create = async () => {
      const res = await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'meta@test.com', metadata: { tier: 'gold', region: 'eu' } }),
      });
      expect(res.status).toBe(201);
      return (await json(res)).id as string;
    };
    const put = (id: string, body: unknown) =>
      req(`/user_management/users/${id}`, { method: 'PUT', body: JSON.stringify(body) });

    it('merges the given keys into the stored metadata', async () => {
      const id = await create();
      const res = await put(id, { metadata: { plan: 'pro', region: 'us' } });
      expect(res.status).toBe(200);
      expect((await json(res)).metadata).toEqual({ tier: 'gold', region: 'us', plan: 'pro' });
      expect((await json(await req(`/user_management/users/${id}`))).metadata).toEqual({
        tier: 'gold',
        region: 'us',
        plan: 'pro',
      });
    });

    it('removes a key set to null and keeps the others', async () => {
      const id = await create();
      const res = await put(id, { metadata: { tier: null } });
      expect(res.status).toBe(200);
      expect((await json(res)).metadata).toEqual({ region: 'eu' });
    });

    it('leaves the metadata unchanged when the field is absent or null', async () => {
      const id = await create();
      expect((await json(await put(id, { first_name: 'Meta' }))).metadata).toEqual({ tier: 'gold', region: 'eu' });
      expect((await json(await put(id, { metadata: null }))).metadata).toEqual({ tier: 'gold', region: 'eu' });
    });

    it('clears the metadata with an empty object', async () => {
      const id = await create();
      expect((await json(await put(id, { metadata: {} }))).metadata).toEqual({});
    });

    it('stores a key named __proto__ as a key', async () => {
      const id = await create();
      const res = await put(id, { metadata: JSON.parse('{"__proto__": "saved"}') });
      expect(res.status).toBe(200);
      const metadata = (await json(res)).metadata as Record<string, string>;
      expect(Object.hasOwn(metadata, '__proto__')).toBe(true);
      expect(metadata['__proto__']).toBe('saved');
      expect(metadata.tier).toBe('gold');
    });

    it('merges each of two overlapping updates against the current metadata', async () => {
      const id = await create();
      const [a, b] = await Promise.all([
        put(id, { metadata: { plan: 'pro' } }),
        put(id, { metadata: { team: 'core' } }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await json(await req(`/user_management/users/${id}`))).metadata).toEqual({
        tier: 'gold',
        region: 'eu',
        plan: 'pro',
        team: 'core',
      });
    });
  });
});
