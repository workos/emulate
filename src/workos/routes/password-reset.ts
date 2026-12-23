import {
  type RouteContext,
  notFound,
  parseJsonBody,
  WorkOSApiError,
  type ApiErrorItem,
  type Store,
} from '../../core/index.js';
import type { Context } from 'hono';
import { getWorkOSStore, type WorkOSStore } from '../store.js';
import {
  formatPasswordReset,
  formatUser,
  generateBase62Token,
  hashPassword,
  expiresIn,
  isExpired,
  findUserByEmail,
  requireEmailString,
  revokeSessionsForUser,
} from '../helpers.js';
import { passwordPolicyErrors } from '../password-policy.js';
import { STORE_KEYS, STORE_KEY_PREFIXES, EVENTS } from '../constants.js';
import type { EventBus } from '../event-bus.js';
import type { WorkOSPasswordReset, WorkOSUser } from '../entities.js';
import { publicPath as publicUrlPath } from '../../public-url.js';
import { renderRequestResetPage, renderMessagePage, renderResetPasswordPage } from '../login-page.js';
import { getConnectAuthorizeRequest } from '../connect-authorize-request.js';

/** Production's `PASSWORD_RESET_TOKEN_EXPIRATION_IN_MINUTES` (`userland-password-resetter.ts`). */
export const PASSWORD_RESET_TOKEN_TTL_MINUTES = 15;

/** The hosted page a `password_reset_url` opens, at the root as on the AuthKit domain. */
export const RESET_PASSWORD_PAGE_PATH = '/reset-password';
/**
 * Where links minted before the page moved to {@link RESET_PASSWORD_PAGE_PATH} point: the path of
 * the JSON confirm endpoint, which serves the same page on GET.
 */
export const LEGACY_RESET_PASSWORD_PAGE_PATH = '/user_management/password_reset/confirm';
/**
 * Where the reset page's form posts. Not the JSON confirm endpoint: that one takes an API key,
 * which a browser form has no way to send, and branching it on the content type would make an
 * API route public for any caller who sends a form body.
 */
export const RESET_PASSWORD_FORM_PATH = '/user_management/authorize/password_reset';
/** The page "Reset password" on the hosted password page leads to, named as hosted AuthKit names it. */
export const REQUEST_RESET_PATH = '/user_management/authorize/reset-password';

/** The authorize parameters the reset-password page carries, so the user can get back to the sign-in. */
const SIGN_IN_FIELDS = [
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'client_id',
  // Kept so the way back stays on the hosted flow: without it, an organization_id with an SSO
  // connection sends GET /user_management/authorize to SSO.
  'provider',
  'organization_id',
  'connect_request',
  // Kept so the way back still asks for the form: without a `prompt=login`, a browser that
  // --remember-browser keeps signed in gets a code at once.
  'prompt',
] as const;

/**
 * The notices the sign-in page shows for a `message` query parameter, worded as hosted AuthKit
 * words them so one browser test reads the same text from either. Only these keys are shown: the
 * parameter arrives on the query string, so free text would put an attacker's words on the page.
 */
const SIGN_IN_MESSAGES = new Map([
  ['reset_password_email_sent', 'You\u2019ll receive a password reset email if you have an account.'],
  ['password_updated', 'Your password has been updated. You can now sign in.'],
]);

/** The notice for a sign-in page's `message` parameter, or undefined for anything else. */
export function signInNotice(message: string | null): string | undefined {
  return message ? SIGN_IN_MESSAGES.get(message) : undefined;
}

/** The title the reset-password page uses for a message it shows when there is no sign-in to return to. */
const MESSAGE_TITLES = new Map([
  ['reset_password_email_sent', 'Check your email'],
  ['password_updated', 'Password updated'],
]);

