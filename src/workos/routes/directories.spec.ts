import { describe, it, expect, beforeEach } from 'bun:test';
import { createServer, type ApiKeyMap, type Store } from '../../core/index.js';
import { workosPlugin } from '../index.js';
import { getWorkOSStore } from '../store.js';

const apiKeys: ApiKeyMap = { sk_test_org: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_org', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

describe('Directory Sync routes', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  function seedDirectory() {
    const ws = getWorkOSStore(store);
    const dir = ws.directories.insert({
      object: 'directory',
      name: 'Okta Directory',
      organization_id: 'org_123',
      domain: 'acme.com',
      type: 'okta scim v2.0',
      state: 'linked',
      external_key: 'ext_1',
    });

    const group = ws.directoryGroups.insert({
      object: 'directory_group',
      directory_id: dir.id,
      organization_id: 'org_123',
      idp_id: 'idp_grp_1',
      name: 'Engineering',
      raw_attributes: {},
    });

    const user = ws.directoryUsers.insert({
      object: 'directory_user',
      directory_id: dir.id,
      organization_id: 'org_123',
      idp_id: 'idp_usr_1',
      first_name: 'Jane',
      last_name: 'Doe',
      email: 'jane@acme.com',
      username: 'jdoe',
      state: 'active',
      role: null,
      custom_attributes: {},
      raw_attributes: {},
      groups: [{ object: 'directory_group', id: group.id, name: 'Engineering' }],
    });

    return { dir, group, user };
  }

  it('lists directories', async () => {
    seedDirectory();
    const res = await req('/directories');
    expect(res.status).toBe(200);
    const list = await json(res);
    expect(list.data).toHaveLength(1);
    expect(list.data[0].object).toBe('directory');
  });

  it('filters directories by organization_id', async () => {
    seedDirectory();
    const res = await req('/directories?organization_id=org_other');
    const list = await json(res);
    expect(list.data).toHaveLength(0);
  });

  it('filters directories by search', async () => {
    seedDirectory();
    const res = await req('/directories?search=okta');
    const list = await json(res);
    expect(list.data).toHaveLength(1);
  });

  it('filters directories by the organization that holds the domain', async () => {
    const createOrg = async (name: string, domain: string, state: 'verified' | 'pending') =>
      json(
        await req('/organizations', {
          method: 'POST',
          body: JSON.stringify({ name, domain_data: [{ domain, state }] }),
        }),
      );
    const directory = (organizationId: string, name: string, domain: string) =>
      getWorkOSStore(store).directories.insert({
        object: 'directory',
        name,
        organization_id: organizationId,
        domain,
        type: 'okta scim v2.0',
        state: 'linked',
        external_key: name,
      });
    const acme = await createOrg('Acme', 'acme.com', 'verified');
    const globex = await createOrg('Globex', 'globex.com', 'pending');
    directory(acme.id, 'Acme Directory', 'acme.com');
    directory(globex.id, 'Globex Directory', 'directory-only.example');
    const names = async (query: string) =>
      (await json(await req(`/directories?${query}`))).data.map((d: { name: string }) => d.name).sort();

    // Production's directories.controller.ts uses the domain only to find an organization ID.
    expect(await names('domain=acme.com')).toEqual(['Acme Directory']);
    expect(await names('domain=%20GLOBEX.COM%20')).toEqual(['Globex Directory']);
    expect(await names(`domain=acme.com&organization_id=${globex.id}`)).toEqual(['Globex Directory']);
    expect(await names('domain=unknown.example')).toEqual(['Acme Directory', 'Globex Directory']);
    expect(await names('domain=directory-only.example')).toEqual(['Acme Directory', 'Globex Directory']);
  });

  it('gets a directory by id', async () => {
    const { dir } = seedDirectory();
    const res = await req(`/directories/${dir.id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).name).toBe('Okta Directory');
  });

  it('returns 404 for nonexistent directory', async () => {
    const res = await req('/directories/directory_nonexistent');
    expect(res.status).toBe(404);
  });

  it('deletes a directory and cascades', async () => {
    const { dir, user, group } = seedDirectory();
    const delRes = await req(`/directories/${dir.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(202);
    expect(await delRes.text()).toBe('Accepted');

    expect(await (await req(`/directories/${dir.id}`)).status).toBe(404);
    expect(await (await req(`/directory_users/${user.id}`)).status).toBe(404);
    expect(await (await req(`/directory_groups/${group.id}`)).status).toBe(404);
  });

  it('hands a managed membership to the surviving directory with its whole role set', async () => {
    const ws = getWorkOSStore(store);
    const org = await json(await req('/organizations', { method: 'POST', body: JSON.stringify({ name: 'Acme' }) }));
    const user = await json(
      await req('/user_management/users', { method: 'POST', body: JSON.stringify({ email: 'jane@acme.com' }) }),
    );
    const membership = await json(
      await req('/user_management/organization_memberships', {
        method: 'POST',
        body: JSON.stringify({ organization_id: org.id, user_id: user.id, role_slug: 'admin' }),
      }),
    );
    ws.organizationMemberships.update(membership.id, { directory_managed: true });

    const directoryUser = (directoryId: string, role: string) =>
      ws.directoryUsers.insert({
        object: 'directory_user',
        directory_id: directoryId,
        organization_id: org.id,
        idp_id: `idp_${directoryId}`,
        first_name: 'Jane',
        last_name: 'Doe',
        email: 'jane@acme.com',
        username: 'jdoe',
        state: 'active',
        role: { slug: role },
        custom_attributes: {},
        raw_attributes: {},
        groups: [],
      });
    const directory = (name: string) =>
      ws.directories.insert({
        object: 'directory',
        name,
        organization_id: org.id,
        domain: 'acme.com',
        type: 'okta scim v2.0',
        state: 'linked',
        external_key: name,
      });
    const first = directory('First');
    directoryUser(first.id, 'admin');
    directoryUser(directory('Second').id, 'member');

    expect((await req(`/directories/${first.id}`, { method: 'DELETE' })).status).toBe(202);

    const after = await json(await req(`/user_management/organization_memberships/${membership.id}`));
    expect(after.role).toEqual({ slug: 'member' });
    expect(after.roles).toEqual([{ slug: 'member' }]);
  });

  it('lists directory users with directory filter', async () => {
    const { dir } = seedDirectory();
    const res = await req(`/directory_users?directory=${dir.id}`);
    expect(res.status).toBe(200);
    const list = await json(res);
    expect(list.data).toHaveLength(1);
    expect(list.data[0].email).toBe('jane@acme.com');
  });

  it('lists directory users with group filter', async () => {
    const { group } = seedDirectory();
    const res = await req(`/directory_users?group=${group.id}`);
    const list = await json(res);
    expect(list.data).toHaveLength(1);
  });

  it('lists directory users with idp_id filter', async () => {
    const { dir } = seedDirectory();
    const res = await req(`/directory_users?directory=${dir.id}&idp_id=idp_usr_1`);
    expect(res.status).toBe(200);
    expect((await json(res)).data).toHaveLength(1);

    const miss = await req(`/directory_users?directory=${dir.id}&idp_id=idp_usr_absent`);
    expect((await json(miss)).data).toHaveLength(0);
  });

  it('lists directory users with email filter', async () => {
    const { dir } = seedDirectory();
    // Email addresses identify the same person whatever their casing.
    const res = await req(`/directory_users?directory=${dir.id}&email=JANE@ACME.COM`);
    expect(res.status).toBe(200);
    expect((await json(res)).data).toHaveLength(1);

    const miss = await req(`/directory_users?directory=${dir.id}&email=nobody@acme.com`);
    expect((await json(miss)).data).toHaveLength(0);
  });

  it('gets a directory user by id', async () => {
    const { user } = seedDirectory();
    const res = await req(`/directory_users/${user.id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).first_name).toBe('Jane');
  });

  it('lists directory groups', async () => {
    const { dir } = seedDirectory();
    const res = await req(`/directory_groups?directory=${dir.id}`);
    expect(res.status).toBe(200);
    const list = await json(res);
    expect(list.data).toHaveLength(1);
    expect(list.data[0].name).toBe('Engineering');
  });

  it('lists directory groups with user filter', async () => {
    const { dir, group, user } = seedDirectory();
    const ws = getWorkOSStore(store);
    // A second group in the same directory that the user does not belong to — without it,
    // an ignored `user` param would return the same single group as a working one.
    const unrelated = ws.directoryGroups.insert({
      object: 'directory_group',
      directory_id: dir.id,
      organization_id: 'org_123',
      idp_id: 'idp_grp_2',
      name: 'Sales',
      raw_attributes: {},
    });

    const res = await req(`/directory_groups?user=${user.id}`);
    expect(res.status).toBe(200);
    const list = await json(res);
    expect(list.data).toHaveLength(1);
    expect(list.data[0].id).toBe(group.id);
    expect(list.data.map((g: { id: string }) => g.id)).not.toContain(unrelated.id);

    const miss = await req('/directory_groups?user=directory_user_absent');
    expect((await json(miss)).data).toHaveLength(0);
  });

  it('gets a directory group by id', async () => {
    const { group } = seedDirectory();
    const res = await req(`/directory_groups/${group.id}`);
    expect(res.status).toBe(200);
    expect((await json(res)).name).toBe('Engineering');
  });

  it('emits group membership events when a directory user joins and leaves a group', async () => {
    const { user } = seedDirectory();
    const added = await json(await req('/events?events=dsync.group.user_added'));
    expect(added.data).toHaveLength(1);
    expect(added.data[0].data.user.email).toBe('jane@acme.com');
    expect(added.data[0].data.group.name).toBe('Engineering');
    expect(added.data[0].data.directory_id).toBe(user.directory_id);

    getWorkOSStore(store).directoryUsers.update(user.id, { groups: [] });
    const removed = await json(await req('/events?events=dsync.group.user_removed'));
    expect(removed.data).toHaveLength(1);
    expect(removed.data[0].data.group.name).toBe('Engineering');
  });
});
