/**
 * Pinning organization, user, membership, directory, directory group and directory user ids in
 * a seed file. WorkOS ids are foreign keys that live in an application's database, so a seed
 * must be able to declare the id a backend already references — otherwise a fresh, generated id
 * never matches the copied data and the restart-minted id churns duplicate rows. These tests
 * prove a pinned id is what the API returns, what a login token carries, and what an event or
 * webhook delivers, and that a stored membership id still addresses the membership.
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { createEmulator, type Emulator } from '../index.js';
import { validateSeedConfig } from './config-validator.js';

const PINNED_ORG_ID = 'org_01ABCDEFGHIJKLMNOPQRSTUVWX';
const PINNED_USER_ID = 'user_01ABCDEFGHIJKLMNOPQRSTUVWX';
const PINNED_MEMBERSHIP_ID = 'om_01ABCDEFGHIJKLMNOPQRSTUVWX';

interface ReceivedWebhook {
  event: string;
  data: Record<string, any>;
}

interface WebhookReceiver {
  url: string;
  received: ReceivedWebhook[];
  close: () => Promise<void>;
}

function startWebhookReceiver(): Promise<WebhookReceiver> {
  const received: ReceivedWebhook[] = [];
  const server: Server = createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => (rawBody += chunk));
    req.on('end', () => {
      received.push(JSON.parse(rawBody));
      res.writeHead(200).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/webhooks`,
        received,
        close: () => new Promise((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

/** Decode a JWT payload without verifying — the test only inspects claims. */
function decodeJwt(token: string): Record<string, any> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf-8'));
}

/**
 * Poll until a predicate over received webhooks holds, or a timeout elapses. Webhook
 * delivery is fire-and-forget, so a fixed sleep races delivery on a slow runner; wait for
 * the events to actually arrive instead.
 */
