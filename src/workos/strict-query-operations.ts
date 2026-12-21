import type { StrictQueryPipe, StrictQueryRule } from '../core/index.js';
import { QUERY_PARAMETERS, type QueryOperation } from './generated/query-params.js';

/**
 * The operations whose query production validates.
 *
 * Production has no global validation pipe: each controller picks one per `@Query(...)`. A pipe
 * holds the declared parameters to their DTO (`limit` to 1..100 and an integer, `order` to
 * `normal`, `desc` or `asc`), and one built with `forbidNonWhitelisted: true` also refuses a
 * parameter the DTO does not declare. The spec does not say which operations have a pipe, so this
 * table does, by hand: one entry per query pipe in production's `packages/api/src`, for the
 * operations the emulator serves. `controller` is the production file the pipe was read from,
 * relative to that directory, and `dto` the class it validates against.
 *
 * Which pipe decides the body. Most controllers use the API's own `ValidationPipe`
 * (`common/pipes/validation.pipe`), a 422; a few use Nest's stock one from `@nestjs/common`,
 * which answers a 400 with a list of messages — `pipe: 'nest'` marks those.
 *
 * The parameters an operation accepts are not listed here. They come from the spec, through the
 * generated `QUERY_PARAMETERS` catalog, and `QUERY_PARAMETER_OVERRIDES` below records the places
 * production's DTO and the spec disagree.
 *
 * An operation that is absent is one whose query production does not validate (a bare
 * `@Query()` or a named `@Query('name')`), or one the emulator does not serve.
 */
interface StrictQueryOperation {
  controller: string;
  dto: string;
  /** Defaults to `validation`, production's own `ValidationPipe`. */
  pipe?: StrictQueryPipe;
  /** `false` for a pipe without `forbidNonWhitelisted`: values are checked, unknown parameters pass. */
  forbidNonWhitelisted?: boolean;
}

