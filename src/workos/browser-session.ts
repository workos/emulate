import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { generateId, type Store } from '../core/index.js';
import { STORE_KEY_PREFIXES } from './constants.js';
import { isExpired } from './helpers.js';
import type { WorkOSStore } from './store.js';
import type { WorkOSUser } from './entities.js';

/**
 * Hosted AuthKit remembers the browser that signed in: a later authorize request from it skips
 * the sign-in form and returns a code at once, until the session ends. The emulator keeps that
 * memory in a cookie on its own host, linked to each WorkOS session that a sign-in from it starts,
 * at the exchange of its code or at the organization-selection grant after that. Hosted AuthKit
 * revokes the browser's sign-in when a session that came from it is revoked, so a logout or a
 * revoke of any linked session ends it here too.
 */
export const BROWSER_SESSION_COOKIE = 'wos_emulate_authkit_session';

interface BrowserSession {
  user_id: string;
  /** Each session that a sign-in from this browser started; empty until the first is linked. */
  session_ids: string[];
  /** How long an unlinked sign-in is kept and can still be linked: the life of the code it minted. */
  expires_at: string;
  /** How the browser signed in, 'Password' or null, which a resumed sign-in reports again. */
  auth_method: string | null;
}

const key = (token: string) => `${STORE_KEY_PREFIXES.browserSession}${token}`;

/**
 * Record a sign-in of `userId` in this browser and return its token. A sign-in that resumed an
 * earlier one keeps that token and its linked sessions; the exchange of the new code adds one.
 * Records with an ended session, and sign-ins whose code was never exchanged, are swept here, so
 * the store keeps one entry per live browser session rather than one per sign-in.
 */
export function startBrowserSession(
  store: Store,
  ws: WorkOSStore,
  input: { userId: string; resumed: string | null; authMethod: string | null; expiresAt: string },
): string {
  const { userId, resumed } = input;
  store.deleteDataByPrefix(STORE_KEY_PREFIXES.browserSession, (value, entryKey) => {
    if (resumed && entryKey === key(resumed)) return false;
    const stale = value as BrowserSession;
    return stale.session_ids.length > 0 ? !allSessionsLive(ws, stale) : isExpired(stale.expires_at);
  });
  const previous = resumed ? store.getData<BrowserSession>(key(resumed)) : undefined;
  const token = previous && previous.user_id === userId ? (resumed as string) : generateId('browser_session');
  store.setData(key(token), {
    user_id: userId,
    session_ids: previous && previous.user_id === userId ? previous.session_ids : [],
    expires_at: input.expiresAt,
    auth_method: input.authMethod ?? (previous && previous.user_id === userId ? previous.auth_method : null),
  } satisfies BrowserSession);
  return token;
}

/** Link the browser that signed in to the session its sign-in started. */
export function linkBrowserSession(
  store: Store,
  ws: WorkOSStore,
  input: { token: string; userId: string; sessionId: string },
): void {
  const { token, userId, sessionId } = input;
  const current = store.getData<BrowserSession>(key(token));
  if (!current || current.user_id !== userId) return;
  // A code is exchanged within its life, which this record shares, but a pending organization
  // choice has none: a sign-in finished by the organization-selection grant after that life is
  // not linked, as one swept since would not be.
  if (current.session_ids.length === 0 && isExpired(current.expires_at)) return;
  // A code minted while the browser was signed in can be exchanged after one of its sessions
  // ended. The browser stays signed out: only its first sign-in, or a browser whose sessions are
  // all still live, is linked.
  if (!allSessionsLive(ws, current)) return;
  store.setData(key(token), {
    ...current,
    session_ids: [...current.session_ids, sessionId],
  } satisfies BrowserSession);
}

/**
 * The user this browser is still signed in as: each linked session is active and not expired.
 * Hosted AuthKit puts each app session under the browser's own session and revokes that one with
 * any of them. The newest session alone does not keep the browser signed in.
 */
export function browserSessionUser(store: Store, ws: WorkOSStore, token: string | undefined): WorkOSUser | null {
  if (!token) return null;
  const current = store.getData<BrowserSession>(key(token));
  if (!current || current.session_ids.length === 0) return null;
  if (!allSessionsLive(ws, current)) return null;
  return ws.users.get(current.user_id) ?? null;
}

/** How the browser behind `token` signed in, for the code a resumed sign-in mints. */
export function browserSessionAuthMethod(store: Store, token: string): string | null {
  return store.getData<BrowserSession>(key(token))?.auth_method ?? null;
}

function allSessionsLive(ws: WorkOSStore, browserSession: BrowserSession): boolean {
  return browserSession.session_ids.every((sessionId) => liveSession(ws, sessionId));
}

function liveSession(ws: WorkOSStore, sessionId: string): boolean {
  const session = ws.sessions.get(sessionId);
  return !!session && session.status === 'active' && !isExpired(session.expires_at);
}

export function readBrowserSessionCookie(c: Context): string | undefined {
  return getCookie(c, BROWSER_SESSION_COOKIE);
}

export function writeBrowserSessionCookie(c: Context, token: string, baseUrl: string): void {
  setCookie(c, BROWSER_SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: baseUrl.startsWith('https:'),
  });
}

export function clearBrowserSessionCookie(c: Context): void {
  deleteCookie(c, BROWSER_SESSION_COOKIE, { path: '/' });
}
