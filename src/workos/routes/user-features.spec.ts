import { describe, it, expect, beforeEach } from 'bun:test';
import { createServer, type ApiKeyMap } from '../../core/index.js';
import { workosPlugin } from '../index.js';
import { getWorkOSStore } from '../store.js';

const apiKeys: ApiKeyMap = { sk_test_uf: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_uf', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

describe('User feature routes', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: ReturnType<typeof createTestApp>['store'];

  beforeEach(() => {
    const result = createTestApp();
    app = result.app;
    store = result.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  async function createUser(email: string) {
    return json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),
    );
  }

  describe('Authorized Applications', () => {
    it('lists authorized applications for user', async () => {
      const user = await createUser('apps@test.com');
      const ws = getWorkOSStore(store);
      ws.authorizedApplications.insert({
        object: 'authorized_application',
        user_id: user.id,
        name: 'Test App',
        redirect_uri: 'http://localhost:3000/callback',
      });

      const res = await req(`/user_management/users/${user.id}/authorized_applications`);
      expect(res.status).toBe(200);
      const list = await json(res);
      expect(list.data).toHaveLength(1);
      expect(list.data[0].name).toBe('Test App');
      expect(list.data[0].organization_id).toBeNull();
    });

    it('filters authorized applications by both user and organization', async () => {
      const user = await createUser('scoped@test.com');
      const other = await createUser('other@test.com');
      const org = await json(await req('/organizations', { method: 'POST', body: JSON.stringify({ name: 'Acme' }) }));
      const ws = getWorkOSStore(store);
      const grant = {
        object: 'authorized_application' as const,
        user_id: user.id,
        name: 'Test App',
        redirect_uri: 'http://localhost:3000/callback',
      };
      const scoped = ws.authorizedApplications.insert({ ...grant, organization_id: org.id });
      ws.authorizedApplications.insert({ ...grant, organization_id: null });
      ws.authorizedApplications.insert({ ...grant, user_id: other.id, organization_id: org.id });

      const path = `/user_management/users/${user.id}/authorized_applications`;
      expect((await json(await req(path))).data).toHaveLength(2);
      const res = await req(`${path}?organization_id=${org.id}`);
      expect(res.status).toBe(200);
      expect((await json(res)).data).toEqual([expect.objectContaining({ id: scoped.id, organization_id: org.id })]);
      expect((await req(`${path}?organization_id=org_missing`)).status).toBe(404);
    });

    it('deletes an authorized application', async () => {
      const user = await createUser('revoke-app@test.com');
      const ws = getWorkOSStore(store);
      const appItem = ws.authorizedApplications.insert({
        object: 'authorized_application',
        user_id: user.id,
        name: 'Revoke App',
        redirect_uri: 'http://localhost:3000/callback',
      });

      const delRes = await req(`/user_management/users/${user.id}/authorized_applications/${appItem.id}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(204);

      const listRes = await json(await req(`/user_management/users/${user.id}/authorized_applications`));
      expect(listRes.data).toHaveLength(0);
    });

    it('returns 404 for non-existent user', async () => {
      const res = await req('/user_management/users/user_nonexistent/authorized_applications');
      expect(res.status).toBe(404);
    });
  });

  describe('Data Providers', () => {
    it('lists data providers from pipe connections', async () => {
      const user = await createUser('pipes@test.com');
      const ws = getWorkOSStore(store);
      ws.pipeConnections.insert({
        object: 'pipe_connection',
        user_id: user.id,
        provider: 'github',
        scopes: ['read'],
        status: 'connected',
        external_account_id: null,
      });

      const res = await req(`/user_management/users/${user.id}/data_providers`);
      expect(res.status).toBe(200);
      const list = await json(res);
      expect(list.data).toHaveLength(1);
      expect(list.data[0].provider).toBe('github');
    });
  });

  describe('Feature Flags', () => {
    it('returns empty list when no flags exist', async () => {
      const user = await createUser('flags@test.com');
      const res = await req(`/user_management/users/${user.id}/feature-flags`);
      expect(res.status).toBe(200);
      const list = await json(res);
      expect(list.data).toEqual([]);
    });
  });
});