export function passwordResetRoutes(ctx: RouteContext, eventBus: EventBus): void {
  const { app, store } = ctx;
  const ws = getWorkOSStore(store);
  const interactive = () => store.getData<boolean>(STORE_KEYS.interactiveAuth) === true;
  // Read per request: the base is only final once the server is bound.
  const publicPath = (path: string) => publicUrlPath(ctx.baseUrl, path);

  /**
   * Where a reset-password step ends: the sign-in it came from with `message` set, as hosted
   * AuthKit redirects, or, with no sign-in to return to, the reset-password page showing the same
   * notice on its own.
   */
  const finish = (c: Context, signIn: string | undefined, message: string) => {
    if (signIn) {
      const connectRequest = new URL(signIn, ctx.baseUrl).searchParams.get('connect_request');
      if (!connectRequest || getConnectAuthorizeRequest(store, connectRequest)) {
        return c.redirect(`${signIn}&message=${message}`, 302);
      }
    }
    return c.redirect(`${publicPath(REQUEST_RESET_PATH)}?message=${message}`, 302);
  };

  // The hosted reset page, served under --interactive like the login pages.
  const resetPage = (c: Context) => {
    const resetToken = new URL(c.req.url).searchParams.get('token') ?? '';
    const pr = resetToken ? findReset(ws, resetToken) : undefined;
    if (!pr || !ws.users.get(pr.user_id)) return c.html(INVALID_LINK_PAGE, 404);
    if (resetHasExpired(store, pr)) return c.html(EXPIRED_LINK_PAGE, 400);
    return c.html(
      renderResetPasswordPage({ token: resetToken, formAction: publicPath(RESET_PASSWORD_FORM_PATH), email: pr.email }),
    );
  };
  app.get(RESET_PASSWORD_PAGE_PATH, (c) => (interactive() ? resetPage(c) : c.notFound()));
  // Registered before `/password_reset/:id`, which it falls through to otherwise, so without
  // --interactive the path answers as it did. POST here is the JSON API and keeps its API key.
  app.get(LEGACY_RESET_PASSWORD_PAGE_PATH, (c, next) => (interactive() ? resetPage(c) : next()));

  app.post(RESET_PASSWORD_FORM_PATH, async (c) => {
    if (!interactive()) return c.notFound();
    const form = await c.req.parseBody();
    const field = (name: string) => (typeof form[name] === 'string' ? (form[name] as string) : '');
    const resetToken = field('token');
    const pr = findReset(ws, resetToken);
    if (!pr || !ws.users.get(pr.user_id)) return c.html(INVALID_LINK_PAGE, 404);
    if (resetHasExpired(store, pr)) return c.html(EXPIRED_LINK_PAGE, 400);

    const chosen = field('new_password');
    const page = (error: string) =>
      renderResetPasswordPage({
        token: resetToken,
        formAction: publicPath(RESET_PASSWORD_FORM_PATH),
        email: pr.email,
        error,
      });

    if (!chosen) return c.html(page('Enter a new password.'), 400);
    // Checked before the token is spent, so a typo costs the user nothing but a retry.
    if (chosen !== field('password_match')) return c.html(page('Passwords do not match.'), 400);
    // Read before the confirm, which drops it along with the reset.
    const signIn = store.getData<string>(resetSignInKey(pr.id));
    try {
      confirmPasswordReset(ctx, resetToken, chosen, eventBus);
    } catch (error) {
      if (!(error instanceof WorkOSApiError)) throw error;
      const items = error.errors ?? [];
      // A link that no longer works is not retried on the spot: the page says so and offers no form.
      if (error.status === 404) return c.html(INVALID_LINK_PAGE, 404);
      if (items.some((item) => item.code === 'password_reset_token_expired')) return c.html(EXPIRED_LINK_PAGE, 400);
      return c.html(page(items.map((item) => item.message).join(' ') || error.message), 400);
    }
    return finish(c, signIn, 'password_updated');
  });

  app.get(REQUEST_RESET_PATH, (c) => {
    if (!interactive()) return c.notFound();
    const query = new URL(c.req.url).searchParams;
    const message = query.get('message');
    const notice = signInNotice(message);
    if (message && notice) {
      return c.html(
        renderMessagePage({ title: MESSAGE_TITLES.get(message) ?? 'Reset your password', message: notice }),
      );
    }
    const fields = signInFields((name) => query.get(name));
    return c.html(
      renderRequestResetPage({
        emailHint: query.get('login_hint') ?? undefined,
        formAction: publicPath(REQUEST_RESET_PATH),
        hiddenFields: fields,
        backHref: signInHref(publicPath, fields, query.get('login_hint')),
      }),
    );
  });

  app.post(REQUEST_RESET_PATH, async (c) => {
    if (!interactive()) return c.notFound();
    const form = await c.req.parseBody();
    const fields = signInFields((name) => (typeof form[name] === 'string' ? (form[name] as string) : null));
    const email = typeof form.email === 'string' ? form.email.trim() : '';
    if (!email) {
      return c.html(
        renderRequestResetPage({
          formAction: publicPath(REQUEST_RESET_PATH),
          hiddenFields: fields,
          backHref: signInHref(publicPath, fields),
        }),
        400,
      );
    }

    // The same reset the API creates, so `password_reset.created` reaches webhooks as it would
    // for POST /user_management/password_reset. The redirect is the same for an unknown address,
    // as hosted AuthKit's is, so it does not tell a visitor which addresses have accounts.
    const signIn = signInHref(publicPath, fields, email);
    const user = findUserByEmail(ws, email);
    if (user) {
      const pr = createPasswordReset(ctx, user);
      // The reset link carries only the token, so the sign-in to return to after the reset is
      // kept beside it, for as long as the reset lives.
      if (signIn) {
        const prefix = STORE_KEY_PREFIXES.passwordResetSignIn;
        store.deleteDataByPrefix(prefix, (_value, key) => {
          const reset = ws.passwordResets.get(key.slice(prefix.length));
          return !reset || isExpired(reset.expires_at);
        });
        store.setData(resetSignInKey(pr.id), signIn);
      }
    }
    return finish(c, signIn, 'reset_password_email_sent');
  });

  app.get('/user_management/password_reset/:id', (c) => {
    const pr = ws.passwordResets.get(c.req.param('id'));
    if (!pr) throw notFound('Password Reset', c.req.param('id'));
    return c.json(formatPasswordReset(pr));
  });

  app.post('/user_management/password_reset', async (c) => {
    const body = await parseJsonBody(c);
    const email = requireEmailString(body.email);
    if (!email) {
      throw new WorkOSApiError(400, 'email is required', 'invalid_request');
    }

    // Case-insensitively, like every other lookup by email: an account Magic Auth created as
    // 'User@x.test' must not be unresettable by the address the caller actually has.
    const user = findUserByEmail(ws, email);
    if (!user) throw notFound('User', email);

    const pr = createPasswordReset(ctx, user);
    return c.json(formatPasswordReset(pr), 201);
  });

  app.post('/user_management/password_reset/confirm', async (c) => {
    const body = await parseJsonBody(c);
    const token = body.token as string | undefined;
    const newPassword = body.new_password as string | undefined;

    if (!token) {
      throw new WorkOSApiError(400, 'token is required', 'invalid_request');
    }
    if (!newPassword) {
      throw new WorkOSApiError(400, 'new_password is required', 'invalid_request');
    }

    return c.json({ user: confirmPasswordReset(ctx, token, newPassword, eventBus) });
  });
}

