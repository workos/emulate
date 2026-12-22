import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { generateId, type Store } from '../core/index.js';
import { STORE_KEY_PREFIXES } from './constants.js';
import { expiresIn, isExpired } from './helpers.js';
import type { WorkOSStore } from './store.js';
import type { WorkOSUser } from './entities.js';

/**
 * Hosted AuthKit remembers the browser that signed in: a later authorize request from it skips
 * the sign-in form and returns a code at once, until the session ends. The emulator keeps that
 * memory in a cookie on its own host, linked to the WorkOS session that the code's exchange
 * starts, so a logout or a revoke of that session ends it too.
 */
export const BROWSER_SESSION_COOKIE = 'wos_emulate_authkit_session';

interface BrowserSession {
  user_id: string;
  /** The session the last code's exchange started; null until the client exchanges the code. */
  session_id: string | null;
  /** How long an unexchanged sign-in is kept: the life of the code it minted. */
  expires_at: string;
  /** How the browser signed in, 'Password' or null, which a resumed sign-in reports again. */
  auth_method: string | null;
}

const key = (token: string) => `${STORE_KEY_PREFIXES.browserSession}${token}`;

/**
 * Record a sign-in of `userId` in this browser and return its token. A sign-in that resumed an
 * earlier one keeps that token and its linked session until the new code is exchanged. Records
 * whose session has ended, and sign-ins whose code was never exchanged, are swept here, so the
 * store keeps one entry per live browser session rather than one per sign-in.
 */
export function startBrowserSession(
  store: Store,
  ws: WorkOSStore,
  input: { userId: string; resumed: string | null; authMethod: string | null },
): string {
  const { userId, resumed } = input;
  store.deleteDataByPrefix(STORE_KEY_PREFIXES.browserSession, (value, entryKey) => {
    if (resumed && entryKey === key(resumed)) return false;
    const stale = value as BrowserSession;
    return stale.session_id ? !liveSession(ws, stale.session_id) : isExpired(stale.expires_at);
  });
  const previous = resumed ? store.getData<BrowserSession>(key(resumed)) : undefined;
  const token = previous && previous.user_id === userId ? (resumed as string) : generateId('browser_session');
  store.setData(key(token), {
    user_id: userId,
    session_id: previous && previous.user_id === userId ? previous.session_id : null,
    expires_at: expiresIn(10),
    auth_method: input.authMethod ?? (previous && previous.user_id === userId ? previous.auth_method : null),
  } satisfies BrowserSession);
  return token;
}

/** Link the browser that signed in to the session its code's exchange started. */
export function linkBrowserSession(
  store: Store,
  ws: WorkOSStore,
  input: { token: string; userId: string; sessionId: string },
): void {
  const { token, userId, sessionId } = input;
  const current = store.getData<BrowserSession>(key(token));
  if (!current || current.user_id !== userId) return;
  // A code minted while the browser was signed in can be exchanged after that session ended.
  // The browser stays signed out: only its first sign-in, or a session still live, is linked.
  if (current.session_id && !liveSession(ws, current.session_id)) return;
  store.setData(key(token), { ...current, session_id: sessionId } satisfies BrowserSession);
}

/** The user this browser is still signed in as: its linked session is active and not expired. */
export function browserSessionUser(store: Store, ws: WorkOSStore, token: string | undefined): WorkOSUser | null {
  if (!token) return null;
  const current = store.getData<BrowserSession>(key(token));
  if (!current?.session_id) return null;
  if (!liveSession(ws, current.session_id)) return null;
  return ws.users.get(current.user_id) ?? null;
}

/** How the browser behind `token` signed in, for the code a resumed sign-in mints. */
export function browserSessionAuthMethod(store: Store, token: string): string | null {
  return store.getData<BrowserSession>(key(token))?.auth_method ?? null;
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
