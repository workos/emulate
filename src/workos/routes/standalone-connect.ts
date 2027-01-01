import { type RouteContext, WorkOSApiError, generateId, parseJsonBody, validationError } from '../../core/index.js';
import {
  activeOrganizationsFor,
  assertAllowedRedirectUri,
  emailsMatch,
  expiresIn,
  findUserByEmail,
  isEmailShaped,
  isExpired,
} from '../helpers.js';
import { getWorkOSStore } from '../store.js';
import type { WorkOSUser } from '../entities.js';

// Production's ExternalAuthNotFoundException (api authkit-idp/external-auth.controller.ts) is a
// plain Nest 404 with its own code, used by both the server-to-server and the browser route.
function externalAuthNotFound(id: string): WorkOSApiError {
  return new WorkOSApiError(404, `Session not found for external_auth_id: ${id}.`, 'external_auth_not_found');
}

export function standaloneConnectRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const ws = getWorkOSStore(store);

  // Server-to-server: unlike the /oauth2 browser routes, this requires an API key.
  app.post('/authkit/oauth2/complete', async (c) => {
    const body = await parseJsonBody(c);
    const externalAuthId = body.external_auth_id;
    if (typeof externalAuthId !== 'string' || !externalAuthId.trim()) {
      throw validationError('external_auth_id is required', [{ field: 'external_auth_id', code: 'required' }]);
    }
    if (!body.user || typeof body.user !== 'object' || Array.isArray(body.user)) {
      throw validationError('user is required', [{ field: 'user', code: 'required' }]);
    }
    const input = body.user as Record<string, unknown>;
    for (const field of ['id', 'email']) {
      if (typeof input[field] !== 'string' || !input[field].trim()) {
        throw validationError(`user.${field} is required`, [{ field: `user.${field}`, code: 'required' }]);
      }
    }
    const externalId = input.id as string;
    const email = (input.email as string).trim();
    if (!isEmailShaped(email)) {
      throw new WorkOSApiError(400, 'Invalid email address', 'invalid_email');
    }

    const profile: Partial<Pick<WorkOSUser, 'name' | 'first_name' | 'last_name' | 'metadata'>> = {};
    for (const field of ['name', 'first_name', 'last_name'] as const) {
      if (input[field] !== undefined) {
        if (typeof input[field] !== 'string') {
          throw validationError(`user.${field} must be a string`, [{ field: `user.${field}`, code: 'invalid' }]);
        }
        profile[field] = input[field];
      }
    }
    if (input.metadata !== undefined) {
      if (
        !input.metadata ||
        typeof input.metadata !== 'object' ||
        Array.isArray(input.metadata) ||
        !Object.values(input.metadata).every((value) => typeof value === 'string')
      ) {
        throw validationError('user.metadata must be an object of strings', [
          { field: 'user.metadata', code: 'invalid' },
        ]);
      }
      profile.metadata = input.metadata as Record<string, string>;
    }

    const organizationId = body.organization_id;
    if (organizationId !== undefined && typeof organizationId !== 'string') {
      throw validationError('organization_id must be a string', [{ field: 'organization_id', code: 'invalid' }]);
    }

    const session = ws.externalAuthSessions.get(externalAuthId);
    if (!session || isExpired(session.expires_at)) throw externalAuthNotFound(externalAuthId);
    if (session.completed_at) {
      throw new WorkOSApiError(
        400,
        'External authentication session already completed',
        'external_auth_session_already_completed',
      );
    }

    const existing = ws.users.findOneBy('external_id', externalId);
    const emailOwner = findUserByEmail(ws, email);
    if (emailOwner && emailOwner.id !== existing?.id) {
      throw new WorkOSApiError(400, 'Email belongs to another user', 'email_not_available');
    }
    // The spec gives these two codes but not their messages. Checked before the user is written, so a
    // refused call changes nothing and leaves the session for a retry.
    if (organizationId !== undefined) {
      if (!ws.organizations.get(organizationId)) {
        throw new WorkOSApiError(400, 'Invalid organization ID', 'invalid_organization_id');
      }
      if (!existing || !activeOrganizationsFor(ws, existing.id).some((o) => o.id === organizationId)) {
        throw new WorkOSApiError(
          400,
          'User is not an active member of the organization',
          'invalid_organization_membership',
        );
      }
    }
    // An email change clears the password resets, as for PUT /user_management/users/{id}.
    if (existing && !emailsMatch(existing.email, email)) ws.passwordResets.deleteBy('user_id', existing.id);
    // Collection hooks emit user.created/user.updated; omitted profile fields survive an update.
    const user = existing
      ? ws.users.update(existing.id, { ...profile, email, email_verified: true })!
      : ws.users.insert({
          object: 'user',
          email,
          external_id: externalId,
          email_verified: true,
          name: null,
          first_name: null,
          last_name: null,
          metadata: {},
          profile_picture_url: null,
          last_sign_in_at: null,
          locale: null,
          password_hash: null,
          impersonator: null,
          ...profile,
        });
    ws.externalAuthSessions.update(session.id, {
      user_id: user.id,
      organization_id: organizationId ?? null,
      completed_at: new Date().toISOString(),
    });

    // Read baseUrl at request time so an ephemeral-port server returns its bound address.
    const redirect = new URL(`${ctx.baseUrl}/oauth2/authorize/complete`);
    redirect.searchParams.set('external_auth_id', session.id);
    return c.json({ redirect_uri: redirect.toString() });
  });

  app.get('/oauth2/authorize/complete', (c) => {
    const externalAuthId = c.req.query('external_auth_id') ?? '';
    const session = ws.externalAuthSessions.get(externalAuthId);
    if (
      !session ||
      isExpired(session.expires_at) ||
      !session.completed_at ||
      session.redeemed_at ||
      !session.user_id ||
      !ws.users.get(session.user_id)
    ) {
      throw externalAuthNotFound(externalAuthId);
    }
    assertAllowedRedirectUri(session.redirect_uri, store);
    const redirect = new URL(session.redirect_uri);
    const authCode = ws.authCodes.insert({
      user_id: session.user_id,
      organization_id: session.organization_id,
      code: generateId('auth_code'),
      redirect_uri: session.redirect_uri,
      client_id: session.client_id,
      expires_at: expiresIn(10),
      auth_method: 'external_auth',
      step_up_method: null,
      code_challenge: null,
      code_challenge_method: null,
    });
    ws.externalAuthSessions.update(session.id, { redeemed_at: new Date().toISOString() });
    redirect.searchParams.set('code', authCode.code);
    if (session.state !== null) redirect.searchParams.set('state', session.state);
    return c.redirect(redirect.toString(), 302);
  });
}
