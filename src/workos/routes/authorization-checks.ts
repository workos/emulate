import type { Context } from 'hono';
import {
  type RouteContext,
  EntityNotFoundError,
  WorkOSApiError,
  cursorPaginate,
  notFound,
  validationError,
  validationFailed,
  parseJsonBody,
  parseListParams,
  ID_PREFIXES,
} from '../../core/index.js';
import type {
  WorkOSAuthorizationResource,
  WorkOSOrganizationMembership,
  WorkOSRoleAssignment,
  WorkOSGroup,
} from '../entities.js';
import { getWorkOSStore, type WorkOSStore } from '../store.js';
import {
  formatRoleAssignment,
  formatGroupRoleAssignment,
  formatAuthorizationResource,
  formatListResponse,
  formatPermission,
} from '../helpers.js';
import { resolvePrimaryRole } from '../role-helpers.js';
import {
  membershipRoleFields,
  membershipRoleSlugs,
  multipleRolesEnabled,
  multipleRolesNotEnabled,
  orderRoleSlugs,
} from '../membership-roles.js';
import { findOrCreateOrganizationResource, isOrganizationRoot } from '../organization-resource.js';
import { optionalNonEmpty, required, validateBody } from '../authorization-validation.js';

// An unknown role slug on a group role assignment is production's
// GroupRoleAssignmentRoleNotFoundException (api authorization/exceptions): the entity_not_found
// message without an `entity_id`.
function groupRoleNotFound(slug: string): EntityNotFoundError {
  return new EntityNotFoundError('Role', undefined, { message: `Role not found: '${slug}'.` });
}

// The resource itself plus every ancestor reachable through parent_resource_id.
// Role assignments on an ancestor grant their permissions on all descendants.
function resourceAncestry(ws: WorkOSStore, resource: WorkOSAuthorizationResource): Set<string> {
  const ids = new Set<string>();
  let current: WorkOSAuthorizationResource | undefined = resource;
  while (current && !ids.has(current.id)) {
    ids.add(current.id);
    current = current.parent_resource_id ? ws.authorizationResources.get(current.parent_resource_id) : undefined;
  }
  return ids;
}

/**
 * Gather the permission slugs a membership holds, from:
 * 1. Every role the membership holds (organization-wide)
 * 2. Additional role assignments — organization-wide ones always apply;
 *    resource-scoped ones apply only when checking against that resource or
 *    one of its descendants.
 *
 * When no resource is given the set is membership-wide (every assignment
 * counts, matching pre-0.11 behavior); production always scopes to a resource.
 */
function getPermissionsForMembership(
  ws: WorkOSStore,
  membershipId: string,
  resource?: WorkOSAuthorizationResource,
): Set<string> {
  const membership = ws.organizationMemberships.get(membershipId);
  if (!membership) return new Set();

  const permSlugs = new Set<string>();
  const addRolePermissions = (roleId: string) => {
    for (const rp of ws.rolePermissions.findBy('role_id', roleId)) {
      const perm = ws.permissions.get(rp.permission_id);
      if (perm) permSlugs.add(perm.slug);
    }
  };

  // Permissions from every role the membership holds
  for (const slug of membershipRoleSlugs(ws, membership)) {
    const role = resolvePrimaryRole(ws, membership.organization_id, slug);
    if (role) addRolePermissions(role.id);
  }

  // Permissions from additional role assignments
  const scopeIds = resource ? resourceAncestry(ws, resource) : null;
  const assignments = membershipRoleAssignments(ws, membershipId);
  for (const assignment of assignments) {
    if (scopeIds && assignment.resource_id !== null && !scopeIds.has(assignment.resource_id)) continue;
    const role = ws.roles.get(assignment.role_id);
    if (role) addRolePermissions(role.id);
  }

  return permSlugs;
}

