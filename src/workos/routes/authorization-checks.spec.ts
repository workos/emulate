import { describe, it, expect, beforeEach } from 'bun:test';
import { createServer, type ApiKeyMap, type Store } from '../../core/index.js';
import { workosPlugin } from '../index.js';
import { getWorkOSStore } from '../store.js';

const apiKeys: ApiKeyMap = { sk_test_check: { environment: 'test' } };
const headers = { Authorization: 'Bearer sk_test_check', 'Content-Type': 'application/json' };

function createTestApp() {
  return createServer(workosPlugin, { port: 0, baseUrl: 'http://localhost:0', apiKeys });
}

describe('Authorization check + role assignment routes', () => {
  let app: ReturnType<typeof createTestApp>['app'];
  let store: Store;

  beforeEach(() => {
    const server = createTestApp();
    app = server.app;
    store = server.store;
  });

  const req = (path: string, init?: RequestInit) => app.request(path, { headers, ...init });
  const json = (res: Response) => res.json() as Promise<any>;

  async function setup() {
    // Create user
    const userRes = await req('/user_management/users', {
      method: 'POST',
      body: JSON.stringify({ email: 'check@test.com' }),
    });
    const user = await json(userRes);

    // Create org
    const orgRes = await req('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name: 'Check Org' }),
    });
    const org = await json(orgRes);

    // Create permissions
    await req('/authorization/permissions', {
      method: 'POST',
      body: JSON.stringify({ slug: 'posts:read', name: 'Read Posts' }),
    });
    await req('/authorization/permissions', {
      method: 'POST',
      body: JSON.stringify({ slug: 'posts:write', name: 'Write Posts' }),
    });
    await req('/authorization/permissions', {
      method: 'POST',
      body: JSON.stringify({ slug: 'admin:manage', name: 'Admin Manage' }),
    });

    // Create environment role 'editor' with read+write permissions
    await req('/authorization/roles', {
      method: 'POST',
      body: JSON.stringify({ slug: 'editor', name: 'Editor' }),
    });
    await req('/authorization/roles/editor/permissions', {
      method: 'PUT',
      body: JSON.stringify({ permissions: ['posts:read', 'posts:write'] }),
    });

    // Create environment role 'admin' with admin:manage
    const adminRes = await req('/authorization/roles', {
      method: 'POST',
      body: JSON.stringify({ slug: 'admin-role', name: 'Admin' }),
    });
    const adminRole = await json(adminRes);
    await req('/authorization/roles/admin-role/permissions', {
      method: 'PUT',
      body: JSON.stringify({ permissions: ['admin:manage'] }),
    });

    // Create membership with role_slug 'editor' — after the role, since a slug naming no role is
    // refused.
    const memRes = await req('/user_management/organization_memberships', {
      method: 'POST',
      body: JSON.stringify({ organization_id: org.id, user_id: user.id, role_slug: 'editor' }),
    });
    const membership = await json(memRes);

    return { user, org, membership, adminRole };
  }

  it('returns authorized true when membership has permission via primary role', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'posts:read' }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.authorized).toBe(true);
  });

  it('authorizes through a permission that only a second role grants', async () => {
    const { membership } = await setup();
    await req(`/user_management/organization_memberships/${membership.id}`, {
      method: 'PUT',
      body: JSON.stringify({ role_slugs: ['editor', 'admin-role'] }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'admin:manage' }),
    });
    expect((await json(res)).authorized).toBe(true);
  });

  it('returns authorized false when permission not assigned', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'admin:manage' }),
    });
    const body = await json(res);
    expect(body.authorized).toBe(false);
  });

  it('returns authorized true via additional role assignment', async () => {
    const { membership, adminRole } = await setup();

    // Assign the admin role to the membership
    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id }),
    });

    // Now should have admin:manage
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'admin:manage' }),
    });
    const body = await json(res);
    expect(body.authorized).toBe(true);
  });

  it('lists role assignments', async () => {
    const { membership, adminRole } = await setup();

    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`);
    expect(res.status).toBe(200);
    const body = await json(res);
    // The membership's own role is an assignment on the organization root, as production lists it.
    // The list is newest first, and the two writes can share a millisecond, so compare without order.
    expect(body.data.map((a: any) => [a.role.slug, a.resource.resource_type_slug]).sort()).toEqual(
      [
        ['editor', 'organization'],
        ['admin-role', null],
      ].sort(),
    );
    expect(body.data.find((a: any) => a.role.slug === 'admin-role').role_id).toBe(adminRole.id);
    expect(body.data.every((a: any) => a.organization_membership_id === membership.id)).toBe(true);
  });

  it('lists each organization-level role of a membership on the organization root', async () => {
    const { membership, org } = await setup();
    await req(`/user_management/organization_memberships/${membership.id}`, {
      method: 'PUT',
      body: JSON.stringify({ role_slugs: ['editor', 'admin-role'] }),
    });
    const root = (await json(await req(`/authorization/resources?organization_id=${org.id}`))).data.find(
      (resource: any) => resource.resource_type_slug === 'organization',
    );

    const first = await json(await req(`/authorization/organization_memberships/${membership.id}/role_assignments`));
    const again = await json(await req(`/authorization/organization_memberships/${membership.id}/role_assignments`));

    expect(first.data.map((a: any) => [a.role.slug, a.resource.id, a.source.type]).sort()).toEqual([
      ['admin-role', root.id, 'direct'],
      ['editor', root.id, 'direct'],
    ]);
    expect(again.data.map((a: any) => a.id)).toEqual(first.data.map((a: any) => a.id));
  });

  it('refuses to delete an organization-level role by the id of its assignment', async () => {
    const { membership } = await setup();
    const path = `/authorization/organization_memberships/${membership.id}/role_assignments`;
    const editor = (await json(await req(path))).data.find((a: any) => a.role.slug === 'editor');

    const res = await req(`${path}/${editor.id}`, { method: 'DELETE' });

    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('organization_scoped_role_not_supported');
    const unchanged = await json(await req(`/user_management/organization_memberships/${membership.id}`));
    expect(unchanged.roles).toEqual([{ slug: 'editor' }]);
  });

  it('takes one organization-level role from the membership when it is removed by slug', async () => {
    const { membership, org } = await setup();
    const path = `/authorization/organization_memberships/${membership.id}/role_assignments`;
    await req(`/user_management/organization_memberships/${membership.id}`, {
      method: 'PUT',
      body: JSON.stringify({ role_slugs: ['editor', 'admin-role'] }),
    });

    const res = await req(path, {
      method: 'DELETE',
      body: JSON.stringify({ role_slug: 'editor', resource_external_id: org.id, resource_type_slug: 'organization' }),
    });

    expect(res.status).toBe(204);
    const updated = await json(await req(`/user_management/organization_memberships/${membership.id}`));
    expect(updated.roles).toEqual([{ slug: 'admin-role' }]);
    expect((await json(await req(path))).data.map((a: any) => a.role.slug)).toEqual(['admin-role']);
  });

  it('gives a membership the default role when its last organization-level role is removed by slug', async () => {
    const { membership, org } = await setup();

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'DELETE',
      body: JSON.stringify({ role_slug: 'editor', resource_external_id: org.id, resource_type_slug: 'organization' }),
    });

    expect(res.status).toBe(204);
    const updated = await json(await req(`/user_management/organization_memberships/${membership.id}`));
    expect([updated.role, updated.roles]).toEqual([{ slug: 'member' }, [{ slug: 'member' }]]);
  });

  it('keeps an organization-level role when a removal by slug names another resource', async () => {
    const { membership, org } = await setup();
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-1', organization_id: org.id, name: 'doc-1' }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'DELETE',
      body: JSON.stringify({ role_slug: 'editor', resource_external_id: 'doc-1', resource_type_slug: 'doc' }),
    });

    expect(res.status).toBe(204);
    const updated = await json(await req(`/user_management/organization_memberships/${membership.id}`));
    expect(updated.roles).toEqual([{ slug: 'editor' }]);
  });

  it('creates a role assignment via role_slug (production/SDK contract)', async () => {
    const { membership, adminRole } = await setup();

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role' }),
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.object).toBe('role_assignment');
    expect(body.organization_membership_id).toBe(membership.id);
    expect(body.role_id).toBe(adminRole.id);
    expect(body.role).toEqual({ slug: 'admin-role' });
    expect(body.resource).toEqual({ id: null, external_id: null, resource_type_slug: null });
    expect(body.source).toEqual({ type: 'direct', group_role_assignment_id: null, group: null });

    // The assignment grants its permissions
    const checkRes = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'admin:manage' }),
    });
    expect((await json(checkRes)).authorized).toBe(true);
  });

  it('creates a role assignment scoped to a resource by external id', async () => {
    const { membership, org } = await setup();

    const resourceRes = await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-1', organization_id: org.id, name: 'doc-1' }),
    });
    const resource = await json(resourceRes);

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_external_id: 'doc-1', resource_type_slug: 'doc' }),
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.resource).toEqual({ id: resource.id, external_id: 'doc-1', resource_type_slug: 'doc' });
  });

  it('answers a repeated role assignment with the one already held', async () => {
    const { membership, org } = await setup();
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-1', organization_id: org.id, name: 'doc-1' }),
    });
    const assign = (body: Record<string, unknown>) =>
      req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
        method: 'POST',
        body: JSON.stringify({ role_slug: 'admin-role', ...body }),
      });
    const onDoc = { resource_external_id: 'doc-1', resource_type_slug: 'doc' };

    const first = await assign(onDoc);
    const second = await assign(onDoc);
    expect(second.status).toBe(201);
    expect((await json(second)).id).toBe((await json(first)).id);

    const onOrg = await json(await assign({}));
    expect(onOrg.id).not.toBe((await json(await assign(onDoc))).id);

    const list = await json(await req(`/authorization/organization_memberships/${membership.id}/role_assignments`));
    // The two grants above, after the membership's own role on the organization root.
    expect(list.data.length).toBe(3);
  });

  it('creates a role assignment scoped to a resource by id', async () => {
    const { membership, org } = await setup();

    const resourceRes = await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-2', organization_id: org.id, name: 'doc-2' }),
    });
    const resource = await json(resourceRes);

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_id: resource.id }),
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.resource.id).toBe(resource.id);
  });

  it('prefers the organization role when its slug collides with an environment role', async () => {
    const { membership, org } = await setup();

    // 'admin-role' already exists as an environment role (created first in setup). The API
    // requires an org- prefix on a new organization role, so one that shadows an unprefixed
    // environment slug is seeded (or legacy) data: insert it directly.
    const orgRole = getWorkOSStore(store).roles.insert({
      object: 'role',
      slug: 'admin-role',
      name: 'Org Admin',
      description: null,
      type: 'OrganizationRole',
      organization_id: org.id,
      is_default_role: false,
      priority: 0,
      resource_type_slug: 'organization',
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role' }),
    });
    expect(res.status).toBe(201);
    expect((await json(res)).role_id).toBe(orgRole.id);
  });

  it('returns 404 when resource_id belongs to another organization', async () => {
    const { membership } = await setup();

    const otherOrgRes = await req('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name: 'Other Org' }),
    });
    const otherOrg = await json(otherOrgRes);
    const resourceRes = await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'doc',
        external_id: 'doc-other',
        organization_id: otherOrg.id,
        name: 'doc-other',
      }),
    });
    const resource = await json(resourceRes);

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_id: resource.id }),
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 for an unknown role_slug', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'no-such-role' }),
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 for an unknown resource target', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_id: 'resource_nonexistent' }),
    });
    expect(res.status).toBe(404);
  });

  it('returns 404 when resource_external_id matches but resource_type_slug does not', async () => {
    const { membership, org } = await setup();

    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-3', organization_id: org.id, name: 'doc-3' }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_external_id: 'doc-3', resource_type_slug: 'folder' }),
    });
    expect(res.status).toBe(404);
  });

  it('requires resource_type_slug when resource_external_id is provided', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_external_id: 'doc-1' }),
    });
    expect(res.status).toBe(422);
  });

  it('requires resource_external_id when resource_type_slug is provided', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'admin-role', resource_type_slug: 'doc' }),
    });
    expect(res.status).toBe(422);
  });

  it('requires role_slug or role_id when creating a role assignment', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(422);
  });

  it('deletes a role assignment', async () => {
    const { membership, adminRole } = await setup();

    const createRes = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id }),
    });
    const assignment = await json(createRes);

    const delRes = await req(
      `/authorization/organization_memberships/${membership.id}/role_assignments/${assignment.id}`,
      { method: 'DELETE' },
    );
    expect(delRes.status).toBe(204);

    // Verify it's gone: only the membership's own role is left.
    const listRes = await req(`/authorization/organization_memberships/${membership.id}/role_assignments`);
    const body = await json(listRes);
    expect(body.data.map((a: any) => a.role.slug)).toEqual(['editor']);
  });

  describe('PATCH membership role assignments', () => {
    const roleSlug = 'admin-role';
    const editor = { role_slug: 'editor', resource_type_slug: 'doc', resource_external_id: 'patch-doc' };
    let path: string;
    let membershipId: string;
    let orgId: string;
    let resourceId: string;
    let assignmentId: string;
    let adminRoleId: string;
    const admin = () => ({ role_slug: roleSlug, resource_id: resourceId });
    const patch = (body: unknown, target = path) => req(target, { method: 'PATCH', body: JSON.stringify(body) });

    // The grants these tests add and remove. The membership's own role is always listed on the
    // organization root, and no test here changes it.
    async function assignments() {
      const body: {
        data: Array<{
          id: string;
          role_id: string;
          role: { slug: string };
          resource: { id: string; resource_type_slug: string | null };
        }>;
      } = await json(await req(path));
      return body.data.filter(({ resource }) => resource.resource_type_slug !== 'organization');
    }

    async function assignmentIds() {
      return (await assignments()).map(({ id }) => id);
    }

    beforeEach(async () => {
      const { membership, org, adminRole } = await setup();
      membershipId = membership.id;
      path = `/authorization/organization_memberships/${membership.id}/role_assignments`;
      orgId = org.id;
      adminRoleId = adminRole.id;
      const resource = await json(
        await req('/authorization/resources', {
          method: 'POST',
          body: JSON.stringify({
            resource_type_slug: 'doc',
            external_id: 'patch-doc',
            organization_id: orgId,
            name: 'Doc',
          }),
        }),
      );
      resourceId = resource.id;
      const original = await json(await req(path, { method: 'POST', body: JSON.stringify(admin()) }));
      assignmentId = original.id;
    });

    it('adds and removes grants in one request and returns no body', async () => {
      const response = await patch({ add: [editor], remove: [admin()] });
      const grants = (await assignments()).map(({ role, resource }) => [role.slug, resource.id]);
      expect([response.status, await response.text(), grants]).toEqual([204, '', [['editor', resourceId]]]);
    });

    it('skips adding a grant that is already held', async () => {
      const response = await patch({ add: [admin()] });
      expect([response.status, await assignmentIds()]).toEqual([204, [assignmentId]]);
    });

    it('skips removing a grant that is not held', async () => {
      const response = await patch({ remove: [editor] });
      expect([response.status, await assignmentIds()]).toEqual([204, [assignmentId]]);
    });

    it('rejects zero entries', async () => {
      const response = await patch({});
      expect([response.status, await assignmentIds()]).toEqual([422, [assignmentId]]);
    });

    it('rejects 101 entries across both lists', async () => {
      const response = await patch({ add: Array.from({ length: 100 }, () => editor), remove: [admin()] });
      expect([response.status, await assignmentIds()]).toEqual([422, [assignmentId]]);
    });

    it.each(['resource id', 'external id'])(
      'rejects overlap addressed by %s without changing grants',
      async (selector) => {
        const overlap = selector === 'resource id' ? { role_slug: 'editor', resource_id: resourceId } : editor;
        const response = await patch({
          add: [{ role_slug: 'editor', resource_id: resourceId }],
          remove: [admin(), overlap],
        });
        expect([response.status, (await json(response)).code, await assignmentIds()]).toEqual([
          400,
          'role_assignment_update_overlap',
          [assignmentId],
        ]);
      },
    );

    it('rejects an unknown role without changing grants', async () => {
      const response = await patch({ add: [editor], remove: [admin(), { ...admin(), role_slug: 'unknown-role' }] });
      expect([response.status, await json(response), await assignmentIds()]).toEqual([
        404,
        { code: 'entity_not_found', message: "Role not found: 'unknown-role'.", entity_id: 'unknown-role' },
        [assignmentId],
      ]);
    });

    it('rejects an unknown membership without changing grants', async () => {
      const response = await patch(
        { add: [editor], remove: [admin()] },
        '/authorization/organization_memberships/om_missing/role_assignments',
      );
      expect([response.status, await json(response), await assignmentIds()]).toEqual([
        404,
        {
          code: 'entity_not_found',
          message: "UserOrganizationMembership not found: 'om_missing'.",
          entity_id: 'om_missing',
        },
        [assignmentId],
      ]);
    });

    it('rejects a resource from another organization without changing grants', async () => {
      const otherOrg = await json(
        await req('/organizations', { method: 'POST', body: JSON.stringify({ name: 'Other Org' }) }),
      );
      const resource = await json(
        await req('/authorization/resources', {
          method: 'POST',
          body: JSON.stringify({
            resource_type_slug: 'doc',
            external_id: 'other-patch-doc',
            organization_id: otherOrg.id,
            name: 'Other Doc',
          }),
        }),
      );
      const response = await patch({ add: [editor], remove: [admin(), { ...admin(), resource_id: resource.id }] });
      expect([response.status, await json(response), await assignmentIds()]).toEqual([
        404,
        {
          code: 'entity_not_found',
          message: `AuthorizationResource not found: '${resource.id}'.`,
          entity_id: resource.id,
        },
        [assignmentId],
      ]);
    });

    it('rejects an entry without a resource selector without changing grants', async () => {
      const response = await patch({ add: [editor], remove: [admin(), { role_slug: roleSlug }] });
      expect([response.status, (await json(response)).code, await assignmentIds()]).toEqual([
        422,
        'NoResourceIdentifierProvided',
        [assignmentId],
      ]);
    });

    // Production's assertNotOnlyGroupSourced: the grant belongs to the group, so the user has to
    // leave the group instead. A removal that matches nothing at all is still skipped.
    it('refuses to remove a role held only through a group', async () => {
      const group = await json(
        await req(`/organizations/${orgId}/groups`, { method: 'POST', body: JSON.stringify({ name: 'Editors' }) }),
      );
      await req(`/organizations/${orgId}/groups/${group.id}/organization-memberships`, {
        method: 'POST',
        body: JSON.stringify({ organization_membership_id: membershipId }),
      });
      await req(`/authorization/groups/${group.id}/role_assignments`, {
        method: 'POST',
        body: JSON.stringify({ role_slug: 'editor', resource_id: resourceId }),
      });

      const response = await patch({ remove: [{ role_slug: 'editor', resource_id: resourceId }] });
      // The group grant and the untouched direct one are both still listed.
      const ids = await assignmentIds();
      expect([response.status, (await json(response)).code, ids.includes(assignmentId), ids.length]).toEqual([
        409,
        'cannot_remove_group_sourced_role',
        true,
        2,
      ]);
    });

    it('removes the direct grant when a group grants the same role', async () => {
      const group = await json(
        await req(`/organizations/${orgId}/groups`, { method: 'POST', body: JSON.stringify({ name: 'Admins' }) }),
      );
      await req(`/organizations/${orgId}/groups/${group.id}/organization-memberships`, {
        method: 'POST',
        body: JSON.stringify({ organization_membership_id: membershipId }),
      });
      await req(`/authorization/groups/${group.id}/role_assignments`, {
        method: 'POST',
        body: JSON.stringify({ role_slug: roleSlug, resource_id: resourceId }),
      });

      const response = await patch({ remove: [admin()] });
      const left = await assignments();
      expect([response.status, left.length, left[0]?.id === assignmentId]).toEqual([204, 1, false]);
    });

    it('removes only the organization role when its slug shadows an environment role', async () => {
      const orgRole = getWorkOSStore(store).roles.insert({
        object: 'role',
        slug: roleSlug,
        name: 'Org Admin',
        description: null,
        type: 'OrganizationRole',
        organization_id: orgId,
        is_default_role: false,
        priority: 0,
        resource_type_slug: 'organization',
      });
      await req(path, { method: 'POST', body: JSON.stringify(admin()) });
      const roleIds = async () => (await assignments()).map(({ role_id }) => role_id).sort();
      const before = await roleIds();

      const response = await patch({ remove: [admin()] });
      expect([before, response.status, await roleIds()]).toEqual([
        [adminRoleId, orgRole.id].sort(),
        204,
        [adminRoleId],
      ]);
    });
  });

  it('lists resources accessible to membership', async () => {
    const { membership, org } = await setup();

    // Create a resource in the org
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'res1', organization_id: org.id, name: 'res1' }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/resources`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.map((r: any) => r.external_id).sort()).toEqual([org.id, 'res1'].sort());
  });

  it('checks the implicit organization root and discovers its default children', async () => {
    const { membership, org } = await setup();
    const check = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'organization',
        resource_external_id: org.id,
        permission_slug: 'posts:read',
      }),
    });
    expect(check.status).toBe(200);
    expect((await json(check)).authorized).toBe(true);
    const child = await json(
      await req('/authorization/resources', {
        method: 'POST',
        body: JSON.stringify({
          resource_type_slug: 'doc',
          external_id: 'default-child',
          organization_id: org.id,
          name: 'Child',
        }),
      }),
    );
    const list = await req(
      `/authorization/organization_memberships/${membership.id}/resources?permission_slug=posts:read&parent_resource_type_slug=organization&parent_resource_external_id=${org.id}`,
    );
    expect(list.status).toBe(200);
    expect((await json(list)).data.map((r: any) => r.id)).toEqual([child.id]);
  });

  async function setupWithResource() {
    const ctx = await setup();
    const resourceRes = await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'doc',
        external_id: 'doc-1',
        organization_id: ctx.org.id,
        name: 'doc-1',
      }),
    });
    const resource = await json(resourceRes);
    return { ...ctx, resource };
  }

  it('lists effective permissions on a resource by external id', async () => {
    const { membership } = await setupWithResource();

    const res = await req(`/authorization/organization_memberships/${membership.id}/resources/doc/doc-1/permissions`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.object).toBe('list');
    expect(body.data.map((p: any) => p.slug).sort()).toEqual(['posts:read', 'posts:write']);
    expect(body.data[0].object).toBe('permission');
    expect(body.data[0].id).toBeDefined();
  });

  it('includes permissions from additional role assignments in effective permissions', async () => {
    const { membership, adminRole } = await setupWithResource();

    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/resources/doc/doc-1/permissions`);
    const body = await json(res);
    expect(body.data.map((p: any) => p.slug).sort()).toEqual(['admin:manage', 'posts:read', 'posts:write']);
  });

  it('lists effective permissions addressing the resource by id', async () => {
    const { membership, resource } = await setupWithResource();

    const res = await req(
      `/authorization/organization_memberships/${membership.id}/resources/${resource.id}/permissions`,
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.map((p: any) => p.slug).sort()).toEqual(['posts:read', 'posts:write']);
  });

  it('lists effective permissions via the resource-centric route', async () => {
    const { membership, resource } = await setupWithResource();

    const res = await req(
      `/authorization/resources/${resource.id}/organization_memberships/${membership.id}/permissions`,
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.map((p: any) => p.slug).sort()).toEqual(['posts:read', 'posts:write']);
  });

  it('returns 404 via the resource-centric route for an unknown resource', async () => {
    const { membership } = await setupWithResource();
    const res = await req(
      `/authorization/resources/res_nonexistent/organization_memberships/${membership.id}/permissions`,
    );
    expect(res.status).toBe(404);
  });

  it('returns 404 via the resource-centric route for an unknown membership', async () => {
    const { resource } = await setupWithResource();
    const res = await req(
      `/authorization/resources/${resource.id}/organization_memberships/om_nonexistent/permissions`,
    );
    expect(res.status).toBe(404);
  });

  it('paginates effective permissions', async () => {
    const { membership } = await setupWithResource();

    const res = await req(
      `/authorization/organization_memberships/${membership.id}/resources/doc/doc-1/permissions?limit=1`,
    );
    const body = await json(res);
    expect(body.data.length).toBe(1);
    expect(body.list_metadata.after).toBeTruthy();
  });

  it('returns 404 for effective permissions with an unknown membership', async () => {
    await setupWithResource();
    const res = await req('/authorization/organization_memberships/om_nonexistent/resources/doc/doc-1/permissions');
    expect(res.status).toBe(404);
  });

  it('returns 404 for effective permissions on an unknown resource', async () => {
    const { membership } = await setupWithResource();
    const res = await req(`/authorization/organization_memberships/${membership.id}/resources/doc/nope/permissions`);
    expect(res.status).toBe(404);
  });

  it('returns 404 for effective permissions on a resource in another organization', async () => {
    const { membership } = await setupWithResource();

    const otherOrgRes = await req('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name: 'Other Org' }),
    });
    const otherOrg = await json(otherOrgRes);
    const resourceRes = await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'doc',
        external_id: 'other-doc',
        organization_id: otherOrg.id,
        name: 'other-doc',
      }),
    });
    const otherResource = await json(resourceRes);

    const res = await req(
      `/authorization/organization_memberships/${membership.id}/resources/${otherResource.id}/permissions`,
    );
    expect(res.status).toBe(404);
  });

  it('resolves an external id collision to the resource in the membership organization', async () => {
    const ctx = await setup();

    // Another org registers the same type slug + external id first
    const otherOrgRes = await req('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name: 'Other Org' }),
    });
    const otherOrg = await json(otherOrgRes);
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'doc',
        external_id: 'doc-1',
        organization_id: otherOrg.id,
        name: 'doc-1',
      }),
    });

    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'doc',
        external_id: 'doc-1',
        organization_id: ctx.org.id,
        name: 'doc-1',
      }),
    });

    const res = await req(
      `/authorization/organization_memberships/${ctx.membership.id}/resources/doc/doc-1/permissions`,
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.map((p: any) => p.slug).sort()).toEqual(['posts:read', 'posts:write']);
  });

  it('prefers an organization role over an environment role with the same slug', async () => {
    const { org, membership } = await setupWithResource();

    // Org-scoped 'editor' role with narrower permissions than the environment 'editor'. The
    // API requires an org- prefix on a new organization role, so one that shadows an
    // unprefixed environment slug is seeded (or legacy) data: insert it directly.
    getWorkOSStore(store).roles.insert({
      object: 'role',
      slug: 'editor',
      name: 'Org Editor',
      description: null,
      type: 'OrganizationRole',
      organization_id: org.id,
      is_default_role: false,
      priority: 0,
      resource_type_slug: 'organization',
    });
    await req(`/authorization/organizations/${org.id}/roles/editor/permissions`, {
      method: 'PUT',
      body: JSON.stringify({ permissions: ['posts:read'] }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/resources/doc/doc-1/permissions`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.map((p: any) => p.slug)).toEqual(['posts:read']);

    // The shadowing applies to /check as well — same helper
    const checkRes = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'posts:write' }),
    });
    const checkBody = await json(checkRes);
    expect(checkBody.authorized).toBe(false);
  });

  it('ignores a foreign organization role seeded with an environment type', async () => {
    const ctx = await setup();
    const ws = getWorkOSStore(store);

    const otherOrgRes = await req('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name: 'Other Org' }),
    });
    const otherOrg = await json(otherOrgRes);

    // Seed normalization allows an organization-owned role whose type
    // defaulted to EnvironmentRole. One from another org must not satisfy
    // the environment fallback.
    const phantomRole = ws.roles.insert({
      object: 'role',
      slug: 'phantom',
      name: 'Phantom',
      description: null,
      type: 'EnvironmentRole',
      organization_id: otherOrg.id,
      is_default_role: false,
      priority: 0,
    });
    const adminPerm = ws.permissions.findOneBy('slug', 'admin:manage')!;
    ws.rolePermissions.insert({ role_id: phantomRole.id, permission_id: adminPerm.id });

    const phantomMembership = ws.organizationMemberships.insert({
      object: 'organization_membership',
      organization_id: ctx.org.id,
      user_id: ctx.user.id,
      role: { slug: 'phantom' },
      status: 'active',
      external_id: null,
      metadata: {},
    });

    const res = await req(`/authorization/organization_memberships/${phantomMembership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission: 'admin:manage' }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.authorized).toBe(false);

    // Assigning that foreign role by slug must not resolve it either
    const assignRes = await req(`/authorization/organization_memberships/${ctx.membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_slug: 'phantom' }),
    });
    expect(assignRes.status).toBe(404);

    // Nor by the compatibility role_id path
    const assignByIdRes = await req(`/authorization/organization_memberships/${ctx.membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: phantomRole.id }),
    });
    expect(assignByIdRes.status).toBe(404);
  });

  it('returns 404 for nonexistent membership', async () => {
    const res = await req('/authorization/organization_memberships/om_nonexistent/check', {
      method: 'POST',
      body: JSON.stringify({ permission: 'anything' }),
    });
    expect(res.status).toBe(404);
  });

  it('requires permission field in check', async () => {
    const { membership } = await setup();
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(422);
  });

  it('accepts permission_slug in check (production/SDK contract)', async () => {
    const { membership } = await setupWithResource();
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission_slug: 'posts:read', resource_external_id: 'doc-1', resource_type_slug: 'doc' }),
    });
    expect(res.status).toBe(200);
    expect((await json(res)).authorized).toBe(true);
  });

  it('scopes check to the resource named in the body', async () => {
    const { membership, adminRole, org } = await setupWithResource();
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-2', organization_id: org.id, name: 'doc-2' }),
    });

    // admin:manage granted on doc-1 only
    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id, resource_external_id: 'doc-1', resource_type_slug: 'doc' }),
    });

    const check = (target: Record<string, unknown>) =>
      req(`/authorization/organization_memberships/${membership.id}/check`, {
        method: 'POST',
        body: JSON.stringify({ permission_slug: 'admin:manage', ...target }),
      });

    const onDoc1 = await json(await check({ resource_external_id: 'doc-1', resource_type_slug: 'doc' }));
    expect(onDoc1.authorized).toBe(true);

    const onDoc2 = await json(await check({ resource_external_id: 'doc-2', resource_type_slug: 'doc' }));
    expect(onDoc2.authorized).toBe(false);

    // Org-wide permissions from the primary role apply on every resource
    const primaryOnDoc2 = await json(
      await req(`/authorization/organization_memberships/${membership.id}/check`, {
        method: 'POST',
        body: JSON.stringify({
          permission_slug: 'posts:read',
          resource_external_id: 'doc-2',
          resource_type_slug: 'doc',
        }),
      }),
    );
    expect(primaryOnDoc2.authorized).toBe(true);
  });

  it('inherits permissions from role assignments on ancestor resources', async () => {
    const { membership, adminRole, org, resource } = await setupWithResource();

    // doc-1 is the parent of child-1
    const child = await json(
      await req('/authorization/resources', {
        method: 'POST',
        body: JSON.stringify({
          resource_type_slug: 'doc',
          external_id: 'child-1',
          organization_id: org.id,
          name: 'child-1',
          parent_resource_id: resource.id,
        }),
      }),
    );

    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id, resource_id: resource.id }),
    });

    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission_slug: 'admin:manage', resource_id: child.id }),
    });
    expect((await json(res)).authorized).toBe(true);
  });

  it('returns 404 when check names an unknown resource', async () => {
    const { membership } = await setupWithResource();
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission_slug: 'posts:read', resource_id: 'authz_resource_nonexistent' }),
    });
    expect(res.status).toBe(404);
  });

  it('requires resource_type_slug when check names a resource by external id', async () => {
    const { membership } = await setupWithResource();
    const res = await req(`/authorization/organization_memberships/${membership.id}/check`, {
      method: 'POST',
      body: JSON.stringify({ permission_slug: 'posts:read', resource_external_id: 'doc-1' }),
    });
    expect(res.status).toBe(422);
  });

  it('scopes effective permissions to the resource', async () => {
    const { membership, adminRole, org, resource } = await setupWithResource();
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({ resource_type_slug: 'doc', external_id: 'doc-2', organization_id: org.id, name: 'doc-2' }),
    });

    // admin:manage on doc-1 only
    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id, resource_id: resource.id }),
    });

    const onDoc1 = await json(
      await req(`/authorization/organization_memberships/${membership.id}/resources/doc/doc-1/permissions`),
    );
    expect(onDoc1.data.map((p: any) => p.slug).sort()).toEqual(['admin:manage', 'posts:read', 'posts:write']);

    const onDoc2 = await json(
      await req(`/authorization/organization_memberships/${membership.id}/resources/doc/doc-2/permissions`),
    );
    expect(onDoc2.data.map((p: any) => p.slug).sort()).toEqual(['posts:read', 'posts:write']);
  });

  it('includes ancestor-scoped assignments in effective permissions', async () => {
    const { membership, adminRole, org, resource } = await setupWithResource();
    await req('/authorization/resources', {
      method: 'POST',
      body: JSON.stringify({
        resource_type_slug: 'doc',
        external_id: 'child-2',
        organization_id: org.id,
        name: 'child-2',
        parent_resource_id: resource.id,
      }),
    });

    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id, resource_id: resource.id }),
    });

    const onChild = await json(
      await req(`/authorization/organization_memberships/${membership.id}/resources/doc/child-2/permissions`),
    );
    expect(onChild.data.map((p: any) => p.slug).sort()).toEqual(['admin:manage', 'posts:read', 'posts:write']);
  });

  it('lists child resources where the membership holds a permission (production contract)', async () => {
    const { membership, adminRole, org, resource } = await setupWithResource();

    const childOf = async (externalId: string) =>
      json(
        await req('/authorization/resources', {
          method: 'POST',
          body: JSON.stringify({
            resource_type_slug: 'project',
            external_id: externalId,
            organization_id: org.id,
            name: 'test-resource',
            parent_resource_id: resource.id,
          }),
        }),
      );
    const projectA = await childOf('proj-a');
    await childOf('proj-b');

    // admin:manage on proj-a only
    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id, resource_id: projectA.id }),
    });

    const scoped = await json(
      await req(
        `/authorization/organization_memberships/${membership.id}/resources?permission_slug=admin:manage&parent_resource_id=${resource.id}`,
      ),
    );
    expect(scoped.data.map((r: any) => r.external_id)).toEqual(['proj-a']);

    // Org-wide permission: both children qualify
    const orgWide = await json(
      await req(
        `/authorization/organization_memberships/${membership.id}/resources?permission_slug=posts:read&parent_resource_id=${resource.id}`,
      ),
    );
    expect(orgWide.data.map((r: any) => r.external_id).sort()).toEqual(['proj-a', 'proj-b']);

    // Parent addressed by external id + type slug
    const byExternal = await json(
      await req(
        `/authorization/organization_memberships/${membership.id}/resources?permission_slug=admin:manage&parent_resource_external_id=doc-1&parent_resource_type_slug=doc`,
      ),
    );
    expect(byExternal.data.map((r: any) => r.external_id)).toEqual(['proj-a']);
  });

  it('requires a parent target when permission_slug is given for the resources listing', async () => {
    const { membership } = await setupWithResource();
    const res = await req(
      `/authorization/organization_memberships/${membership.id}/resources?permission_slug=posts:read`,
    );
    expect(res.status).toBe(422);
  });

  it('filters memberships for a resource by permission_slug', async () => {
    const { membership, adminRole, org, user, resource } = await setupWithResource();

    // A second membership without the admin role
    const otherUser = await json(
      await req('/user_management/users', {
        method: 'POST',
        body: JSON.stringify({ email: 'other@test.com' }),
      }),
    );
    await req('/user_management/organization_memberships', {
      method: 'POST',
      body: JSON.stringify({ organization_id: org.id, user_id: otherUser.id, role_slug: 'editor' }),
    });

    await req(`/authorization/organization_memberships/${membership.id}/role_assignments`, {
      method: 'POST',
      body: JSON.stringify({ role_id: adminRole.id, resource_id: resource.id }),
    });

    const filtered = await json(
      await req(`/authorization/resources/${resource.id}/organization_memberships?permission_slug=admin:manage`),
    );
    expect(filtered.data.length).toBe(1);
    expect(filtered.data[0].user_id).toBe(user.id);

    // Production requires the permission: the route answers "who holds this on the resource?"
    const unfiltered = await req(`/authorization/resources/${resource.id}/organization_memberships`);
    expect(unfiltered.status).toBe(422);
  });
});
