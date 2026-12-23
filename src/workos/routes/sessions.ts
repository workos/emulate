import { type RouteContext, notFound, parseJsonBody, WorkOSApiError } from '../../core/index.js';
import { getWorkOSStore } from '../store.js';
import { formatSession, assertAllowedRedirectUri, revokeSession } from '../helpers.js';
import { clearBrowserSessionCookie } from '../browser-session.js';
import { STORE_KEYS } from '../constants.js';

export function sessionRoutes(ctx: RouteContext): void {
  const { app, store, jwt } = ctx;
  const ws = getWorkOSStore(store);

  app.get('/user_management/users/:id/sessions', (c) => {
    const user = ws.users.get(c.req.param('id'));
    if (!user) throw notFound('User', c.req.param('id'));

    const sessions = ws.sessions.findBy('user_id', user.id);
    return c.json({
      object: 'list',
      data: sessions.map(formatSession),
      list_metadata: { before: null, after: null },
    });
  });

  app.post('/user_management/sessions/revoke', async (c) => {
    const body = await parseJsonBody(c);
    const sessionId = body.session_id as string | undefined;
    if (!sessionId) {
      throw new WorkOSApiError(400, 'session_id is required', 'invalid_request');
    }

    const session = ws.sessions.get(sessionId);
    if (!session) throw notFound('Session', sessionId);

    revokeSession(ws, session.id);
    return c.json({ success: true });
  });

  // Public endpoint — no auth required (security: [])
  app.get('/user_management/sessions/logout', (c) => {
    const url = new URL(c.req.url);
    const sessionId = url.searchParams.get('session_id');
    const returnTo = url.searchParams.get('return_to');

    if (!sessionId) {
      throw new WorkOSApiError(422, 'session_id is required', 'invalid_request');
    }

    const session = ws.sessions.get(sessionId);
    if (session) revokeSession(ws, session.id);
    // The browser that follows this link is signed out of the hosted sign-in too. Hosted AuthKit
    // clears its cookies only when it remembers browsers, so the default response sets no cookie.
    if (store.getData<boolean>(STORE_KEYS.interactiveRememberBrowser)) clearBrowserSessionCookie(c);

    if (returnTo) {
      assertAllowedRedirectUri(returnTo, store);
      // Re-serialized rather than echoed, the way the authorize endpoints already emit theirs. A
      // space is a legal `return_to` character (`searchParams.get` decodes a raw `+` into one) but
      // not a legal `Location` one, so the raw string would put an unencoded space in the header.
      return c.redirect(new URL(returnTo).toString());
    }
    return c.json({ success: true });
  });

  app.get('/user_management/sessions/jwks/:clientId', (c) => {
    return c.json(jwt.getJWKS());
  });
}