// Group-derived assignments use the same scope rules as direct grants. Resolve live
// groups and memberships each time so deletion or membership removal revokes access.
function membershipRoleAssignments(ws: WorkOSStore, membershipId: string): WorkOSRoleAssignment[] {
  const membership = ws.organizationMemberships.get(membershipId);
  if (!membership) return [];
  const assignments = [...ws.roleAssignments.findBy('organization_membership_id', membershipId)];
  for (const link of ws.groupMemberships.findBy('organization_membership_id', membershipId)) {
    const group = ws.groups.get(link.group_id);
    if (!group || group.organization_id !== membership.organization_id) continue;
    for (const assignment of ws.groupRoleAssignments.findBy('group_id', group.id)) {
      assignments.push({
        ...assignment,
        id: `${ID_PREFIXES.role_assignment}_${assignment.id}_${membershipId}`,
        object: 'role_assignment',
        organization_membership_id: membershipId,
        group_role_assignment_id: assignment.id,
        group: { id: group.id, name: group.name },
      });
    }
  }
  return assignments;
}

/**
 * A membership's organization-level roles, the ones `role` and `roles` hold, as role assignments
 * on the organization's root resource. Production lists them with the resource-scoped
 * assignments: `role_assignments` answers "all roles that have been assigned to the user on
 * resources, including organization-level and sub-resource roles". The emulator stores these
 * roles on the membership, so the assignments are derived when they are read, and each id is
 * stable for as long as the membership holds the role. A slug that names no role row (the
 * built-in `member` and `admin` of an unseeded store) derives nothing.
 */
function organizationRoleAssignments(
  ws: WorkOSStore,
  membership: WorkOSOrganizationMembership,
): WorkOSRoleAssignment[] {
  const organization = ws.organizations.get(membership.organization_id);
  if (!organization) return [];
  const root = findOrCreateOrganizationResource(ws, organization);
  return membershipRoleSlugs(ws, membership).flatMap((slug) => {
    const role = resolvePrimaryRole(ws, membership.organization_id, slug);
    if (!role) return [];
    return [
      {
        id: organizationRoleAssignmentId(membership.id, role.id),
        object: 'role_assignment' as const,
        organization_membership_id: membership.id,
        role_id: role.id,
        role_slug: role.slug,
        resource_id: root.id,
        resource_external_id: root.external_id,
        resource_type_slug: root.resource_type_slug,
        created_at: membership.created_at,
        updated_at: membership.updated_at,
      },
    ];
  });
}

function organizationRoleAssignmentId(membershipId: string, roleId: string): string {
  return `${ID_PREFIXES.role_assignment}_${membershipId}_${roleId}`;
}

// Every assignment the listings show for a membership: its organization-level roles, then its
// resource-scoped and group-derived assignments. The permission checks read the membership's
// roles themselves, so they keep using membershipRoleAssignments.
function listedRoleAssignments(ws: WorkOSStore, membershipId: string): WorkOSRoleAssignment[] {
  const membership = ws.organizationMemberships.get(membershipId);
  if (!membership) return [];
  return [...organizationRoleAssignments(ws, membership), ...membershipRoleAssignments(ws, membershipId)];
}

/**
 * Write a membership's organization-level roles. A membership always holds at least one role, so
 * an empty set falls back to the default role, as production does for a membership with no other
 * role set. A set the membership already holds writes nothing, so it emits no update event.
 */
function setOrganizationRoles(
  ws: WorkOSStore,
  membership: WorkOSOrganizationMembership,
  slugs: readonly string[],
): WorkOSOrganizationMembership {
  const next = orderRoleSlugs(ws, membership.organization_id, slugs.length > 0 ? slugs : [DEFAULT_ROLE_SLUG]);
  const held = membershipRoleSlugs(ws, membership);
  if (next.length === held.length && next.every((slug, i) => slug === held[i])) return membership;
  return ws.organizationMemberships.update(membership.id, membershipRoleFields(ws, membership.organization_id, next))!;
}

// The default role production creates with every environment.
const DEFAULT_ROLE_SLUG = 'member';