async function waitForWebhooks(
  receiver: WebhookReceiver,
  predicate: (received: ReceivedWebhook[]) => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate(receiver.received)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('Seeding pinned organization, user and membership ids', () => {
  let emulator: Emulator | undefined;
  let receiver: WebhookReceiver | undefined;

  afterEach(async () => {
    await emulator?.close();
    await receiver?.close();
    emulator = undefined;
    receiver = undefined;
  });

  const auth = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });

  it('returns the pinned organization id from the API', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: { organizations: [{ id: PINNED_ORG_ID, name: 'Preview Org' }] },
    });

    const res = await fetch(`${emulator.url}/organizations/${PINNED_ORG_ID}`, { headers: auth(emulator.apiKey) });
    expect(res.status).toBe(200);
    const org = (await res.json()) as any;
    expect(org.id).toBe(PINNED_ORG_ID);
    expect(org.name).toBe('Preview Org');
  });

  it('returns the pinned user id from the API', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: { users: [{ id: PINNED_USER_ID, email: 'operator@acme.com', password: 'secret', email_verified: true }] },
    });

    const res = await fetch(`${emulator.url}/user_management/users/${PINNED_USER_ID}`, {
      headers: auth(emulator.apiKey),
    });
    expect(res.status).toBe(200);
    const user = (await res.json()) as any;
    expect(user.id).toBe(PINNED_USER_ID);
    expect(user.email).toBe('operator@acme.com');
  });

  it('reports the pinned ids in login tokens', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: {
        users: [{ id: PINNED_USER_ID, email: 'operator@acme.com', password: 'secret', email_verified: true }],
        organizations: [
          {
            id: PINNED_ORG_ID,
            name: 'Preview Org',
            memberships: [{ email: 'operator@acme.com', role: 'member', status: 'active' }],
          },
        ],
      },
    });

    // Password login resolves the pinned user id into the response and the access token.
    const loginRes = await fetch(`${emulator.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: emulator.apiKey,
        grant_type: 'password',
        email: 'operator@acme.com',
        password: 'secret',
      }),
    });
    expect(loginRes.status).toBe(200);
    const login = (await loginRes.json()) as any;
    expect(login.user.id).toBe(PINNED_USER_ID);
    expect(decodeJwt(login.access_token).sub).toBe(PINNED_USER_ID);

    // Selecting the org (switchToOrganization) scopes the session to the pinned org id.
    const orgRes = await fetch(`${emulator.url}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'client_test',
        client_secret: emulator.apiKey,
        grant_type: 'refresh_token',
        refresh_token: login.refresh_token,
        organization_id: PINNED_ORG_ID,
      }),
    });
    expect(orgRes.status).toBe(200);
    const scoped = (await orgRes.json()) as any;
    expect(scoped.organization_id).toBe(PINNED_ORG_ID);
    expect(decodeJwt(scoped.access_token).org_id).toBe(PINNED_ORG_ID);
  });

  it('addresses a seeded membership by its pinned id', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: {
        users: [{ id: PINNED_USER_ID, email: 'operator@acme.com' }],
        organizations: [
          {
            id: PINNED_ORG_ID,
            name: 'Preview Org',
            memberships: [{ id: PINNED_MEMBERSHIP_ID, email: 'operator@acme.com', role: 'member' }],
          },
        ],
        roles: [{ slug: 'admin', name: 'Admin' }],
      },
    });
    const memberships = `${emulator.url}/user_management/organization_memberships`;

    // A backend reads the membership id from the list and stores it ...
    const listRes = await fetch(`${memberships}?user_id=${PINNED_USER_ID}`, { headers: auth(emulator.apiKey) });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as any;
    expect(list.data.map((m: any) => m.id)).toEqual([PINNED_MEMBERSHIP_ID]);

    // ... and later changes the role and removes the member by that stored id.
    const updateRes = await fetch(`${memberships}/${PINNED_MEMBERSHIP_ID}`, {
      method: 'PUT',
      headers: auth(emulator.apiKey),
      body: JSON.stringify({ role_slug: 'admin' }),
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as any;
    expect(updated.id).toBe(PINNED_MEMBERSHIP_ID);
    expect(updated.role.slug).toBe('admin');

    const deleteRes = await fetch(`${memberships}/${PINNED_MEMBERSHIP_ID}`, {
      method: 'DELETE',
      headers: auth(emulator.apiKey),
    });
    expect(deleteRes.status).toBe(200);
  });

  it('delivers the pinned ids in webhooks', async () => {
    receiver = await startWebhookReceiver();
    // An endpoint from a seed file receives no deliveries for that same seed data — it is
    // registered last, mirroring real WorkOS — so the pinned ids are carried by the events
    // the mutations below fire after seeding.
    emulator = await createEmulator({
      port: 0,
      seed: {
        users: [{ id: PINNED_USER_ID, email: 'operator@acme.com', password: 'secret' }],
        organizations: [{ id: PINNED_ORG_ID, name: 'Preview Org' }],
        webhookEndpoints: [{ endpoint_url: receiver.url, events: ['organization.updated', 'user.updated'] }],
      },
    });

    await fetch(`${emulator.url}/organizations/${PINNED_ORG_ID}`, {
      method: 'PUT',
      headers: auth(emulator.apiKey),
      body: JSON.stringify({ name: 'Preview Org Renamed' }),
    });
    await fetch(`${emulator.url}/user_management/users/${PINNED_USER_ID}`, {
      method: 'PUT',
      headers: auth(emulator.apiKey),
      body: JSON.stringify({ first_name: 'Operator' }),
    });

    await waitForWebhooks(
      receiver,
      (received) =>
        received.some((w) => w.event === 'organization.updated') && received.some((w) => w.event === 'user.updated'),
    );

    const orgEvent = receiver.received.find((w) => w.event === 'organization.updated');
    expect(orgEvent?.data.id).toBe(PINNED_ORG_ID);
    const userEvent = receiver.received.find((w) => w.event === 'user.updated');
    expect(userEvent?.data.id).toBe(PINNED_USER_ID);
  });

  describe('seed config validation', () => {
    const findError = (config: Parameters<typeof validateSeedConfig>[0], pathFragment: string) => {
      const { valid, errors } = validateSeedConfig(config);
      expect(valid).toBe(false);
      const error = errors.find((e) => e.path.includes(pathFragment));
      expect(error, `expected an error at ${pathFragment}, got: ${JSON.stringify(errors)}`).toBeDefined();
      return error!;
    };

    it('rejects two organizations sharing a pinned id', () => {
      const error = findError(
        {
          organizations: [
            { id: PINNED_ORG_ID, name: 'Org A' },
            { id: PINNED_ORG_ID, name: 'Org B' },
          ],
        },
        'organizations[1].id',
      );
      expect(error.message).toContain('unique');
    });

    it('rejects two users sharing a pinned id', () => {
      const error = findError(
        {
          users: [
            { id: PINNED_USER_ID, email: 'a@acme.com' },
            { id: PINNED_USER_ID, email: 'b@acme.com' },
          ],
        },
        'users[1].id',
      );
      expect(error.message).toContain('unique');
    });

    it('rejects an empty-string organization id', () => {
      const error = findError({ organizations: [{ id: '', name: 'Org A' }] }, 'organizations[0].id');
      expect(error.message).toContain('URL-safe');
    });

    it('rejects a non-string user id', () => {
      const error = findError({ users: [{ id: 123 as never, email: 'a@acme.com' }] }, 'users[0].id');
      expect(error.message).toContain('URL-safe');
    });

    it('rejects a pinned id with a path delimiter (unreachable via the :id route)', () => {
      const orgErr = findError({ organizations: [{ id: 'org/custom', name: 'Org A' }] }, 'organizations[0].id');
      expect(orgErr.message).toContain('URL-safe');
      const userErr = findError({ users: [{ id: 'user/custom', email: 'a@acme.com' }] }, 'users[0].id');
      expect(userErr.message).toContain('URL-safe');
    });

    it('rejects two memberships sharing a pinned id, even across organizations', () => {
      const error = findError(
        {
          users: [{ email: 'a@acme.com' }],
          organizations: [
            { name: 'Org A', memberships: [{ id: PINNED_MEMBERSHIP_ID, email: 'a@acme.com' }] },
            { name: 'Org B', memberships: [{ id: PINNED_MEMBERSHIP_ID, email: 'a@acme.com' }] },
          ],
        },
        'organizations[1].memberships[0].id',
      );
      expect(error.message).toContain('unique');
    });

    it('rejects a membership id with a path delimiter', () => {
      const error = findError(
        {
          users: [{ email: 'a@acme.com' }],
          organizations: [{ name: 'Org A', memberships: [{ id: 'om/custom', email: 'a@acme.com' }] }],
        },
        'organizations[0].memberships[0].id',
      );
      expect(error.message).toContain('URL-safe');
    });

    it('accepts distinct pinned ids on organizations, users and memberships', () => {
      const result = validateSeedConfig({
        users: [{ id: PINNED_USER_ID, email: 'operator@acme.com' }],
        organizations: [
          {
            id: PINNED_ORG_ID,
            name: 'Preview Org',
            memberships: [{ id: PINNED_MEMBERSHIP_ID, email: 'operator@acme.com' }],
          },
        ],
      });
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    });
  });
});