function findReset(ws: WorkOSStore, resetToken: string): WorkOSPasswordReset | undefined {
  return resetToken ? ws.passwordResets.all().find((r) => r.password_reset_token === resetToken) : undefined;
}

const resetSignInKey = (id: string) => `${STORE_KEY_PREFIXES.passwordResetSignIn}${id}`;

function resetHasExpired(store: Store, reset: WorkOSPasswordReset): boolean {
  if (!isExpired(reset.expires_at)) return false;
  store.deleteData(resetSignInKey(reset.id));
  return true;
}

function signInFields(read: (name: string) => string | null): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const name of SIGN_IN_FIELDS) {
    const value = read(name);
    if (value) fields[name] = value;
  }
  return fields;
}

/**
 * The email page of the sign-in the reset-password page came from, or undefined when it came
 * from nowhere: without a `redirect_uri` (or the OAuth request standing in for one) the authorize
 * endpoint has nothing to finish. `publicPath` puts the path under the public URL's path.
 */
function signInHref(
  publicPath: (path: string) => string,
  fields: Record<string, string>,
  email?: string | null,
): string | undefined {
  if (!fields.redirect_uri && !fields.connect_request) return undefined;
  const params = new URLSearchParams(fields);
  if (email) params.set('login_hint', email);
  return `${publicPath('/user_management/authorize')}?${params.toString()}`;
}