// Resolve the resource a request body targets: resource_id, or
// resource_external_id + resource_type_slug. Returns null when the body names
// no resource at all.
function resolveResourceTarget(
  ws: WorkOSStore,
  body: Record<string, unknown>,
  organizationId: string,
): WorkOSAuthorizationResource | null {
  const resourceId = body.resource_id as string | undefined;
  const resourceExternalId = body.resource_external_id as string | undefined;
  const resourceTypeSlug = body.resource_type_slug as string | undefined;

  if (resourceId) {
    const resource = ws.authorizationResources.get(resourceId);
    if (!resource || resource.organization_id !== organizationId) throw notFound('AuthorizationResource', resourceId);
    return resource;
  }

  if (resourceExternalId) {
    if (!resourceTypeSlug) {
      throw validationError('resource_type_slug is required when resource_external_id is provided', [
        { field: 'resource_type_slug', code: 'required' },
      ]);
    }
    const resource = ws.authorizationResources
      .findBy('external_id', resourceExternalId)
      .find((r) => r.resource_type_slug === resourceTypeSlug && r.organization_id === organizationId);
    if (!resource) throw notFound('AuthorizationResource', resourceExternalId);
    return resource;
  }

  if (resourceTypeSlug) {
    throw validationError('resource_external_id is required when resource_type_slug is provided', [
      { field: 'resource_external_id', code: 'required' },
    ]);
  }

  return null;
}

function roleAssignmentUpdateLists(body: Record<string, unknown>): { add: unknown[]; remove: unknown[] } {
  const { add = [], remove = [] } = body;
  for (const field of Object.keys(body)) {
    if (field !== 'add' && field !== 'remove') {
      throw validationFailed([{ field, code: `property ${field} should not exist` }]);
    }
  }
  if (!Array.isArray(add) || !Array.isArray(remove)) {
    const field = Array.isArray(add) ? 'remove' : 'add';
    throw validationFailed([{ field, code: `${field} must be an array` }]);
  }
  const count = add.length + remove.length;
  if (count < 1 || count > 100) {
    throw validationFailed([{ field: 'add', code: 'add and remove must contain between 1 and 100 entries combined.' }]);
  }
  return { add, remove };
}

function resolveRoleAssignmentUpdateEntry(ws: WorkOSStore, organizationId: string, entry: unknown) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw validationError('A role assignment must be an object');
  }
  const body = entry as Record<string, unknown>;
  validateBody(body, {
    forbidUnknown: true,
    fields: {
      role_slug: required(),
      resource_id: optionalNonEmpty(),
      resource_external_id: optionalNonEmpty(),
      resource_type_slug: optionalNonEmpty(),
    },
  });

  const roleSlug = body.role_slug as string;
  const role = resolvePrimaryRole(ws, organizationId, roleSlug);
  if (!role) throw notFound('Role', roleSlug);
  if (body.resource_id && body.resource_external_id && body.resource_type_slug) {
    throw new WorkOSApiError(
      422,
      'Provide either resource_id OR (resource_external_id and resource_type_slug), not both.',
      'BothResourceIdentifiersProvided',
    );
  }
  const resource = resolveResourceTarget(ws, body, organizationId);
  if (!resource) {
    throw new WorkOSApiError(
      422,
      'Either resource_id OR (resource_external_id and resource_type_slug) must be provided.',
      'NoResourceIdentifierProvided',
    );
  }
  return {
    role_id: role.id,
    role_slug: role.slug,
    resource_id: resource.id,
    resource_external_id: resource.external_id,
    resource_type_slug: resource.resource_type_slug,
  };
}

type RoleAssignmentUpdateEntry = ReturnType<typeof resolveRoleAssignmentUpdateEntry>;

function roleAssignmentKey({ role_id, resource_id }: Pick<WorkOSRoleAssignment, 'role_id' | 'resource_id'>): string {
  return JSON.stringify([role_id, resource_id]);
}

/**
 * Production refuses to remove a role the membership holds only through a group
 * (`assertNotOnlyGroupSourced`): the grant belongs to the group, so the user leaves the group
 * instead. A removal that matches nothing at all is still skipped.
 */