export const STRICT_QUERY_OPERATIONS: Partial<Record<QueryOperation, StrictQueryOperation>> = {
  'GET /agents/blueprints': {
    controller: 'agent-blueprints/agent-blueprints.controller.ts',
    dto: 'PaginationOptionsDto',
  },
  'GET /agents/instances': {
    controller: 'agent-blueprints/agent-instances.controller.ts',
    dto: 'ListAgentInstancesQueryDto',
  },
  'GET /agents/sessions': {
    controller: 'agent-blueprints/agent-instance-sessions.controller.ts',
    dto: 'ListAgentInstanceSessionsQueryDto',
  },
  'GET /audit_logs/actions': {
    controller: 'audit-log-validators/audit-log-validators.controller.ts',
    dto: 'AuditLogActionListQueryParams',
  },
  'GET /audit_logs/actions/{actionName}/schemas': {
    controller: 'audit-log-validator-versions/audit-log-validator-versions.controller.ts',
    dto: 'AuditLogSchemaListQueryParams',
  },
  'GET /authorization/groups/{group_id}/role_assignments': {
    controller: 'authorization/authorization-group-role-assignments.controller.ts',
    dto: 'PaginationOptionsDto',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/resources': {
    controller: 'authorization/authorization.controller.ts',
    dto: 'ListResourcesForMembershipDto',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/resources/{resource_id}/permissions': {
    controller: 'authorization/authorization.controller.ts',
    dto: 'ListEffectivePermissionsDto',
  },
  'GET /authorization/organization_memberships/{organization_membership_id}/resources/{resource_type_slug}/{external_id}/permissions':
    {
      controller: 'authorization/authorization.controller.ts',
      dto: 'ListEffectivePermissionsDto',
    },
  'GET /authorization/organization_memberships/{organization_membership_id}/role_assignments': {
    controller: 'authorization/authorization-role-assignments.controller.ts',
    dto: 'ListMembershipRoleAssignmentsQueryDto',
  },
  'GET /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}/organization_memberships':
    {
      controller: 'authorization-resources/authorization-resources-by-external-id.controller.ts',
      dto: 'ListOrganizationMembershipsForResourceDto',
    },
  'GET /authorization/organizations/{organization_id}/resources/{resource_type_slug}/{external_id}/role_assignments': {
    controller: 'authorization/authorization-role-assignments.controller.ts',
    dto: 'ListResourceRoleAssignmentsQueryDto',
  },
  'GET /authorization/permissions': {
    controller: 'authorization-permissions/authorization-permissions.controller.ts',
    dto: 'ListAuthorizationPermissionsQueryDto',
  },
  'GET /authorization/resources': {
    controller: 'authorization-resources/authorization-resources.controller.ts',
    dto: 'ListAuthorizationResourcesDto',
  },
  'DELETE /authorization/resources/{resource_id}': {
    controller: 'authorization-resources/authorization-resources.controller.ts',
    dto: 'DeleteAuthorizationResourceDto',
  },
  'GET /authorization/resources/{resource_id}/organization_memberships': {
    controller: 'authorization-resources/authorization-resources.controller.ts',
    dto: 'ListOrganizationMembershipsForResourceDto',
  },
  'GET /authorization/resources/{resource_id}/role_assignments': {
    controller: 'authorization/authorization-role-assignments.controller.ts',
    dto: 'ListResourceRoleAssignmentsQueryDto',
  },
  'GET /connect/applications': {
    controller: 'applications/applications.controller.ts',
    dto: 'ListApplicationsQueryDto',
  },
  'GET /connections': {
    controller: 'connections/connections.controller.ts',
    dto: 'ConnectionListQueryParams',
  },
  'GET /directories': {
    controller: 'directories/directories.controller.ts',
    dto: 'DirectoryListQueryParams',
  },
  'GET /directory_groups': {
    controller: 'directory-groups/directory-groups.controller.ts',
    dto: 'ListDirectoryGroupsOptionsDto',
  },
  'GET /directory_users': {
    controller: 'directory-users/directory-users.controller.ts',
    dto: 'ListDirectoryUsersOptionsDto',
  },
  'GET /events': {
    controller: 'events/events.controller.ts',
    dto: 'ListEventOptionsDto',
  },
  'GET /feature-flags': {
    controller: 'flags/flags.controller.ts',
    dto: 'ListFeatureFlagsQueryParams',
    pipe: 'nest',
  },
  'GET /organizations': {
    controller: 'organizations/organizations.controller.ts',
    dto: 'ListOrganizationsOptionsDto',
  },
  'GET /organizations/{organizationId}/api_keys': {
    controller: 'api-keys/organization-api-keys.controller.ts',
    dto: 'OrganizationApiKeysListQueryParams',
    forbidNonWhitelisted: false,
  },
  'GET /organizations/{organizationId}/feature-flags': {
    controller: 'organization-feature-flags/organization-feature-flags.controller.ts',
    dto: 'OrganizationFeatureFlagListQueryParams',
    pipe: 'nest',
  },
  'GET /organizations/{organizationId}/groups': {
    controller: 'groups/groups.controller.ts',
    dto: 'ListGroupsQueryDto',
  },
  'GET /organizations/{organizationId}/groups/{groupId}/organization-memberships': {
    controller: 'group-memberships/group-memberships.controller.ts',
    dto: 'PaginationOptionsDto',
  },
  'GET /organizations/{organization_id}/authorized_applications': {
    controller: 'application-consents/organization-authorized-applications.controller.ts',
    dto: 'ListAuthorizedApplicationsQueryDto',
  },
  'GET /user_management/authkit_oauth_resources': {
    controller: 'authkit-oauth-resources/authkit-oauth-resources.controller.ts',
    dto: 'PaginationOptionsDto',
  },
  'GET /user_management/invitations': {
    controller: 'userland-user-invites/userland-user-invites.controller.ts',
    dto: 'ListUserlandUserInvitesOptionsDto',
    pipe: 'validation_with_error_code',
  },
  'GET /user_management/organization_memberships': {
    controller: 'userland-user-organization-memberships/userland-user-organization-memberships.controller.ts',
    dto: 'ListUserlandUserOrganizationMembershipsOptionsDto',
  },
  'GET /user_management/organization_memberships/{omId}/groups': {
    controller: 'group-memberships/organization-membership-groups.controller.ts',
    dto: 'PaginationOptionsDto',
  },
  'GET /user_management/users': {
    controller: 'userland-users/userland-users.controller.ts',
    dto: 'ListUserlandUsersOptionsDto',
  },
  'GET /user_management/users/{id}/sessions': {
    controller: 'userland-users/userland-user-sessions.controller.ts',
    dto: 'DescOrderPaginationOptionsDto',
    pipe: 'validation_with_error_code',
  },
  'GET /user_management/users/{userId}/api_keys': {
    controller: 'api-keys/user-api-keys.controller.ts',
    dto: 'ListUserApiKeysQueryParamsDto',
    forbidNonWhitelisted: false,
  },
  'GET /user_management/users/{userId}/feature-flags': {
    controller: 'userland-user-feature-flags/userland-user-feature-flags.controller.ts',
    dto: 'UserlandUserFeatureFlagListQueryParams',
    pipe: 'nest',
  },
  'GET /user_management/users/{user_id}/authorized_applications': {
    controller: 'application-consents/authorized-applications.controller.ts',
    dto: 'ListUserAuthorizedApplicationsQueryDto',
  },
  'GET /user_management/users/{userlandUserId}/auth_factors': {
    controller: 'userland-user-authentication-factors/userland-user-authentication-factors.controller.ts',
    dto: 'AuthenticationFactorListQueryParams',
  },
  'GET /webhook_endpoints': {
    controller: 'webhook-endpoints/webhook-endpoints.controller.ts',
    dto: 'ListWebhookEndpointsOptionsDto',
    pipe: 'nest',
  },
};