const INVALID_LINK_PAGE = renderMessagePage({
  title: 'Link not valid',
  message: 'This password reset link is not valid or has already been used. Request a new one.',
});

const EXPIRED_LINK_PAGE = renderMessagePage({
  title: 'Link expired',
  message: 'This password reset link has expired. Request a new one.',
});

/**
 * Issue a password reset for `user`. `POST /user_management/password_reset` and the hosted
 * "Reset password" page both come here, so the record, its link and the
 * `password_reset.created` event (emitted by the collection's insert hook) are the same for both.
 */
export function createPasswordReset(ctx: RouteContext, user: WorkOSUser): WorkOSPasswordReset {
  const ws = getWorkOSStore(ctx.store);
  const token = generateBase62Token();
  // Production keeps one reset token for each user (`setPasswordResetToken` in
  // userland-users-creator-updater.ts), so a new reset replaces the earlier one.
  ws.passwordResets.deleteBy('user_id', user.id);
  return ws.passwordResets.insert({
    object: 'password_reset',
    user_id: user.id,
    email: user.email,
    password_reset_token: token,
    // Production builds this link from the AuthKit domain's `/reset-password` page, or from the
    // password reset URL configured in the dashboard. The emulator has no dashboard setting, so
    // it takes the AuthKit shape on itself — like an invitation's accept_invitation_url — with
    // the token under the `token` query parameter the confirm endpoint documents. Under
    // --interactive a browser opening it gets the hosted reset page.
    password_reset_url: `${ctx.baseUrl}${RESET_PASSWORD_PAGE_PATH}?token=${token}`,
    expires_at: expiresIn(PASSWORD_RESET_TOKEN_TTL_MINUTES),
  });
}

/**
 * Set a new password with a reset token, or throw the `WorkOSApiError` production answers with.
 * `POST /user_management/password_reset/confirm` and the hosted reset page both come here, so the
 * checks, the session revocation and the `password_reset.succeeded` event are the same for both.
 * Returns the user as production serializes it in the confirm response.
 */
function confirmPasswordReset(
  ctx: RouteContext,
  token: string,
  newPassword: string,
  eventBus: EventBus,
): Record<string, unknown> {
  const { store } = ctx;
  const ws = getWorkOSStore(store);

  // Production looks the user up by the token, so a token it has never issued is a 404 for
  // the user, not a 400 for the token.
  const pr = ws.passwordResets.all().find((r) => r.password_reset_token === token);
  if (!pr) {
    throw new WorkOSApiError(
      404,
      `Could not locate user with provided token: '${token}'`,
      'password_reset_token_not_found',
    );
  }

  const user = ws.users.get(pr.user_id);
  if (!user) {
    ws.passwordResets.delete(pr.id);
    throw notFound('User', pr.user_id);
  }

  // An expired token and a password that breaks the policy are reported together, in that
  // order, the way production's resetter collects them before refusing.
  const errors: ApiErrorItem[] = [];
  if (resetHasExpired(store, pr)) {
    errors.push({ code: 'password_reset_token_expired', message: 'The password reset token has expired.' });
  }
  errors.push(...passwordPolicyErrors(store, newPassword, user.email));
  if (errors.length > 0) {
    throw new WorkOSApiError(400, 'Could not reset password.', 'password_reset_error', errors);
  }

  // The response carries the user as production serializes it: the record it looked up by the
  // token, before the reset touched it.
  const userBeforeReset = formatUser(user);

  ws.users.update(user.id, {
    password_hash: hashPassword(newPassword),
    // The link reached the inbox, which is the proof email verification asks for.
    email_verified: true,
  });
  ws.passwordResets.delete(pr.id);
  // The reset is how an account is taken back from whoever else is signed in to it.
  revokeSessionsForUser(ws, user.id);

  // Manual emit: the spec event fires on confirmation, not on a collection insert
  eventBus.emit({ event: EVENTS.passwordResetSucceeded, data: formatPasswordReset(pr) });

  return userBeforeReset;
}