function assertNotOnlyGroupSourced(ws: WorkOSStore, membershipId: string, removals: RoleAssignmentUpdateEntry[]): void {
  const assignments = listedRoleAssignments(ws, membershipId);
  for (const entry of removals) {
    const held = assignments.filter((assignment) => roleAssignmentKey(assignment) === roleAssignmentKey(entry));
    if (held.length > 0 && held.every((assignment) => assignment.group_role_assignment_id)) {
      throw new WorkOSApiError(
        409,
        `Cannot remove group-sourced role from organization membership '${membershipId}'. Remove the user from the group instead.`,
        'cannot_remove_group_sourced_role',
      );
    }
  }
}

function assertNoRoleAssignmentUpdateOverlap(add: RoleAssignmentUpdateEntry[], removed: ReadonlySet<string>): void {
  for (const entry of add) {
    if (removed.has(roleAssignmentKey(entry))) {
      throw new WorkOSApiError(
        400,
        `Role '${entry.role_slug}' on resource '${entry.resource_id}' cannot be added and removed in the same update.`,
        'role_assignment_update_overlap',
      );
    }
  }
}

// A group grant always names a resource: production's resolveResource maps an
// omitted selector to the organization's own resource, so the spec requires
// `resource.id`, `resource.external_id` and `resource.resource_type_slug`.
function resolveGroupResourceTarget(
  ws: WorkOSStore,
  body: Record<string, unknown>,
  group: WorkOSGroup,
): WorkOSAuthorizationResource {
  const resource = resolveResourceTarget(ws, body, group.organization_id);
  if (resource) return resource;
  const organization = ws.organizations.get(group.organization_id);
  if (!organization) throw notFound('Organization', group.organization_id);
  return findOrCreateOrganizationResource(ws, organization);
}