/**
 * Where production's DTO and the spec disagree about an operation's query parameters, the DTO
 * wins, since the DTO is what the pipe checks against: `add` is a parameter the DTO declares and
 * the spec leaves out, `remove` one the spec lists and the DTO does not declare.
 */
export const QUERY_PARAMETER_OVERRIDES: Partial<
  Record<QueryOperation, { add?: readonly string[]; remove?: readonly string[] }>
> = {
  // `ConnectionListQueryParams.external_id` is validated (`@IsOptional() @IsString()
  // @IsNotEmpty()`) but hidden from the spec with `@ApiHideProperty()`.
  'GET /connections': { add: ['external_id'] },
  // `ListEventOptionsDto` omits `order` and `before` from the pagination options, then declares
  // them again under `@ApiHideProperty()`: neither has any effect, but the generated SDKs send
  // `order` on every request, so the pipe still has to let both through.
  'GET /events': { add: ['order', 'before'] },
};

/** The table above as rules for `strictQueryMiddleware`, each with the parameters it accepts. */
export function strictQueryRules(): StrictQueryRule[] {
  return (Object.keys(STRICT_QUERY_OPERATIONS) as QueryOperation[]).map((operation) => {
    const separator = operation.indexOf(' ');
    const override = QUERY_PARAMETER_OVERRIDES[operation];
    const declared: readonly string[] = QUERY_PARAMETERS[operation];
    const source = STRICT_QUERY_OPERATIONS[operation];
    return {
      method: operation.slice(0, separator),
      path: operation.slice(separator + 1),
      allowed: [...declared.filter((name) => !override?.remove?.includes(name)), ...(override?.add ?? [])],
      pipe: source?.pipe ?? 'validation',
      forbidNonWhitelisted: source?.forbidNonWhitelisted ?? true,
    };
  });
}