describe('Seeding pinned directory, directory group and directory user ids', () => {
  const PINNED_DIRECTORY_ID = 'directory_01ABCDEFGHIJKLMNOPQRSTUVWX';
  const PINNED_GROUP_ID = 'directory_group_01ABCDEFGHIJKLMNOPQRSTUVWX';
  const PINNED_DIRECTORY_USER_ID = 'directory_user_01ABCDEFGHIJKLMNOPQRSTUVWX';

  let emulator: Emulator | undefined;
  let receiver: WebhookReceiver | undefined;

  afterEach(async () => {
    await emulator?.close();
    await receiver?.close();
    emulator = undefined;
    receiver = undefined;
  });

  const auth = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });

  const get = async (path: string) => {
    const res = await fetch(`${emulator!.url}${path}`, { headers: auth(emulator!.apiKey) });
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };

  /**
   * One directory with a pinned id, a pinned group mapped to a role, a bare-string group, a
   * pinned user in the pinned group, and an unpinned user — so each test can check both that
   * the pinned ids are served and that the omitted ones are still generated.
   */
  const seedDirectory = (webhookEndpoints?: Array<{ endpoint_url: string; events: string[] }>) =>
    createEmulator({
      port: 0,
      seed: {
        users: [{ email: 'dev@acme.com' }],
        roles: [{ slug: 'admin', name: 'Admin' }],
        organizations: [{ id: PINNED_ORG_ID, name: 'Acme Corp', memberships: [{ email: 'dev@acme.com' }] }],
        directories: [
          {
            id: PINNED_DIRECTORY_ID,
            name: 'Acme Okta',
            organization: 'Acme Corp',
            groups: [{ id: PINNED_GROUP_ID, name: 'Engineering', role: 'admin' }, 'Contractors'],
            users: [
              { id: PINNED_DIRECTORY_USER_ID, email: 'dev@acme.com', groups: ['Engineering'] },
              { email: 'temp@acme.com', groups: ['Contractors'] },
            ],
          },
        ],
        ...(webhookEndpoints ? { webhookEndpoints } : {}),
      },
    });

  it('serves the pinned directory id', async () => {
    emulator = await seedDirectory();

    const directory = await get(`/directories/${PINNED_DIRECTORY_ID}`);
    expect(directory.id).toBe(PINNED_DIRECTORY_ID);
    expect(directory.organization_id).toBe(PINNED_ORG_ID);

    const list = await get(`/directories?organization_id=${PINNED_ORG_ID}`);
    expect(list.data.map((d: any) => d.id)).toEqual([PINNED_DIRECTORY_ID]);
  });

  it('serves the pinned group id, and generates the id of a bare-string group', async () => {
    emulator = await seedDirectory();

    const group = await get(`/directory_groups/${PINNED_GROUP_ID}`);
    expect(group.id).toBe(PINNED_GROUP_ID);
    expect(group.name).toBe('Engineering');
    expect(group.directory_id).toBe(PINNED_DIRECTORY_ID);

    const groups = await get(`/directory_groups?directory=${PINNED_DIRECTORY_ID}`);
    const byName = Object.fromEntries(groups.data.map((g: any) => [g.name, g.id]));
    expect(byName.Engineering).toBe(PINNED_GROUP_ID);
    expect(byName.Contractors).toMatch(/^directory_group_/);
    expect(byName.Contractors).not.toBe(PINNED_GROUP_ID);

    const ofUser = await get(`/directory_groups?user=${PINNED_DIRECTORY_USER_ID}`);
    expect(ofUser.data.map((g: any) => g.id)).toEqual([PINNED_GROUP_ID]);
  });

  it('serves the pinned directory user id, joined to the pinned group', async () => {
    emulator = await seedDirectory();

    const user = await get(`/directory_users/${PINNED_DIRECTORY_USER_ID}`);
    expect(user.id).toBe(PINNED_DIRECTORY_USER_ID);
    expect(user.directory_id).toBe(PINNED_DIRECTORY_ID);
    expect(user.groups.map((g: any) => g.id)).toEqual([PINNED_GROUP_ID]);
    // The role mapped from the pinned group still resolves.
    expect(user.role).toEqual({ slug: 'admin' });

    const users = await get(`/directory_users?directory=${PINNED_DIRECTORY_ID}`);
    const byEmail = Object.fromEntries(users.data.map((u: any) => [u.email, u.id]));
    expect(byEmail['dev@acme.com']).toBe(PINNED_DIRECTORY_USER_ID);
    expect(byEmail['temp@acme.com']).toMatch(/^directory_user_/);

    const inGroup = await get(`/directory_users?group=${PINNED_GROUP_ID}`);
    expect(inGroup.data.map((u: any) => u.id)).toEqual([PINNED_DIRECTORY_USER_ID]);

    // The claim on the matching membership is made through the pinned records too.
    const memberships = await get(`/user_management/organization_memberships?organization_id=${PINNED_ORG_ID}`);
    expect(memberships.data[0].directory_managed).toBe(true);
    expect(memberships.data[0].role.slug).toBe('admin');
  });

  it('generates the directory id when it is omitted', async () => {
    emulator = await createEmulator({
      port: 0,
      seed: {
        organizations: [{ name: 'Acme Corp' }],
        directories: [{ name: 'Acme Okta', organization: 'Acme Corp' }],
      },
    });

    const list = await get('/directories');
    expect(list.data).toHaveLength(1);
    expect(list.data[0].id).toMatch(/^directory_/);
    expect(list.data[0].id).not.toBe(PINNED_DIRECTORY_ID);
  });

  it('reports the pinned ids in the dsync events emitted at seed time', async () => {
    emulator = await seedDirectory();

    const events = await get(
      '/events?events[]=dsync.activated&events[]=dsync.group.created&events[]=dsync.user.created&events[]=dsync.group.user_added',
    );
    const of = (name: string) => events.data.filter((e: any) => e.event === name).map((e: any) => e.data);

    expect(of('dsync.activated').map((d: any) => d.id)).toEqual([PINNED_DIRECTORY_ID]);

    const groupCreated = of('dsync.group.created').find((d: any) => d.name === 'Engineering');
    expect(groupCreated.id).toBe(PINNED_GROUP_ID);
    expect(groupCreated.directory_id).toBe(PINNED_DIRECTORY_ID);

    const userCreated = of('dsync.user.created').find((d: any) => d.email === 'dev@acme.com');
    expect(userCreated.id).toBe(PINNED_DIRECTORY_USER_ID);
    expect(userCreated.directory_id).toBe(PINNED_DIRECTORY_ID);
    expect(userCreated.groups.map((g: any) => g.id)).toEqual([PINNED_GROUP_ID]);

    const added = of('dsync.group.user_added').find((d: any) => d.user.id === PINNED_DIRECTORY_USER_ID);
    expect(added.directory_id).toBe(PINNED_DIRECTORY_ID);
    expect(added.group.id).toBe(PINNED_GROUP_ID);
  });

  it('delivers the pinned ids in webhooks', async () => {
    receiver = await startWebhookReceiver();
    // Seed-time events are not delivered to a seeded endpoint, so deleting the directory
    // produces the deliveries: the directory, its groups and its users are all deleted.
    emulator = await seedDirectory([
      {
        endpoint_url: receiver.url,
        events: ['dsync.deleted', 'dsync.group.deleted', 'dsync.user.deleted', 'dsync.group.user_removed'],
      },
    ]);

    const res = await fetch(`${emulator.url}/directories/${PINNED_DIRECTORY_ID}`, {
      method: 'DELETE',
      headers: auth(emulator.apiKey),
    });
    expect(res.status).toBe(202);

    // Every group and user of the directory is deleted and each delivery is sent on its own, so wait for the
    // pinned records themselves rather than the first event of each name.
    const arrived =
      (event: string, match: (d: any) => boolean) => (received: NonNullable<typeof receiver>['received']) =>
        received.some((w) => w.event === event && match(w.data));
    const expected = [
      arrived('dsync.deleted', (d) => d.id === PINNED_DIRECTORY_ID),
      arrived('dsync.group.deleted', (d) => d.id === PINNED_GROUP_ID),
      arrived('dsync.user.deleted', (d) => d.id === PINNED_DIRECTORY_USER_ID),
      arrived(
        'dsync.group.user_removed',
        (d) => d.user?.id === PINNED_DIRECTORY_USER_ID && d.group?.id === PINNED_GROUP_ID,
      ),
    ];
    await waitForWebhooks(receiver, (received) => expected.every((ok) => ok(received)));
    const of = (name: string) => receiver!.received.filter((w) => w.event === name).map((w) => w.data);

    expect(of('dsync.deleted').map((d) => d.id)).toEqual([PINNED_DIRECTORY_ID]);
    expect(of('dsync.group.deleted').map((d) => d.id)).toContain(PINNED_GROUP_ID);
    expect(of('dsync.user.deleted').map((d) => d.id)).toContain(PINNED_DIRECTORY_USER_ID);
    const removed = of('dsync.group.user_removed').find((d) => d.user.id === PINNED_DIRECTORY_USER_ID);
    expect(removed?.group.id).toBe(PINNED_GROUP_ID);
    expect(removed?.directory_id).toBe(PINNED_DIRECTORY_ID);
  });

  describe('seed config validation', () => {
    const findError = (config: Parameters<typeof validateSeedConfig>[0], path: string) => {
      const { valid, errors } = validateSeedConfig(config);
      expect(valid).toBe(false);
      const error = errors.find((e) => e.path === path);
      expect(error, `expected an error at ${path}, got: ${JSON.stringify(errors)}`).toBeDefined();
      return error!;
    };

    const organizations = [{ name: 'Org A' }, { name: 'Org B' }];

    it('rejects two directories sharing a pinned id', () => {
      const error = findError(
        {
          organizations,
          directories: [
            { id: PINNED_DIRECTORY_ID, name: 'Dir A', organization: 'Org A' },
            { id: PINNED_DIRECTORY_ID, name: 'Dir B', organization: 'Org B' },
          ],
        },
        'directories[1].id',
      );
      expect(error.message).toContain('unique');
    });

    it('rejects two groups sharing a pinned id, even across directories', () => {
      const error = findError(
        {
          organizations,
          directories: [
            { name: 'Dir A', organization: 'Org A', groups: [{ id: PINNED_GROUP_ID, name: 'Engineering' }] },
            { name: 'Dir B', organization: 'Org B', groups: [{ id: PINNED_GROUP_ID, name: 'Sales' }] },
          ],
        },
        'directories[1].groups[0].id',
      );
      expect(error.message).toContain('unique');
    });

    it('rejects two directory users sharing a pinned id, even across directories', () => {
      const error = findError(
        {
          organizations,
          directories: [
            { name: 'Dir A', organization: 'Org A', users: [{ id: PINNED_DIRECTORY_USER_ID, email: 'a@acme.com' }] },
            { name: 'Dir B', organization: 'Org B', users: [{ id: PINNED_DIRECTORY_USER_ID, email: 'b@acme.com' }] },
          ],
        },
        'directories[1].users[0].id',
      );
      expect(error.message).toContain('unique');
    });

    it('rejects a group or directory user id repeated within one directory', () => {
      const config = {
        organizations,
        directories: [
          {
            name: 'Dir A',
            organization: 'Org A',
            groups: [
              { id: PINNED_GROUP_ID, name: 'Engineering' },
              { id: PINNED_GROUP_ID, name: 'Sales' },
            ],
            users: [
              { id: PINNED_DIRECTORY_USER_ID, email: 'a@acme.com' },
              { id: PINNED_DIRECTORY_USER_ID, email: 'b@acme.com' },
            ],
          },
        ],
      };
      for (const path of ['directories[0].groups[1].id', 'directories[0].users[1].id']) {
        expect(findError(config, path).message).toContain('unique');
      }
    });

    it('rejects a pinned id with a path delimiter on a directory, a group and a directory user', () => {
      const config = {
        organizations,
        directories: [
          {
            id: 'directory/custom',
            name: 'Dir A',
            organization: 'Org A',
            groups: [{ id: 'directory_group/custom', name: 'Engineering' }],
            users: [{ id: 'directory_user/custom', email: 'a@acme.com' }],
          },
        ],
      };
      for (const path of ['directories[0].id', 'directories[0].groups[0].id', 'directories[0].users[0].id']) {
        expect(findError(config, path).message).toContain('URL-safe');
      }
    });

    it('rejects an empty or non-string pinned id', () => {
      const config = {
        organizations,
        directories: [
          {
            id: '',
            name: 'Dir A',
            organization: 'Org A',
            groups: [{ id: 123 as never, name: 'Engineering' }],
            users: [{ id: '', email: 'a@acme.com' }],
          },
        ],
      };
      for (const path of ['directories[0].id', 'directories[0].groups[0].id', 'directories[0].users[0].id']) {
        expect(findError(config, path).message).toContain('URL-safe');
      }
    });

    it('checks pinned ids alongside malformed entries without throwing', () => {
      const result = validateSeedConfig({
        organizations,
        directories: [
          null,
          {
            id: PINNED_DIRECTORY_ID,
            name: 'Dir A',
            organization: 'Org A',
            groups: [null, 'Engineering', { id: PINNED_GROUP_ID, name: 'Sales' }],
            users: 'not-an-array',
          },
          {
            id: PINNED_DIRECTORY_ID,
            name: 'Dir B',
            organization: 'Org B',
            groups: 'not-an-array',
            users: [null, { id: PINNED_DIRECTORY_USER_ID, email: 'a@acme.com' }],
          },
        ] as never,
      });
      expect(result.valid).toBe(false);
      expect(result.errors.map((e) => e.path)).toContain('directories[2].id');
    });

    it('accepts distinct pinned ids alongside omitted ones', () => {
      const result = validateSeedConfig({
        organizations,
        directories: [
          {
            id: PINNED_DIRECTORY_ID,
            name: 'Dir A',
            organization: 'Org A',
            groups: [{ id: PINNED_GROUP_ID, name: 'Engineering' }, 'Contractors', { name: 'Sales' }],
            users: [{ id: PINNED_DIRECTORY_USER_ID, email: 'a@acme.com' }, { email: 'b@acme.com' }],
          },
          { name: 'Dir B', organization: 'Org B', groups: ['Engineering'], users: [{ email: 'a@acme.com' }] },
        ],
      });
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    });
  });
});