export function authorizationCheckRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const ws = getWorkOSStore(store);

  // Permission check
  app.post('/authorization/organization_memberships/:id/check', async (c) => {
    const membershipId = c.req.param('id');
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);

    const body = await parseJsonBody(c);
    // permission_slug is the production field (what the SDKs send);
    // `permission` is kept for compatibility with pre-0.11 emulator releases.
    const permission = (body.permission_slug ?? body.permission) as string | undefined;
    if (!permission) {
      throw validationError('permission_slug is required', [{ field: 'permission_slug', code: 'required' }]);
    }

    // Production requires a resource target; a check without one stays
    // membership-wide for compatibility with pre-0.11 emulator releases.
    const resource = resolveResourceTarget(ws, body, membership.organization_id);

    const permSlugs = getPermissionsForMembership(ws, membershipId, resource ?? undefined);
    return c.json({ authorized: permSlugs.has(permission) });
  });

  // List resources accessible to a membership. Production semantics: child
  // resources of a required parent where the membership holds a required
  // permission_slug. Without any of those params (pre-0.11 emulator behavior)
  // every resource in the membership's organization is returned.
  app.get('/authorization/organization_memberships/:id/resources', (c) => {
    const membershipId = c.req.param('id');
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);

    const url = new URL(c.req.url);
    const params = parseListParams(url);
    const permissionSlug = url.searchParams.get('permission_slug');
    const parentId = url.searchParams.get('parent_resource_id');
    const parentTypeSlug = url.searchParams.get('parent_resource_type_slug');
    const parentExternalId = url.searchParams.get('parent_resource_external_id');

    if (!permissionSlug && !parentId && !parentTypeSlug && !parentExternalId) {
      const result = ws.authorizationResources.list({
        ...params,
        filter: (r) => r.organization_id === membership.organization_id,
      });
      return c.json(formatListResponse(result, formatAuthorizationResource));
    }

    if (!permissionSlug) {
      throw validationError('permission_slug is required', [{ field: 'permission_slug', code: 'required' }]);
    }
    const parent = resolveResourceTarget(
      ws,
      { resource_id: parentId, resource_external_id: parentExternalId, resource_type_slug: parentTypeSlug },
      membership.organization_id,
    );
    if (!parent) {
      throw validationError(
        'parent_resource_id or parent_resource_external_id + parent_resource_type_slug is required',
        [{ field: 'parent_resource_id', code: 'required' }],
      );
    }

    const result = ws.authorizationResources.list({
      ...params,
      filter: (r) =>
        r.parent_resource_id === parent.id && getPermissionsForMembership(ws, membershipId, r).has(permissionSlug),
    });

    return c.json(formatListResponse(result, formatAuthorizationResource));
  });

  // Effective permissions for a membership on a resource: the membership's
  // organization-wide roles plus role assignments scoped to the resource or
  // any of its ancestors.
  // `resourceRef` is whatever the route addressed the resource by — its id or its external id —
  // so the 404 can name it.
  const listEffectivePermissions = (
    c: Context,
    membershipId: string,
    resource: WorkOSAuthorizationResource | undefined,
    resourceRef: string,
  ) => {
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);
    if (!resource || resource.organization_id !== membership.organization_id) {
      throw notFound('AuthorizationResource', resourceRef);
    }

    const permSlugs = getPermissionsForMembership(ws, membershipId, resource);

    const url = new URL(c.req.url);
    const params = parseListParams(url);

    const result = ws.permissions.list({
      ...params,
      filter: (p) => permSlugs.has(p.slug),
    });

    return c.json(formatListResponse(result, formatPermission));
  };

  // Production route used by the Node SDK's listEffectivePermissionsByExternalId()
  app.get('/authorization/organization_memberships/:id/resources/:resourceTypeSlug/:externalId/permissions', (c) => {
    const membership = ws.organizationMemberships.get(c.req.param('id'));
    const resource = membership
      ? ws.authorizationResources
          .findBy('external_id', c.req.param('externalId'))
          .find(
            (r) =>
              r.resource_type_slug === c.req.param('resourceTypeSlug') &&
              r.organization_id === membership.organization_id,
          )
      : undefined;
    return listEffectivePermissions(c, c.req.param('id'), resource, c.req.param('externalId'));
  });

  // Production controller variant addressing the resource by id
  app.get('/authorization/organization_memberships/:id/resources/:resourceId/permissions', (c) => {
    const resource = ws.authorizationResources.get(c.req.param('resourceId'));
    return listEffectivePermissions(c, c.req.param('id'), resource, c.req.param('resourceId'));
  });

  // Resource-centric route used by the Node SDK's listEffectivePermissions()
  app.get('/authorization/resources/:resourceId/organization_memberships/:membershipId/permissions', (c) => {
    const resource = ws.authorizationResources.get(c.req.param('resourceId'));
    return listEffectivePermissions(c, c.req.param('membershipId'), resource, c.req.param('resourceId'));
  });

  // List role assignments for a membership
  app.get('/authorization/organization_memberships/:id/role_assignments', (c) => {
    const membershipId = c.req.param('id');
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);

    const url = new URL(c.req.url);
    const params = parseListParams(url);

    const hasResource = ['resource_id', 'resource_external_id', 'resource_type_slug'].some((key) =>
      url.searchParams.has(key),
    );
    const resource = hasResource
      ? resolveResourceTarget(ws, Object.fromEntries(url.searchParams), membership.organization_id)
      : null;
    const result = cursorPaginate(
      listedRoleAssignments(ws, membershipId).filter(
        (assignment) => !hasResource || assignment.resource_id === resource?.id,
      ),
      params,
    );

    return c.json(formatListResponse(result, formatRoleAssignment));
  });

  // Resource-centered grant listings include native group-derived assignments.
  const listResourceAssignments = (c: Context, resource: WorkOSAuthorizationResource | undefined, ref: string) => {
    if (!resource) throw notFound('AuthorizationResource', ref);
    const url = new URL(c.req.url);
    const roleSlug = url.searchParams.get('role_slug');
    const assignments = ws.organizationMemberships
      .findBy('organization_id', resource.organization_id)
      .flatMap((membership) => listedRoleAssignments(ws, membership.id))
      .filter(
        (assignment) => assignment.resource_id === resource.id && (!roleSlug || assignment.role_slug === roleSlug),
      );
    return c.json(formatListResponse(cursorPaginate(assignments, parseListParams(url)), formatRoleAssignment));
  };
  app.get('/authorization/resources/:resourceId/role_assignments', (c) => {
    return listResourceAssignments(
      c,
      ws.authorizationResources.get(c.req.param('resourceId')),
      c.req.param('resourceId'),
    );
  });
  app.get('/authorization/organizations/:orgId/resources/:resourceTypeSlug/:externalId/role_assignments', (c) => {
    const resource = ws.authorizationResources
      .findBy('organization_id', c.req.param('orgId'))
      .find(
        (row) =>
          row.resource_type_slug === c.req.param('resourceTypeSlug') && row.external_id === c.req.param('externalId'),
      );
    return listResourceAssignments(c, resource, c.req.param('externalId'));
  });
  app.get('/authorization/groups/:groupId/role_assignments', (c) => {
    const group = ws.groups.get(c.req.param('groupId'));
    if (!group) throw notFound('Group', c.req.param('groupId'));
    const result = ws.groupRoleAssignments.list({
      ...parseListParams(new URL(c.req.url)),
      filter: (assignment) => assignment.group_id === group.id,
    });
    return c.json(formatListResponse(result, formatGroupRoleAssignment));
  });
  app.get('/authorization/groups/:groupId/role_assignments/:assignmentId', (c) => {
    const group = ws.groups.get(c.req.param('groupId'));
    const assignment = ws.groupRoleAssignments.get(c.req.param('assignmentId'));
    if (!group || !assignment || assignment.group_id !== group.id) {
      throw notFound('Group Role Assignment', c.req.param('assignmentId'));
    }
    return c.json(formatGroupRoleAssignment(assignment));
  });
  app.post('/authorization/groups/:groupId/role_assignments', async (c) => {
    const group = ws.groups.get(c.req.param('groupId'));
    if (!group) throw notFound('Group', c.req.param('groupId'));
    const body = await parseJsonBody(c);
    if (typeof body.role_slug !== 'string' || !body.role_slug)
      throw validationError('role_slug is required', [{ field: 'role_slug', code: 'required' }]);
    const role = resolvePrimaryRole(ws, group.organization_id, body.role_slug);
    if (!role) throw groupRoleNotFound(body.role_slug);
    const resource = resolveGroupResourceTarget(ws, body, group);
    if (
      ws.groupRoleAssignments
        .findBy('group_id', group.id)
        .some((assignment) => assignment.role_id === role.id && assignment.resource_id === resource.id)
    ) {
      throw new WorkOSApiError(
        409,
        `A role assignment already exists for group '${group.id}', role '${role.id}', and resource '${resource.id}'.`,
        'duplicate_group_role_assignment',
      );
    }
    const assignment = ws.groupRoleAssignments.insert({
      object: 'group_role_assignment',
      group_id: group.id,
      role_id: role.id,
      role_slug: role.slug,
      resource_id: resource.id,
      resource_external_id: resource.external_id,
      resource_type_slug: resource.resource_type_slug,
    });
    return c.json(formatGroupRoleAssignment(assignment), 201);
  });
  app.delete('/authorization/groups/:groupId/role_assignments/:assignmentId', (c) => {
    const group = ws.groups.get(c.req.param('groupId'));
    const assignment = ws.groupRoleAssignments.get(c.req.param('assignmentId'));
    if (!group || !assignment || assignment.group_id !== group.id) {
      throw notFound('Group Role Assignment', c.req.param('assignmentId'));
    }
    ws.groupRoleAssignments.delete(assignment.id);
    return c.body(null, 204);
  });
  app.delete('/authorization/groups/:groupId/role_assignments', async (c) => {
    const group = ws.groups.get(c.req.param('groupId'));
    if (!group) throw notFound('Group', c.req.param('groupId'));
    const body = await parseJsonBody(c);
    if (typeof body.role_slug !== 'string' || !body.role_slug)
      throw validationError('role_slug is required', [{ field: 'role_slug', code: 'required' }]);
    // Production resolves the slug first (an unknown role is a 404) and then
    // "returns 404 when no matching active assignment is found".
    const role = resolvePrimaryRole(ws, group.organization_id, body.role_slug);
    if (!role) throw groupRoleNotFound(body.role_slug);
    const resource = resolveGroupResourceTarget(ws, body, group);
    const matching = ws.groupRoleAssignments
      .findBy('group_id', group.id)
      .filter((assignment) => assignment.role_id === role.id && assignment.resource_id === resource.id);
    // Production's criteria delete has no id to name, so its exception defaults the entity id to
    // the literal 'matching criteria' (api-services group-role-assignment-not-found.exception.ts).
    if (matching.length === 0) throw notFound('Group Role Assignment', 'matching criteria');
    for (const assignment of matching) ws.groupRoleAssignments.delete(assignment.id);
    return c.body(null, 204);
  });
  // Create role assignment
  app.post('/authorization/organization_memberships/:id/role_assignments', async (c) => {
    // Parsed before the membership is read, so concurrent role writes each start from the latest roles.
    const body = await parseJsonBody(c);
    const membershipId = c.req.param('id');
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);

    const roleSlug = body.role_slug as string | undefined;
    // role_id is not part of the production contract, but is accepted for
    // compatibility with earlier emulator releases.
    const roleId = body.role_id as string | undefined;
    if (!roleSlug && !roleId) {
      throw validationError('role_slug is required', [{ field: 'role_slug', code: 'required' }]);
    }

    const role = roleSlug
      ? resolvePrimaryRole(ws, membership.organization_id, roleSlug)
      : ws.roles.get(roleId as string);
    // Same truthiness test as the lookup above, so an empty role_slug beside a role_id names the id.
    const roleRef = roleSlug || (roleId as string);
    if (!role) throw notFound('Role', roleRef);
    // Whichever way it was addressed, the role must belong to the membership's
    // organization or the environment — never to another organization.
    if (role.organization_id !== null && role.organization_id !== membership.organization_id) {
      throw notFound('Role', roleRef);
    }

    const resource = resolveResourceTarget(ws, body, membership.organization_id);

    // On the organization's root the role is one the membership itself holds, so the write goes
    // to the membership and the answer is the assignment the list derives for it.
    if (resource && isOrganizationRoot(resource)) {
      // The membership holds slugs, so a role_id whose slug names another role cannot be held.
      if (resolvePrimaryRole(ws, membership.organization_id, role.slug)?.id !== role.id) {
        throw notFound('Role', roleRef);
      }
      const held = membershipRoleSlugs(ws, membership);
      const updated = setOrganizationRoles(
        ws,
        membership,
        multipleRolesEnabled(store) ? [...held, role.slug] : [role.slug],
      );
      const derived = organizationRoleAssignments(ws, updated).find(
        (assignment) => assignment.role_slug === role.slug,
      )!;
      return c.json(formatRoleAssignment(derived), 201);
    }

    // Production answers a repeated assignment with the one already held, still as a 201.
    const existing = ws.roleAssignments
      .findBy('organization_membership_id', membershipId)
      .find((assignment) => assignment.role_id === role.id && assignment.resource_id === (resource?.id ?? null));
    if (existing) return c.json(formatRoleAssignment(existing), 201);

    const assignment = ws.roleAssignments.insert({
      object: 'role_assignment',
      organization_membership_id: membershipId,
      role_id: role.id,
      role_slug: role.slug,
      resource_id: resource?.id ?? null,
      resource_external_id: resource?.external_id ?? null,
      resource_type_slug: resource?.resource_type_slug ?? null,
    });

    return c.json(formatRoleAssignment(assignment), 201);
  });

  app.patch('/authorization/organization_memberships/:id/role_assignments', async (c) => {
    const body = await parseJsonBody(c);
    const membershipId = c.req.param('id');
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);

    const { add, remove } = roleAssignmentUpdateLists(body);
    const resolve = (entry: unknown) => resolveRoleAssignmentUpdateEntry(ws, membership.organization_id, entry);
    const allAdditions = add.map(resolve);
    const allRemovals = remove.map(resolve);
    const toRemove = new Set(allRemovals.map(roleAssignmentKey));
    assertNoRoleAssignmentUpdateOverlap(allAdditions, toRemove);
    assertNotOnlyGroupSourced(ws, membershipId, allRemovals);

    // Entries on the organization's root are roles the membership itself holds; the rest are rows.
    const onRoot = (entry: RoleAssignmentUpdateEntry) =>
      isOrganizationRoot(ws.authorizationResources.get(entry.resource_id));
    const rootAdditions = [...new Set(allAdditions.filter(onRoot).map((entry) => entry.role_slug))];
    const rootRemovals = new Set(allRemovals.filter(onRoot).map((entry) => entry.role_slug));
    const additions = allAdditions.filter((entry) => !onRoot(entry));
    const multiple = multipleRolesEnabled(store);
    if (!multiple && rootAdditions.length > 1) throw multipleRolesNotEnabled();

    const assignments = ws.roleAssignments.findBy('organization_membership_id', membershipId);
    const held = new Set(assignments.map(roleAssignmentKey));
    for (const entry of additions) {
      const key = roleAssignmentKey(entry);
      if (held.has(key)) continue;
      ws.roleAssignments.insert({
        ...entry,
        object: 'role_assignment',
        organization_membership_id: membershipId,
      });
      held.add(key);
    }
    for (const assignment of assignments) {
      if (toRemove.has(roleAssignmentKey(assignment))) ws.roleAssignments.delete(assignment.id);
    }
    if (rootAdditions.length > 0 || rootRemovals.size > 0) {
      const kept = membershipRoleSlugs(ws, membership).filter((slug) => !rootRemovals.has(slug));
      setOrganizationRoles(
        ws,
        membership,
        multiple || rootAdditions.length === 0 ? [...kept, ...rootAdditions] : rootAdditions,
      );
    }
    return c.body(null, 204);
  });

  // Delete role assignment
  app.delete('/authorization/organization_memberships/:id/role_assignments/:assignmentId', (c) => {
    const membershipId = c.req.param('id');
    const assignmentId = c.req.param('assignmentId');

    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);

    // Production deletes only a sub-resource assignment by id. An organization-level role
    // leaves through the removal by role_slug below.
    if (organizationRoleAssignments(ws, membership).some((held) => held.id === assignmentId)) {
      throw new WorkOSApiError(
        400,
        'Organization scoped roles are not supported',
        'organization_scoped_role_not_supported',
      );
    }

    const assignment = ws.roleAssignments.get(assignmentId);
    if (!assignment || assignment.organization_membership_id !== membershipId) {
      throw notFound('Role Assignment', assignmentId);
    }

    ws.roleAssignments.delete(assignmentId);
    return c.body(null, 204);
  });
  app.delete('/authorization/organization_memberships/:id/role_assignments', async (c) => {
    const body = await parseJsonBody(c);
    const membershipId = c.req.param('id');
    const membership = ws.organizationMemberships.get(membershipId);
    if (!membership) throw notFound('UserOrganizationMembership', membershipId);
    if (typeof body.role_slug !== 'string' || !body.role_slug)
      throw validationError('role_slug is required', [{ field: 'role_slug', code: 'required' }]);
    // Production rejects an unknown slug with a 404 but treats "nothing to
    // remove" as success, unlike the group criteria delete above.
    const role = resolvePrimaryRole(ws, membership.organization_id, body.role_slug);
    if (!role) throw notFound('Role', body.role_slug);
    const resource = resolveResourceTarget(ws, body, membership.organization_id);
    // Match the resolved role's id, not the slug: an organization role shadows an
    // environment role of the same slug, and only the shadowing role's grant goes.
    for (const assignment of ws.roleAssignments.findBy('organization_membership_id', membershipId)) {
      if (assignment.role_id === role.id && assignment.resource_id === (resource?.id ?? null)) {
        ws.roleAssignments.delete(assignment.id);
      }
    }
    // On the organization's root, the role is also one the membership itself holds. Match the
    // resolved role, as above: the slug on the membership names the same shadowing role.
    if (isOrganizationRoot(resource)) {
      setOrganizationRoles(
        ws,
        membership,
        membershipRoleSlugs(ws, membership).filter((slug) => slug !== role.slug),
      );
    }
    return c.body(null, 204);
  });
}

export { getPermissionsForMembership };
