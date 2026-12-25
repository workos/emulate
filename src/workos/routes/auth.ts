import type { Context } from 'hono';
import { createHash } from 'node:crypto';
import {
  type RouteContext,
  type ApiKeyMap,
  isApiKeyEntryExpired,
  notFound,
  parseOAuthBody,
  WorkOSApiError,
  OauthApiError,
  PlainApiError,
  generateId,
  generateUlid,
} from '../../core/index.js';
import { getWorkOSStore, type WorkOSStore } from '../store.js';
import { permissionsForRoles } from '../role-helpers.js';
import { membershipRoleSlugs } from '../membership-roles.js';
import { tokenFeatureFlags } from './feature-flags.js';
import {
  formatUser,
  formatDeviceAuthorization,
  verifyPassword,
  isExpired,
  findPendingInvitation,
  expiresIn,
  assertAllowedRedirectUri,
  resolveResponseAuthMethod,
  resolveSessionResponseAuthMethod,
  emitAuthenticationEvent,
  generateCode,
  formatAuthChallenge,
  acceptInvitation,
  findUserByEmail,
  isValidEmail,
  requireEmailString,
  emailsMatch,
  activeOrganizationsFor,
  organizationSsoConnections,
  ssoRequiredOrganization,
  startLoginSession,
  issueEmailVerificationCode,
  latestOneTimeCode,
  oneTimeCodeError,
  redeemOneTimeCode,
  touchFactorVerified,
  verifiedAuthFactors,
  verifyOneTimeCode,
  verifyChallengeCode,
  type OneTimeCodeOutcome,
} from '../helpers.js';
import { renderConfiguredJwtTemplate } from '../jwt-template.js';
import type { EventBus } from '../event-bus.js';
import type {
  WorkOSInvitation,
  WorkOSRefreshToken,
  WorkOSSessionSettings,
  WorkOSSSOAuthorization,
  WorkOSUser,
} from '../entities.js';
import { DEFAULT_ACCESS_TOKEN_TTL_SECONDS, STORE_KEYS, STORE_KEY_PREFIXES } from '../constants.js';
import { REQUEST_RESET_PATH, signInNotice } from './password-reset.js';
import { publicPath } from '../../public-url.js';
import {
  browserSessionAuthMethod,
  browserSessionUser,
  linkBrowserSession,
  readBrowserSessionCookie,
  startBrowserSession,
  writeBrowserSessionCookie,
} from '../browser-session.js';
import {
  consumeConnectAuthorizeRequest,
  getConnectAuthorizeRequest,
  type ConnectAuthorizeRequest,
} from '../connect-authorize-request.js';
import {
  renderLoginPage,
  renderDeviceVerifyPage,
  renderOrganizationSelectPage,
  renderPasswordPage,
  renderCodePage,
} from '../login-page.js';

/**
 * Whether `codeVerifier` reproduces `challenge` under `method` (RFC 7636 §4.6). An absent method
 * is `S256`, the only one production accepts; `plain` compares the strings as they are.
 */
function codeVerifierMatches(challenge: string, method: string | null, codeVerifier: string): boolean {
  const derived =
    (method ?? 'S256') === 'S256' ? createHash('sha256').update(codeVerifier).digest('base64url') : codeVerifier;
  return derived === challenge;
}

/**
 * The grants production's `UserlandAuthenticateGuard` lets through without a `client_secret` or
 * a verified PKCE verifier: a refresh token and a device code are credentials of their own.
 */
const INHERENTLY_CREDENTIALED_GRANT_TYPES: ReadonlySet<unknown> = new Set([
  'refresh_token',
  'urn:ietf:params:oauth:grant-type:device_code',
]);

/** lodash's `startCase` for the snake_case names the DTOs use: `pending_authentication_token` → "Pending Authentication Token". */
function startCase(field: string): string {
  return field
    .split('_')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * One body field as production's authenticate DTOs declare it (userland-session-token.dto.ts):
 * `IsStringWithErrorCode` and `IsNotEmptyWithErrorCode` on every field, `IsEmail` on an address,
 * `IsOptional` where it may be left out. `emailFirst` marks the Magic Auth DTO, which lists
 * `IsEmail` ahead of the other two, so a missing address there gets the email error instead;
 * `requiredUnless` is its `ValidateIf`: no check at all once `user_id` names the user.
 */
interface AuthenticateField {
  name: string;
  required?: boolean;
  email?: boolean;
  emailFirst?: boolean;
  requiredUnless?: string;
}

const AUTHENTICATE_BASE_FIELDS: AuthenticateField[] = [
  { name: 'ip_address' },
  { name: 'device_id' },
  { name: 'user_agent' },
  { name: 'client_secret' },
  { name: 'signals_id' },
];

const AUTHENTICATE_GRANT_FIELDS: Record<string, AuthenticateField[]> = {
  authorization_code: [
    { name: 'code', required: true },
    { name: 'invite_token' },
    { name: 'invitation_token' },
    { name: 'code_verifier' },
    { name: 'pending_authentication_token' },
    { name: 'signals_id' },
  ],
  password: [
    { name: 'email', required: true, email: true },
    { name: 'password', required: true },
    { name: 'invite_token' },
    { name: 'invitation_token' },
    { name: 'radar_auth_attempt_id' },
    { name: 'pending_authentication_token' },
    { name: 'signals_id' },
  ],
  // `refresh_token` itself is optional to the DTO; its absence is the grant's own 400.
  refresh_token: [{ name: 'refresh_token' }, { name: 'organization_id' }],
  'urn:workos:oauth:grant-type:organization-selection': [
    { name: 'organization_id', required: true },
    { name: 'pending_authentication_token', required: true },
  ],
  'urn:workos:oauth:grant-type:email-verification:code': [
    { name: 'code', required: true },
    { name: 'pending_authentication_token', required: true },
  ],
  'urn:workos:oauth:grant-type:email-completion': [
    { name: 'email', required: true, email: true },
    { name: 'email_completion_token', required: true },
    { name: 'signals_id' },
  ],
  'urn:workos:oauth:grant-type:magic-auth:code': [
    { name: 'code', required: true },
    { name: 'email', email: true, emailFirst: true, requiredUnless: 'user_id' },
    { name: 'user_id' },
    { name: 'link_authorization_code' },
    { name: 'invite_token' },
    { name: 'invitation_token' },
    { name: 'radar_auth_attempt_id' },
    { name: 'pending_authentication_token' },
  ],
  'urn:workos:oauth:grant-type:mfa-totp': [
    { name: 'code', required: true },
    { name: 'authentication_challenge_id', required: true },
    { name: 'pending_authentication_token', required: true },
  ],
  'urn:workos:oauth:grant-type:radar-email-challenge:code': [
    { name: 'code', required: true },
    { name: 'radar_challenge_id', required: true },
    { name: 'pending_authentication_token', required: true },
  ],
  'urn:workos:oauth:grant-type:radar-sms-challenge:code': [
    { name: 'code', required: true },
    { name: 'verification_id' },
    { name: 'phone_number' },
    { name: 'pending_authentication_token', required: true },
  ],
  'urn:ietf:params:oauth:grant-type:device_code': [{ name: 'device_code', required: true }],
};

/**
 * Production's `ValidationWithErrorCodePipe` over one DTO: every failing field in declaration
 * order, each reported by the first of its constraints to fail, as class-validator orders them.
 * The pipe runs over the base body (grant_type and the optional context fields) and then over
 * the grant's own DTO, so the base failures come back on their own.
 */
function validateAuthenticateFields(body: Record<string, unknown>, fields: AuthenticateField[]): void {
  const errors: Array<{ code: string; message: string }> = [];
  for (const field of fields) {
    if (field.requiredUnless && body[field.requiredUnless]) continue;
    const value = body[field.name];
    const title = startCase(field.name);
    const notEmpty = { code: `${field.name}_string_required`, message: `${title} must be a non-empty string.` };
    const notString = { code: `${field.name}_string_required`, message: `${title} must be a string.` };
    const notEmail = { code: `${field.name}_required`, message: `${title} must be a valid email address.` };
    const required = field.required || field.requiredUnless !== undefined;
    if (value === undefined || value === null) {
      if (required) errors.push(field.emailFirst ? notEmail : notEmpty);
    } else if (typeof value !== 'string') {
      errors.push(field.emailFirst ? notEmail : notString);
    } else if (value === '') {
      errors.push(field.emailFirst ? notEmail : notEmpty);
    } else if (field.email && !isValidEmail(value)) {
      errors.push(notEmail);
    }
  }
  if (errors.length > 0) {
    throw new WorkOSApiError(422, 'Validation failed', 'invalid_request_parameters', errors);
  }
}

/**
 * The step that issued a pending_authentication_token, named as production names it. A token
 * is only good for the grant that finishes the step it was issued for: one handed out with an
 * MFA challenge cannot be spent on the organization-selection grant to skip the second factor.
 */
type PendingAuthReason = 'EmailVerification' | 'MfaChallenge' | 'OrganizationSelection';

interface PendingAuth {
  user_id: string;
  organization_id: string | null;
  auth_method: string;
  reason: PendingAuthReason;
  /** Carried across an MFA challenge so the second factor doesn't drop a pending invitation. */
  invitation_token?: string | null;
  /**
   * The browser an authorization code was minted for under --remember-browser, carried to the
   * organization-selection grant so the session it starts is the one the browser is linked to.
   */
  browser_session?: string | null;
}

/**
 * The reasons each continuation grant accepts, production's table for the steps the emulator
 * issues. Production's email-verification row also admits a profile-linking reason the
 * emulator never mints, so it is not listed here.
 */
const PENDING_AUTH_REASONS_BY_GRANT: Record<string, readonly PendingAuthReason[]> = {
  'urn:workos:oauth:grant-type:email-verification:code': ['EmailVerification'],
  'urn:workos:oauth:grant-type:mfa-totp': ['MfaChallenge'],
  'urn:workos:oauth:grant-type:organization-selection': ['OrganizationSelection'],
};

/**
 * Every grant_type production's public endpoint accepts, in the order its DTO lists them. A
 * request naming anything else — a legacy name without the `:code` suffix included — fails body
 * validation there with a 422 whose message spells this list out, before any grant handler runs.
 * The emulator implements most of these; the ones it does not still parse as valid grants and
 * fail further down, as unsupported rather than unknown.
 */
const PUBLIC_GRANT_TYPES = [
  'authorization_code',
  'password',
  'refresh_token',
  'urn:workos:oauth:grant-type:magic-auth:code',
  'urn:workos:oauth:grant-type:email-verification:code',
  'urn:workos:oauth:grant-type:mfa-totp',
  'urn:workos:oauth:grant-type:organization-selection',
  'urn:workos:oauth:grant-type:radar-email-challenge:code',
  'urn:workos:oauth:grant-type:radar-sms-challenge:code',
  'urn:workos:oauth:grant-type:email-completion',
  'urn:ietf:params:oauth:grant-type:device_code',
] as const;

/**
 * Why the hosted login's code page is sending another code, by the verdict on the one entered:
 * a code that is spent cannot be retried, so the page replaces it rather than leaving a dead end.
 */
const REISSUED_CODE_MESSAGES: Record<Exclude<OneTimeCodeOutcome, 'valid' | 'invalid'>, string> = {
  expired: 'That code has expired. A new one has been sent.',
  previously_used: 'That code was already used. A new one has been sent.',
  too_many_attempts: 'Too many incorrect codes. A new one has been sent.',
};
const REISSUED_CHALLENGE_MESSAGES: Record<Exclude<OneTimeCodeOutcome, 'valid' | 'invalid'>, string> = {
  expired: 'That code has expired. A new challenge has been issued.',
  previously_used: 'That challenge was already verified. A new one has been issued.',
  too_many_attempts: 'Too many incorrect codes. A new challenge has been issued.',
};

/**
 * A password the interactive page has already checked, and how far past it the login has got.
 * Every page that can follow — email verification, the second factor, the organization choice —
 * carries a token for one of these rather than the password itself, so a secret never sits in a
 * hidden field, and a POST that leaves the token out cannot skip a check.
 */
interface InteractiveLogin {
  user_id: string;
  /** The primary method, 'Password': what the session will record. */
  auth_method: string;
  expires_at: string;
  /** The gate cleared last, 'EmailVerification' or 'MFA', which the exchange reports the way the API grant for it would. */
  step_up_method: string | null;
  /** The email_verification whose code the verification page is waiting for, while that gate is open. */
  email_verification_id: string | null;
  /** The authentication_challenge whose code the one-time-code page is waiting for, while that gate is open. */
  challenge_id: string | null;
  /** Whether the second factor has been cleared for this login; the factor stays enrolled, so the record has to say. */
  mfa_verified: boolean;
}

/**
 * The grants whose request schema carries `invitation_token`. Production has nowhere to put one on
 * any other grant, so it is ignored rather than honored there — accepting it everywhere would let
 * a call that works against the emulator silently skip the invitation in production.
 */
const INVITATION_TOKEN_GRANTS = new Set([
  'authorization_code',
  'password',
  'urn:workos:oauth:grant-type:magic-auth:code',
]);

/**
 * How long a retired refresh token keeps replaying after the token it was exchanged for has
 * itself been exchanged.
 *
 * Rotation on its own races: two concurrent requests that both notice an expired access token,
 * or a client retrying after a slow network, would present the same refresh token twice and the
 * second would fail because the first already rotated it. The public docs
 * (https://workos.com/docs/authkit/session-resilience, "The replay grace period") describe the
 * fix: "AuthKit applies a short grace period after a refresh token is exchanged. Within that
 * period, replaying the just-exchanged token returns the same rotated tokens as the first
 * exchange rather than an error. This means concurrent refreshes and network retries converge
 * on one result instead of tearing down the session. The grace period is 30 seconds." And once
 * it elapses: "the old token is terminally invalid. A replay after that point returns an
 * `invalid_grant` error and the session must re-authenticate."
 *
 * Production measures that window from the successor's exchange, not from the presented token's
 * own. A retired token whose successor has never been used is never retired: that is the client
 * whose rotation response was lost, and it may come back at any point in the session's life.
 * Once the successor is itself exchanged — the client has proved it holds the rotation — the old
 * token stays replayable for this long more, to absorb requests that were already in flight when
 * that happened, and is then terminally invalid.
 *
 * The length is the documented 30 seconds. Production reads it from a feature flag
 * (`userland-refresh-token-grace-period-in-milliseconds`, code default 0) rather than a constant,
 * so the public docs are the figure to match, not the monorepo.
 */
const REFRESH_TOKEN_REPLAY_GRACE_MS = 30 * 1000;

/**
 * How many links of a rotation chain a replay walks before giving up. A token further behind
 * than this is retired rather than walked, as in production: the expensive case is a very old
 * token, which is also the adversarial one.
 */
const REFRESH_TOKEN_REPLAY_MAX_CHAIN_DEPTH = 50;

/** Whether a token exchanged at `exchangedAt` was exchanged inside the replay grace period. */
function withinReplayGrace(exchangedAt: string, now = Date.now()): boolean {
  return now - new Date(exchangedAt).getTime() <= REFRESH_TOKEN_REPLAY_GRACE_MS;
}

/**
 * The live token a retired refresh token still replays, or undefined once it is terminally
 * invalid. The rules are production's: nothing to replay when the successor is gone (expired or
 * swept); retired when the successor was itself exchanged more than the grace period ago, or
 * when the live end of the chain is more than REFRESH_TOKEN_REPLAY_MAX_CHAIN_DEPTH links away.
 * Otherwise the token at the end of the chain, so a client several rotations behind converges on
 * the same credentials as one that kept up — an intermediate link has itself been exchanged, and
 * handing it back would move the client backwards onto a spent token.
 */
function replayableRefreshToken(ws: WorkOSStore, retired: WorkOSRefreshToken): WorkOSRefreshToken | undefined {
  if (retired.exchanged_for_id === null) return undefined;
  const successor = ws.refreshTokens.get(retired.exchanged_for_id);
  if (!successor) return undefined;
  if (successor.exchanged_at !== null && !withinReplayGrace(successor.exchanged_at)) return undefined;

  let current = successor;
  let depth = 1;
  while (current.exchanged_for_id !== null) {
    if (depth === REFRESH_TOKEN_REPLAY_MAX_CHAIN_DEPTH) return undefined;
    const next = ws.refreshTokens.get(current.exchanged_for_id);
    if (!next) return undefined;
    current = next;
    depth++;
  }
  return current;
}

/**
 * Whether a retired token can never be replayed again, so its row can go: its successor is gone,
 * or was itself exchanged more than the grace period ago. This is the check replayableRefreshToken
 * makes before it walks the chain, so sweeping on it never removes a link a replay could still
 * reach — anything older in the chain than a swept token has a successor exchanged earlier still.
 */
function replayGraceClosed(ws: WorkOSStore, retired: WorkOSRefreshToken): boolean {
  const successor = retired.exchanged_for_id === null ? undefined : ws.refreshTokens.get(retired.exchanged_for_id);
  return !successor || (successor.exchanged_at !== null && !withinReplayGrace(successor.exchanged_at));
}

interface AuthorizeParams {
  redirectUri: string;
  state: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  loginHint: string | null;
  clientId: string | null;
  /** Which organization the session should be scoped to, when the caller already knows. */
  organizationId: string | null;
  /**
   * The `provider` the authorize request named. Carried by every page so a link back to the
   * authorize endpoint keeps the hosted flow: without it, an `organization_id` with an SSO
   * connection would send the user to SSO instead.
   */
  provider: string | null;
  /** What the interactive password page submitted; null until the form reaches that step. */
  password: string | null;
  /** What a verification page submitted — the emailed or the authenticator code; null until the form reaches such a step. */
  code: string | null;
  /** Proof from an earlier password page that this login is already verified, carried across every page after it. */
  pendingToken: string | null;
  /**
   * The `/oauth2/authorize` request this sign-in is finishing, by token. Set only by the
   * AuthKit-domain OAuth surface, which sends the browser here rather than rendering a sign-in
   * page of its own; the token carries the validated request through every page that follows.
   */
  connectRequest: string | null;
  /**
   * The browser session this request resumed: the browser is still signed in, so the sign-in
   * form and the checks it leads to are skipped, as hosted AuthKit skips them.
   */
  resumedSession?: string | null;
  /**
   * The `prompt` of the request. Each page carries it, as hosted AuthKit keeps it for the whole
   * flow: a link back to the email page then keeps a `login` value, and a signed-in browser does
   * not skip the form through that link.
   */
  prompt?: string | null;
}

export function authRoutes(ctx: RouteContext): void {
  const { app, store, jwt } = ctx;
  const ws = getWorkOSStore(store);
  const authorizePath = () => publicPath(ctx.baseUrl, '/user_management/authorize');

  /**
   * The authorize parameters a page carries through its form, so the POST that follows finishes
   * the request the GET started. `email` and `organization_id` are added by the pages that know
   * them.
   */
  function carriedFields(params: AuthorizeParams): Record<string, string> {
    const fields: Record<string, string> = { redirect_uri: params.redirectUri };
    if (params.state) fields.state = params.state;
    if (params.codeChallenge) fields.code_challenge = params.codeChallenge;
    if (params.codeChallengeMethod) fields.code_challenge_method = params.codeChallengeMethod;
    if (params.clientId) fields.client_id = params.clientId;
    if (params.provider) fields.provider = params.provider;
    if (params.connectRequest) fields.connect_request = params.connectRequest;
    if (params.prompt) fields.prompt = params.prompt;
    return fields;
  }

  /**
   * The validated `/oauth2/authorize` request behind a `connect_request` token. It is the source of
   * truth for everything it holds: a POST cannot substitute a different redirect_uri, client or
   * challenge for the ones that request was validated with, so the checks made there hold on every
   * page that follows.
   */
  function loadConnectRequest(token: string): ConnectAuthorizeRequest {
    const request = getConnectAuthorizeRequest(store, token);
    if (request) return request;
    throw new OauthApiError(400, 'invalid_request', 'The authorization request has expired or is invalid.');
  }

  function resolveAndRedirect(c: any, params: AuthorizeParams) {
    const {
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      loginHint,
      clientId,
      organizationId,
      password,
      code,
      pendingToken,
    } = params;

    assertAllowedRedirectUri(redirectUri, store);

    // The policy step production applies once the email is known: an organization that requires
    // SSO takes the sign-in to its IdP, here /sso/authorize, with what the callback and the
    // exchange need. It runs before the user is looked up, because a domain policy governs
    // addresses with no account yet, and before any password page, which an SSO-only
    // organization never shows. Without a login_hint the email is the first user's, the one the
    // headless flow signs in. A `connect_request` stays here: its code is redeemed at
    // /oauth2/token, which an SSO code is not.
    const policyEmail = loginHint ?? ws.users.all()[0]?.email;
    const ssoOrganizationId =
      policyEmail && !params.connectRequest ? ssoRequiredOrganization(ws, policyEmail, organizationId) : null;
    if (ssoOrganizationId) {
      const sso = new URLSearchParams({ organization: ssoOrganizationId, redirect_uri: redirectUri });
      sso.set('login_hint', policyEmail as string);
      if (clientId) sso.set('client_id', clientId);
      if (state) sso.set('state', state);
      if (codeChallenge) sso.set('code_challenge', codeChallenge);
      if (codeChallengeMethod) sso.set('code_challenge_method', codeChallengeMethod);
      return c.redirect(`${publicPath(ctx.baseUrl, '/sso/authorize')}?${sso.toString()}`);
    }

    let user;
    if (loginHint) {
      // Case-insensitively, like every other lookup by email: Magic Auth stores the case it was
      // handed, so an account created as 'User@x.test' has to be reachable as 'user@x.test'.
      user = findUserByEmail(ws, loginHint);
      if (!user) {
        const redirect = new URL(redirectUri);
        redirect.searchParams.set('error', 'user_not_found');
        if (state) redirect.searchParams.set('state', state);
        return c.redirect(redirect.toString());
      }
    } else {
      const users = ws.users.all();
      user = users[0];
    }

    if (!user) {
      const redirect = new URL(redirectUri);
      redirect.searchParams.set('error', 'no_users');
      if (state) redirect.searchParams.set('state', state);
      return c.redirect(redirect.toString());
    }

    // A caller-supplied organization only means anything if the user is actually in it. Minting
    // a code for one they are not a member of would put that org_id on the token with no role or
    // permissions behind it, which is a session no membership justifies and, for anything
    // authorizing on org_id, the wrong tenant entirely.
    if (organizationId && !activeOrganizationsFor(ws, user.id).some((o) => o.id === organizationId)) {
      throw new WorkOSApiError(
        400,
        `User is not an active member of organization ${organizationId}`,
        'invalid_request',
      );
    }

    const interactive = store.getData<boolean>(STORE_KEYS.interactiveAuth);

    // The password step. Hosted AuthKit asks for the password straight after the email, before
    // any organization question, and that order is kept here. Opt-in, because the one-step email
    // page is what every existing browser suite was written against. Every account is asked, also
    // one without a password, because hosted AuthKit does not reveal whether an account has one:
    // no password matches such an account, and it fails as a wrong password does. Its way in is a
    // password reset or another method, as in production.
    //
    // A verified login is remembered under a short-lived token rather than re-sent, so no later
    // page carries the password, and a POST that arrives without a valid token lands back on the
    // password page instead of skipping it. The same token carries the login through the gates
    // the `password` grant puts between a correct password and a session — an unverified
    // mailbox, then an enrolled second factor — so the browser flow cannot sign in an account
    // the API would have stopped.
    let login: InteractiveLogin | null = null;
    // The token `login` is stored under, once a page after the password has needed one.
    let loginToken: string | null = null;
    /**
     * Drop the challenge an expired login's second-factor gate was waiting on: only that login
     * could have redeemed it, and otherwise every abandoned gated login would keep one for the
     * emulator's lifetime after its token went. The email code is not the login's to drop: it
     * is the user's one current code, replaced whenever another is issued, and a newer login
     * may be waiting on the very record an older login sent.
     */
    const releaseGate = (stale: InteractiveLogin) => {
      if (stale.challenge_id) ws.authChallenges.delete(stale.challenge_id);
    };
    /**
     * Persist `login` under its token for the page about to be served, minting the token the
     * first time. A page that is never submitted leaves its token behind, and nothing would
     * present it again to trip the expiry check, so expired entries are swept at each mint, each
     * with the gate record it references: the store holds at most the logins from the last ten
     * minutes rather than one per abandoned login.
     */
    const carryLogin = (): string => {
      if (!loginToken) {
        store.deleteDataByPrefix(STORE_KEY_PREFIXES.interactiveLogin, (v) => {
          const stale = v as InteractiveLogin;
          if (!isExpired(stale.expires_at)) return false;
          releaseGate(stale);
          return true;
        });
        loginToken = generateId('pending');
      }
      store.setData(`${STORE_KEY_PREFIXES.interactiveLogin}${loginToken}`, login);
      return loginToken;
    };

    if (interactive && !params.resumedSession && store.getData<boolean>(STORE_KEYS.interactivePassword)) {
      const key = pendingToken ? `${STORE_KEY_PREFIXES.interactiveLogin}${pendingToken}` : null;
      let verified = key ? store.getData<InteractiveLogin>(key) : undefined;
      if (key && verified && isExpired(verified.expires_at)) {
        // Nothing will ever redeem an expired token, so drop it, and the record its gate was
        // waiting on, rather than leave them behind.
        releaseGate(verified);
        store.deleteData(key);
        verified = undefined;
      }

      const fields = carriedFields(params);
      if (organizationId) fields.organization_id = organizationId;
      // Back to the email page with the same authorize parameters, minus the address itself:
      // "a different account" means a different email.
      const backHref = `${authorizePath()}?${new URLSearchParams(fields).toString()}`;
      // The same authorize parameters plus the address as a `login_hint`, as the authorize
      // endpoint takes it, so the reset-password page can pre-fill it and lead back here.
      // Under the public URL's path, like every link of the reset pages.
      const resetHref = `${publicPath(ctx.baseUrl, REQUEST_RESET_PATH)}?${new URLSearchParams({ ...fields, login_hint: user.email }).toString()}`;
      /**
       * The failure the matching API grant records, so a webhook consumer sees a browser login
       * fail the way an API one does. The page is then re-rendered rather than the callback
       * reached: a mistyped secret is something the user retries, not an outcome the app acts on.
       */
      const failStep = (method: string, { code, message }: { code: string; message: string }) =>
        emitAuthenticationEvent({
          eventBus: store.getData<EventBus>(STORE_KEYS.eventBus),
          method,
          status: 'failed',
          userId: user.id,
          email: user.email,
          ipAddress: c.req.header('x-forwarded-for') ?? null,
          userAgent: c.req.header('user-agent') ?? null,
          // Copied out, as the grants' failAuth does: the error may be a WorkOSApiError, whose
          // `message` is the non-enumerable one every Error carries and would not serialize.
          error: { code, message },
        });

      if (verified && verified.user_id === user.id) {
        login = verified;
        loginToken = pendingToken;
      } else {
        const page = (error?: string) =>
          renderPasswordPage({
            email: user.email,
            formAction: authorizePath(),
            hiddenFields: { ...fields, email: user.email },
            backHref,
            resetHref,
            error,
          });

        if (password === null) return c.html(page());

        if (!user.password_hash || !verifyPassword(password, user.password_hash)) {
          failStep('Password', { code: 'invalid_credentials', message: `Invalid credentials for '${user.email}'.` });
          return c.html(page('Incorrect password. Try again.'), 401);
        }
        login = {
          user_id: user.id,
          auth_method: 'Password',
          expires_at: expiresIn(10),
          step_up_method: null,
          email_verification_id: null,
          challenge_id: null,
          mfa_verified: false,
        };
      }

      // The gates, in the order hosted AuthKit shows them and the `password` grant checks them:
      // the unverified mailbox first, since challenging a second factor for an account whose
      // first contact detail is unproven would hand out a challenge production never issues.
      // Each is a page that carries the token, so a POST that skips one — an organization
      // choice, say — lands back on the gate it skipped. A code is spent on the gate it clears.
      let unspentCode = code;
      const codePage = (options: { title: string; lead: string; error?: string }) =>
        c.html(
          renderCodePage({
            ...options,
            email: user.email,
            formAction: authorizePath(),
            hiddenFields: { ...fields, email: user.email, pending_authentication_token: carryLogin() },
            backHref,
          }),
          options.error ? 401 : 200,
        );

      if (!user.email_verified) {
        const verificationPage = (error?: string) =>
          codePage({ title: 'Verify your email', lead: 'Enter the code we sent to', error });
        if (login.email_verification_id === null) {
          // The page's first showing sends this login its own code, retiring any earlier one the
          // way hosted AuthKit's email does; the record's creation is what delivers it.
          login.email_verification_id = issueEmailVerificationCode(ws, user).id;
          return verificationPage();
        }
        // The code compared is the user's latest, as at the grant and the confirm endpoint: one
        // sent since this page sent its own — by email_verification/send, or by another login's
        // gate — has retired the page's, exactly as it retires an API login's.
        // Only a code sent to the user's current address counts: a code proves the inbox it was
        // sent to, so one issued before the address changed verifies nothing, as at the grant and
        // the confirm endpoint.
        let latest = latestOneTimeCode(
          ws.emailVerifications.findBy('user_id', user.id).filter((v) => emailsMatch(v.email, user.email)),
        );
        let error: string | undefined;
        if (latest && unspentCode !== null) {
          // The email-verification grant's verdict on the code, and its failure on the event:
          // a miss counts against the code, and a code that is spent — expired, locked after
          // three misses, or already redeemed — is replaced, since this page can send another.
          const outcome = verifyOneTimeCode(ws.emailVerifications, latest, unspentCode);
          if (outcome === 'invalid') {
            failStep('EmailVerification', oneTimeCodeError(outcome, user.email));
            return verificationPage('Incorrect code. Try again.');
          }
          if (outcome !== 'valid') {
            failStep('EmailVerification', oneTimeCodeError(outcome, user.email));
            error = REISSUED_CODE_MESSAGES[outcome];
            latest = undefined;
          }
        } else if (latest && (latest.verified_at !== null || isExpired(latest.expires_at))) {
          // Nothing could be entered against a code already spent: send another.
          latest = undefined;
        }
        if (!latest) {
          login.email_verification_id = issueEmailVerificationCode(ws, user).id;
          return verificationPage(error);
        }
        if (unspentCode === null) return verificationPage();
        // What the email-verification grant does with a good code, short of the session it would
        // issue: the mailbox is proven for good, not only for this login, and the code is
        // redeemed rather than dropped, so a replay of it at the grant reads as previously used.
        redeemOneTimeCode(ws.emailVerifications, latest);
        ws.users.update(user.id, { email_verified: true });
        login.email_verification_id = null;
        login.step_up_method = 'EmailVerification';
        unspentCode = null;
      }

      // The factors the `password` grant would challenge: verified ones, as production counts them.
      const factors = verifiedAuthFactors(ws, user.id);
      if (factors.length > 0 && !login.mfa_verified) {
        const challengePage = (error?: string) =>
          codePage({
            title: 'Enter your one-time code',
            lead: 'Enter the code from the authenticator enrolled for',
            error,
          });
        let pending = login.challenge_id ? ws.authChallenges.get(login.challenge_id) : undefined;
        let error: string | undefined;
        if (pending && unspentCode !== null) {
          // The mfa-totp grant's verdict and failure, with a spent challenge — expired, or
          // locked after three misses — replaced by a fresh one, as this page can issue it.
          const outcome = verifyChallengeCode(ws, pending, unspentCode);
          if (outcome === 'invalid') {
            failStep('MFA', oneTimeCodeError(outcome, pending.id));
            return challengePage('Incorrect code. Try again.');
          }
          if (outcome !== 'valid') {
            failStep('MFA', oneTimeCodeError(outcome, pending.id));
            ws.authChallenges.delete(pending.id);
            pending = undefined;
            error = REISSUED_CHALLENGE_MESSAGES[outcome];
          }
        } else if (pending && isExpired(pending.expires_at)) {
          ws.authChallenges.delete(pending.id);
          pending = undefined;
        }
        if (!pending) {
          // The challenge the `password` grant's mfa_challenge step creates, for the same factor.
          // Its code is delivered nowhere, as a TOTP code is not; a test reads it from the stored
          // challenge, as it does to finish the mfa-totp grant.
          pending = ws.authChallenges.insert({
            object: 'authentication_challenge',
            user_id: user.id,
            factor_id: factors[0].id,
            expires_at: expiresIn(10),
            code: generateCode(),
            attempts: 0,
            verified_at: null,
          });
          login.challenge_id = pending.id;
          return challengePage(error);
        }
        if (unspentCode === null) return challengePage();
        touchFactorVerified(ws, pending.factor_id);
        ws.authChallenges.delete(pending.id);
        login.challenge_id = null;
        login.mfa_verified = true;
        login.step_up_method = 'MFA';
      }
    }

    // Hosted AuthKit asks which organization here, before it mints anything, so the client's
    // exchange always succeeds. Resolving it at the exchange instead would answer a browser
    // client with organization_selection_required, which it cannot act on mid-callback.
    // Interactive only: a headless caller drives the documented API and handles that response
    // itself, and this is the one mode that can put a page in front of a human.
    //
    // --skip-organization-selection is for a client that does handle that response, as one that
    // sends people straight to a social provider must: the code carries no organization and the
    // exchange asks, as it does for a headless caller. Not for a /oauth2/authorize sign-in: its
    // code is redeemed at /oauth2/token, which has no selection step and would start a session
    // scoped to no organization.
    const skipSelection =
      !!store.getData<boolean>(STORE_KEYS.interactiveSkipOrganizationSelection) && !params.connectRequest;
    if (!organizationId && interactive && !skipSelection) {
      const selectable = activeOrganizationsFor(ws, user.id);
      if (selectable.length > 1) {
        const hiddenFields: Record<string, string> = { ...carriedFields(params), email: user.email };
        // The verified login rides along under its token, so an organization POST that leaves
        // it out cannot skip the checks that got here.
        if (login) hiddenFields.pending_authentication_token = carryLogin();
        // A resumed sign-in stays resumed: the POST checks this against the browser's cookie.
        if (params.resumedSession) hiddenFields.resumed_session = params.resumedSession;

        return c.html(
          renderOrganizationSelectPage({
            email: user.email,
            organizations: selectable,
            formAction: authorizePath(),
            hiddenFields,
          }),
        );
      }
    }

    const connectRequest = params.connectRequest ? consumeConnectAuthorizeRequest(store, params.connectRequest) : null;
    if (params.connectRequest && !connectRequest) {
      throw new OauthApiError(400, 'invalid_request', 'The authorization request has expired or is invalid.');
    }
    // Under --remember-browser, a browser that signs in on the hosted page stays signed in, as
    // hosted AuthKit keeps it: the cookie set with this code lets the next authorize request skip
    // the form. Not for a /oauth2/authorize sign-in: its code is redeemed at /oauth2/token, which
    // links no browser session, so a cookie set here would only replace the browser's linked one.
    // One expiry for the code and the browser's record of it, so the record can be linked for as
    // long as the code can be exchanged.
    const codeExpiresAt = expiresIn(10);
    const browserSession =
      interactive && !params.connectRequest && store.getData<boolean>(STORE_KEYS.interactiveRememberBrowser)
        ? startBrowserSession(store, ws, {
            userId: user.id,
            resumed: params.resumedSession ?? null,
            authMethod: login?.auth_method ?? null,
            expiresAt: codeExpiresAt,
          })
        : null;
    const authCode = ws.authCodes.insert({
      user_id: user.id,
      organization_id: organizationId,
      code: generateId('auth_code'),
      redirect_uri: redirectUri,
      expires_at: codeExpiresAt,
      code_challenge: codeChallenge ?? null,
      code_challenge_method: codeChallengeMethod ?? null,
      client_id: clientId,
      // What makes this code redeemable at /oauth2/token instead of here.
      connect: connectRequest
        ? { scope: connectRequest.scope, resource: connectRequest.resource, nonce: connectRequest.nonce }
        : undefined,
      auth_method:
        login?.auth_method ?? (params.resumedSession ? browserSessionAuthMethod(store, params.resumedSession) : null),
      step_up_method: login?.step_up_method ?? null,
      browser_session: browserSession,
    });
    // One code per verified login: the token is spent once it has minted something. Deleted
    // rather than overwritten, so a long-lived emulator does not keep one entry per login.
    if (loginToken) store.deleteData(`${STORE_KEY_PREFIXES.interactiveLogin}${loginToken}`);

    const redirect = new URL(redirectUri);
    redirect.searchParams.set('code', authCode.code);
    if (state) redirect.searchParams.set('state', state);
    if (browserSession) writeBrowserSessionCookie(c, browserSession, ctx.baseUrl);
    return c.redirect(redirect.toString());
  }

  /**
   * The browser session an organization page's POST resumes: only the token of the browser's own
   * cookie, still signed in as the user the form names, so a copied field resumes nothing.
   */
  function resumedFromForm(c: Context, form: Record<string, unknown>): string | null {
    const claimed = typeof form.resumed_session === 'string' ? form.resumed_session : null;
    if (!claimed || claimed !== readBrowserSessionCookie(c)) return null;
    const signedIn = browserSessionUser(store, ws, claimed);
    return signedIn && typeof form.email === 'string' && emailsMatch(form.email, signedIn.email) ? claimed : null;
  }

  app.get('/user_management/authorize', (c) => {
    const url = new URL(c.req.url);
    // A request that /oauth2/authorize has already validated supplies its own parameters, and
    // the query cannot override them.
    const connectToken = url.searchParams.get('connect_request');
    const connect = connectToken ? loadConnectRequest(connectToken) : null;
    const redirectUri = connect ? connect.redirect_uri : url.searchParams.get('redirect_uri');
    const state = connect ? connect.state : url.searchParams.get('state');
    const codeChallenge = connect ? connect.code_challenge : url.searchParams.get('code_challenge');
    const codeChallengeMethod = connect ? connect.code_challenge_method : url.searchParams.get('code_challenge_method');
    const loginHint = url.searchParams.get('login_hint');
    const clientId = connect ? connect.client_id : url.searchParams.get('client_id');
    const organizationId = url.searchParams.get('organization_id');
    const provider = url.searchParams.get('provider');

    if (!redirectUri) {
      throw new WorkOSApiError(400, 'redirect_uri is required', 'invalid_request');
    }

    // Checked before the interactive branch, which renders the redirect_uri into a hidden field
    // and defers every check to the POST. A host the emulator will not redirect to should fail
    // here, not after someone has filled the form in.
    assertAllowedRedirectUri(redirectUri, store);

    // Production's selectors are exclusive — `provider`, `connection_id` or `organization_id` —
    // and the two ids "initiate SSO": the person goes to that connection's IdP, not to the hosted
    // sign-in. The emulator's stand-in for the IdP is /sso/authorize, which already resolves both
    // selectors and mints a code the exchange redeems as an SSO login, so a request naming one is
    // handed there with what the callback and the exchange need. A `provider` keeps the request
    // here: with `provider=authkit`, an `organization_id` pre-selects the organization on the
    // hosted flow rather than naming a connection. So does an organization holding no SSO
    // connection, where production would refuse to initiate SSO: the hosted flow honoured
    // `organization_id` as a pre-selection before the selectors were routed, and suites written
    // against that keep working.
    if (!connect && !provider) {
      const connectionId = url.searchParams.get('connection_id');
      const selector: Record<string, string> | null = connectionId
        ? { connection: connectionId }
        : organizationId && organizationSsoConnections(ws, organizationId).length > 0
          ? { organization: organizationId }
          : null;
      if (selector) {
        const sso = new URLSearchParams(selector);
        // /sso/authorize requires client_id, as production requires it here; the SDKs always send it.
        const carried = ['client_id', 'redirect_uri', 'state', 'login_hint', 'code_challenge', 'code_challenge_method'];
        for (const key of carried) {
          const value = url.searchParams.get(key);
          if (value) sso.set(key, value);
        }
        return c.redirect(`${publicPath(ctx.baseUrl, '/sso/authorize')}?${sso.toString()}`);
      }
    }

    const interactive = store.getData<boolean>(STORE_KEYS.interactiveAuth);
    if (interactive) {
      // A browser still signed in gets its code without the form, as hosted AuthKit does. The code
      // is for the user the browser signed in as: hosted AuthKit does not read `login_hint` before
      // it resumes, so a hint for another user changes nothing. A request from /oauth2/authorize
      // keeps its consent flow.
      const resumedSession =
        connect || !store.getData<boolean>(STORE_KEYS.interactiveRememberBrowser)
          ? undefined
          : readBrowserSessionCookie(c);
      const signedIn = browserSessionUser(store, ws, resumedSession);
      // `prompt` is a list with spaces between its values. A `login` value asks the user to sign
      // in again, so hosted AuthKit shows its form. No other value, and no `screen_hint`, stops a
      // resume there: the hosted sign-up page returns the code from a signed-in browser too.
      const prompt = url.searchParams.get('prompt');
      const promptsLogin = (prompt ?? '').split(/\s+/).includes('login');
      if (
        signedIn &&
        !promptsLogin &&
        (!organizationId || activeOrganizationsFor(ws, signedIn.id).some((o) => o.id === organizationId))
      ) {
        return resolveAndRedirect(c, {
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          loginHint: signedIn.email,
          clientId,
          organizationId,
          provider,
          password: null,
          code: null,
          pendingToken: null,
          connectRequest: null,
          resumedSession,
          prompt,
        });
      }

      const hiddenFields: Record<string, string> = { redirect_uri: redirectUri };
      if (state) hiddenFields.state = state;
      if (codeChallenge) hiddenFields.code_challenge = codeChallenge;
      if (codeChallengeMethod) hiddenFields.code_challenge_method = codeChallengeMethod;
      if (clientId) hiddenFields.client_id = clientId;
      if (provider) hiddenFields.provider = provider;
      // Carried through the login page so a caller that already knows the organization skips
      // the selection page after the POST, rather than losing the GET's pre-selection here.
      if (organizationId) hiddenFields.organization_id = organizationId;
      if (connectToken) hiddenFields.connect_request = connectToken;
      // Carried through each page that follows, so a link back here still asks for the form.
      if (prompt) hiddenFields.prompt = prompt;

      return c.html(
        renderLoginPage({
          title: 'Sign In',
          subtitle: 'Enter your email to sign in to your account.',
          emailHint: loginHint ?? undefined,
          formAction: authorizePath(),
          hiddenFields,
          // The notice the reset-password pages send the user back here with. Only known keys.
          notice: signInNotice(url.searchParams.get('message')),
          // Every user the emulator holds, seeded or created through the API since; the page
          // sorts them. Behind --interactive, and the same list is already readable from
          // GET /user_management/users, so this discloses nothing it did not already hand out.
          // Left off under --hide-accounts, which serves the email field alone as hosted AuthKit does.
          users: store.getData<boolean>(STORE_KEYS.interactiveHideAccounts)
            ? undefined
            : ws.users.all().map((u) => ({ email: u.email, name: u.name })),
        }),
      );
    }

    return resolveAndRedirect(c, {
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      loginHint,
      clientId,
      organizationId,
      provider,
      password: null,
      code: null,
      pendingToken: null,
      connectRequest: connectToken,
    });
  });

  app.post('/user_management/authorize', async (c) => {
    const form = await c.req.parseBody();
    const connectToken = typeof form.connect_request === 'string' && form.connect_request ? form.connect_request : null;
    const connect = connectToken ? loadConnectRequest(connectToken) : null;
    const redirectUri = connect ? connect.redirect_uri : (form.redirect_uri as string);
    if (!redirectUri) {
      throw new WorkOSApiError(400, 'redirect_uri is required', 'invalid_request');
    }

    return resolveAndRedirect(c, {
      redirectUri,
      state: connect ? connect.state : ((form.state as string) ?? null),
      codeChallenge: connect ? connect.code_challenge : ((form.code_challenge as string) ?? null),
      codeChallengeMethod: connect ? connect.code_challenge_method : ((form.code_challenge_method as string) ?? null),
      loginHint: (form.email as string) ?? null,
      clientId: connect ? connect.client_id : ((form.client_id as string) ?? null),
      organizationId: (form.organization_id as string) ?? null,
      provider: typeof form.provider === 'string' && form.provider ? form.provider : null,
      // A string, even an empty one, is an attempt; absent means the form has not asked yet.
      password: typeof form.password === 'string' ? form.password : null,
      code: typeof form.code === 'string' ? form.code : null,
      pendingToken: (form.pending_authentication_token as string) ?? null,
      connectRequest: connectToken,
      resumedSession: resumedFromForm(c, form),
      prompt: typeof form.prompt === 'string' && form.prompt ? form.prompt : null,
    });
  });

  // Device verification page. The emulator auto-approves device authorization with the first
  // seeded user, so this is a confirmation page rather than a user_code entry form. It exists so
  // the resolvable verification_uri returned by the authorize endpoint does not 404 in a browser.
  app.get('/user_management/authorize/device/verify', (c) => {
    return c.html(
      renderDeviceVerifyPage({
        title: 'Device approved',
        message:
          'WorkOS Emulate auto-approves device authorization with the first seeded user, so polling /user_management/authenticate will succeed immediately.',
      }),
    );
  });

  // Device authorization endpoint
  app.post('/user_management/authorize/device', async (c) => {
    const body = await parseOAuthBody(c);
    const clientId = body.client_id as string;
    if (!clientId) {
      throw new WorkOSApiError(400, 'client_id is required', 'invalid_request');
    }

    // Auto-approve with first user for emulator convenience
    const users = ws.users.all();
    const user = users[0] ?? null;

    const deviceAuth = ws.deviceAuthorizations.insert({
      device_code: generateId('dev_code'),
      user_code: Math.random().toString(36).slice(2, 10).toUpperCase(),
      user_id: user?.id ?? null,
      client_id: clientId,
      expires_at: expiresIn(15),
      interval: 5,
    });

    return c.json(formatDeviceAuthorization(deviceAuth, ctx.baseUrl));
  });

  // AuthKit SDK uses /x/authkit/users/authenticate for the same flow
  const authenticateHandler = async (c: any) => {
    // Production's /user_management/authenticate accepts both JSON and
    // application/x-www-form-urlencoded on every grant (Nest's default urlencoded parser is
    // active, and the edge proxy documents both media types for this path) -- not just
    // device_code, despite the docs only showing form-encoded for that grant. RFC 6749 §3.2
    // requires the form encoding. parseOAuthBody dispatches on Content-Type and returns the
    // same Record<string, unknown> the grant handlers index into, so every grant parses
    // identically to production.
    const body = await parseOAuthBody(c);
    const grantType = body.grant_type as string | undefined;
    const clientId = body.client_id as string | undefined;

    // Production runs its guards before the body is validated or any grant reads it, in this
    // order (USERLAND_AUTHENTICATE_GUARDS): the client id, PKCE, the client secret, and then the
    // verdict on whether the request carried a credential at all. Hosted AuthKit's own
    // `/x/authkit/users/authenticate` is guarded by its session bearer instead, which the emulator
    // does not model, so the alias keeps answering without client credentials. PKCE is not a
    // client credential, though: it binds the code to the client that asked for it, so the alias
    // is held to it as well.
    const isAuthkitAlias = c.req.path.startsWith('/x/authkit/');

    // UserlandClientIdGuard. The emulator has one environment, so any id in the `client_`
    // form names it; production resolves the id to an application and fails one it cannot.
    if (!isAuthkitAlias) {
      if (!clientId) {
        throw new OauthApiError(400, 'invalid_request', 'Missing required parameter: client_id.');
      }
      if (typeof clientId !== 'string' || !clientId.startsWith('client_')) {
        throw new OauthApiError(400, 'invalid_client', 'Invalid client id.');
      }
    }

    // UserlandPkceGuard: a code minted against a challenge is redeemable only with the
    // verifier that reproduces it, and a verifier offered for a code without a challenge —
    // an unknown code included — is refused the same way. Either failure is the guard's, so
    // it consumes nothing and records no authentication event.
    let isPkceVerified = false;
    if (grantType === 'authorization_code' && typeof body.code === 'string' && body.code) {
      const codeVerifier = body.code_verifier;
      const bound = ws.authCodes.findOneBy('code', body.code) ?? ws.ssoAuthorizations.findOneBy('code', body.code);
      if (bound?.code_challenge) {
        if (
          typeof codeVerifier !== 'string' ||
          !codeVerifier ||
          !codeVerifierMatches(bound.code_challenge, bound.code_challenge_method, codeVerifier)
        ) {
          throw new OauthApiError(400, 'invalid_grant', 'Invalid code verifier.');
        }
        isPkceVerified = true;
      } else if (codeVerifier) {
        throw new OauthApiError(400, 'invalid_grant', 'Invalid code verifier.');
      }
    }

    if (!isAuthkitAlias) {
      // UserlandClientSecretGuard: a secret, when sent, is an API key of the environment —
      // `keysService.findActiveByToken` there, the bearer allow-list here, expiry included. An
      // own-property lookup, because the map is a plain object: `"constructor"` would otherwise
      // find Object.prototype's and pass as a live key.
      const clientSecret = body.client_secret;
      let usedClientSecret = false;
      if (clientSecret) {
        const apiKeys = store.getData<ApiKeyMap>(STORE_KEYS.apiKeyMap) ?? {};
        const apiKey =
          typeof clientSecret === 'string' && Object.hasOwn(apiKeys, clientSecret) ? apiKeys[clientSecret] : undefined;
        if (!apiKey || isApiKeyEntryExpired(apiKey)) {
          throw new OauthApiError(400, 'invalid_client', 'Invalid client secret.');
        }
        usedClientSecret = true;
      }

      // UserlandAuthenticateGuard: something has to have credentialed the request. A missing
      // secret reports as an invalid one, as production words it.
      if (!usedClientSecret && !isPkceVerified && !INHERENTLY_CREDENTIALED_GRANT_TYPES.has(grantType)) {
        throw new OauthApiError(400, 'invalid_client', 'Invalid client secret.');
      }
    }

    // Every malformed-request failure on this endpoint is OAuth-shaped, and not by inference:
    // the spec's authenticate 400 lists `invalid_request` among its {error, error_description}
    // variants and nowhere among its {code, message} ones. So the shape here is decided by the
    // *failure*, not only by the grant — a grant whose credential failures are plain
    // (`password`, Magic Auth) still reports a missing parameter OAuth-style.
    // Then the body, as production's ValidationWithErrorCodePipe reports it: 422 with one entry per
    // failing field. grant_type is IsNotEmpty then IsIn, so an absent or empty one is a missing
    // string and any other value outside the list reports the list.
    if (grantType === undefined || grantType === null || grantType === '') {
      throw new WorkOSApiError(422, 'Validation failed', 'invalid_request_parameters', [
        { code: 'grant_type_string_required', message: 'Grant Type must be a non-empty string.' },
      ]);
    }
    // A grant_type production does not list fails its body validation before anything else
    // runs — before an invitation_token is looked at, before a grant handler could consume a
    // code: a 422 whose single error names the field and spells out the list. The body is
    // production's exactly, down to the message class-validator's IsIn composes. Legacy names
    // without the `:code` suffix land here too, since production dropped them.
    if (!(PUBLIC_GRANT_TYPES as readonly string[]).includes(grantType)) {
      throw new WorkOSApiError(422, 'Validation failed', 'invalid_request_parameters', [
        {
          code: 'grant_type_required',
          message: `grant_type must be one of the following values: ${PUBLIC_GRANT_TYPES.join(', ')}`,
        },
      ]);
    }
    // The base DTO's optional context fields, then the grant's own DTO.
    validateAuthenticateFields(body, AUTHENTICATE_BASE_FIELDS);
    validateAuthenticateFields(body, AUTHENTICATE_GRANT_FIELDS[grantType] ?? []);

    const requestIp = c.req.header('x-forwarded-for') ?? null;
    const requestUserAgent = c.req.header('user-agent') ?? null;

    /** Resolve an invitation token, rejecting one that is unknown, expired or already used. */
    const resolveInvitation = (token: string): WorkOSInvitation => {
      const inv = findPendingInvitation(ws, token);
      if (!inv) {
        throw new WorkOSApiError(
          400,
          'The invitation is invalid, expired, or has already been accepted',
          'invitation_invalid',
        );
      }
      return inv;
    };

    // Resolved before the grant runs so a bad invitation cannot burn the one-time code or
    // authorization code the same request carries; the recipient check waits until the grant has
    // told us who is signing in.
    let invitation: WorkOSInvitation | null =
      INVITATION_TOKEN_GRANTS.has(grantType) && body.invitation_token
        ? resolveInvitation(body.invitation_token as string)
        : null;

    /** Emit the spec's authentication.*_failed event for a credential failure, then throw. */
    const failAuth: (
      method: string,
      info: {
        email?: string | null;
        userId?: string | null;
        /** Required on every authentication.sso_* event, per the spec's event data. */
        sso?: { organization_id: string | null; connection_id: string | null; session_id: string | null };
      },
      error: WorkOSApiError,
    ) => never = (method, info, error) => {
      emitAuthenticationEvent({
        eventBus: store.getData<EventBus>(STORE_KEYS.eventBus),
        method,
        status: 'failed',
        userId: info.userId,
        email: info.email,
        ipAddress: requestIp,
        userAgent: requestUserAgent,
        error: { code: error.code, message: error.message },
        sso: info.sso,
      });
      throw error;
    };

    /**
     * Redeem an /sso/authorize code into the user-management user it signs in, provisioning one
     * when the federated profile has no account yet — AuthKit does the same on a first SSO login,
     * and /sso/authorize mints a profile for any address it is handed, so refusing here would
     * report a code the emulator had just issued as invalid.
     *
     * Provisioning deliberately lands before the shared template gate below: a JWT template that
     * cannot render fails the request but keeps the user, the same way the gate already keeps the
     * membership acceptInvitation persists. Both are real domain progress — the user is the exact
     * record a successful retry would create — and the burned code matches what a template failure
     * costs every other one-time grant.
     */
    const redeemSsoAuthorization = (ssoAuth: WorkOSSSOAuthorization, code: string): WorkOSUser => {
      const profile = ws.ssoProfiles.get(ssoAuth.profile_id);

      if (isExpired(ssoAuth.expires_at)) {
        ws.ssoAuthorizations.delete(ssoAuth.id);
        failAuth(
          'SSO',
          {
            email: profile?.email,
            userId: findUserByEmail(ws, profile?.email ?? '')?.id ?? null,
            sso: {
              organization_id: ssoAuth.organization_id,
              connection_id: ssoAuth.connection_id,
              session_id: null,
            },
          },
          new OauthApiError(400, 'invalid_grant', `The code '${code}' has expired or is invalid.`),
        );
      }

      // A challenge bound to this code was held to its verifier by the PKCE guard above, before
      // the grant ran, as production's guard does.

      // The same emulator-state failure /sso/token names, for the same reason: an authorization
      // pointing at a profile that no longer exists is not a request anyone can fix by sending
      // something else, so it stays plain rather than OAuth-shaped.
      if (!profile) throw new WorkOSApiError(500, 'Profile not found', 'server_error');

      // The shared recipient check below runs only after the grant, and by then this helper has
      // spent the one-time authorization and possibly provisioned an account — a mismatched
      // invitation would fail the request yet leave a user behind with no session. The profile
      // already names who is signing in, so ask before anything is consumed; a rejected caller
      // keeps the code and retries without the invitation.
      if (invitation && !emailsMatch(invitation.email, profile.email)) {
        throw new WorkOSApiError(
          400,
          'The invitation was issued for a different email address',
          'invitation_cannot_be_used_for_email',
        );
      }

      ws.ssoAuthorizations.delete(ssoAuth.id);

      // The IdP asserted the address, which is what verification proves — for an account that
      // already exists too. An invitation creates its recipient unverified, so without this their
      // first SSO login would come back `email_verified: false`.
      const existing = findUserByEmail(ws, profile.email);
      if (existing) {
        return existing.email_verified ? existing : ws.users.update(existing.id, { email_verified: true })!;
      }
      return ws.users.insert({
        object: 'user',
        email: profile.email,
        name: null,
        first_name: profile.first_name,
        last_name: profile.last_name,
        // The IdP asserted the address, which is what verification proves.
        email_verified: true,
        profile_picture_url: null,
        last_sign_in_at: null,
        external_id: null,
        metadata: {},
        locale: null,
        password_hash: null,
        impersonator: null,
      });
    };

    /**
     * Initiate the MFA second factor. Records the primary method on a pending-auth token so
     * the eventual session reports it (not 'unknown'), creates a challenge for the factor, and
     * returns the spec's `mfa_challenge` code plus the fields a client needs to complete the
     * urn:workos:oauth:grant-type:mfa-totp grant. (The spec documents the mfa_challenge code but
     * not this response body; the pending_authentication_token/challenge fields mirror WorkOS.)
     */
    const issueMfaChallenge = (
      mfaUser: { id: string },
      orgId: string | null,
      primaryMethod: string,
      factor: { id: string },
    ) => {
      const pendingToken = generateId('pending');
      store.setData(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`, {
        user_id: mfaUser.id,
        organization_id: orgId,
        auth_method: primaryMethod,
        reason: 'MfaChallenge',
        invitation_token: invitation?.token ?? null,
      });
      const challenge = ws.authChallenges.insert({
        object: 'authentication_challenge',
        user_id: mfaUser.id,
        factor_id: factor.id,
        expires_at: expiresIn(10),
        code: generateCode(),
        attempts: 0,
        verified_at: null,
      });
      return c.json(
        {
          code: 'mfa_challenge',
          message: 'Multi-factor authentication is required to continue.',
          pending_authentication_token: pendingToken,
          authentication_challenge: formatAuthChallenge(challenge),
        },
        403,
      );
    };

    /**
     * Gate a sign-in whose credential proves nothing about the mailbox. Production answers an
     * unverified user with `email_verification_required` instead of a session, and that response
     * is what sends them to a verification screen. A fresh email_verification is created, so the
     * code reaches a test the way every other emulator flow delivers one — on the
     * `email_verification.created` webhook — and the pending token carries the primary method
     * (so the eventual session reports it rather than 'unknown') plus any still-unspent
     * invitation, on the same deferral rule the MFA challenge uses.
     */
    const issueEmailVerification = (
      unverified: { id: string; email: string },
      orgId: string | null,
      primaryMethod: string,
    ) => {
      const pendingToken = generateId('pending');
      store.setData(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`, {
        user_id: unverified.id,
        organization_id: orgId,
        auth_method: primaryMethod,
        reason: 'EmailVerification',
        invitation_token: invitation?.token ?? null,
      });
      // Retires any earlier code for the user: only the latest is compared at the grant.
      const verification = issueEmailVerificationCode(ws, unverified);
      // 403 with {code, message}, like mfa_challenge and organization_selection_required: the
      // spec lists all three as authenticate's step-up codes under 403, never under its 400.
      return c.json(
        {
          code: 'email_verification_required',
          message: 'Email ownership must be verified before authentication.',
          pending_authentication_token: pendingToken,
          email_verification_id: verification.id,
          email: unverified.email,
        },
        403,
      );
    };

    /**
     * Resolve the pending_authentication_token a continuation grant presents, and hold it to the
     * step that issued it. Production keeps a reason on every pending authentication and each
     * grant accepts only its own: without that, a token handed out with an MFA challenge or an
     * email-verification gate could be spent on the organization-selection grant, and the gate
     * it was issued to enforce skipped. The token is not consumed on either failure, so the
     * right grant can still finish the step.
     */
    const requirePendingAuth = (pendingToken: string, grant: string): PendingAuth => {
      const pending = store.getData<PendingAuth>(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`);
      if (!pending) {
        throw new WorkOSApiError(400, 'Invalid pending authentication token', 'invalid_pending_authentication_token');
      }
      if (!PENDING_AUTH_REASONS_BY_GRANT[grant]?.includes(pending.reason)) {
        // Production's body for this is the bare message, with no code; the code here is for
        // error hooks only.
        throw new PlainApiError(
          400,
          'The pending_authentication_token is not valid for this request.',
          'pending_authentication_reason_mismatch',
        );
      }
      return pending;
    };

    let user;
    let organizationId: string | null = null;
    let authMethod: string;
    // The session's auth_method can differ from the event method: an MFA completion emits
    // authentication.mfa_succeeded but the session records the primary factor that was
    // challenged (e.g. 'password'). Left undefined, the session falls back to authMethod.
    let sessionAuthMethod: string | undefined;
    // A token refresh rotates credentials for an existing session; it is not a fresh login,
    // so it creates no new session and emits no authentication.*_succeeded event. Genuine
    // authentications leave this true; refresh_token flips it off and sets refreshSessionId.
    let isFreshLogin = true;
    // The hosted sign-in's browser session behind an authorization code, linked to the session
    // this exchange starts so that ending the session also signs the browser out.
    let browserSessionToken: string | null = null;
    let refreshSessionId: string | null = null;
    // The live token a refresh_token grant is rotating out, retired (not deleted) once its
    // successor is minted so a replay inside the grace period can converge on that successor.
    let exchangedRefreshToken: WorkOSRefreshToken | undefined;
    // The live token a replayed refresh_token grant resolved to. Set, the response hands this
    // token back instead of minting another, so every replay converges on one rotation.
    let replayedRefreshToken: WorkOSRefreshToken | undefined;
    // The client_id bound to the originating grant (auth code or refresh token). Falls back
    // to the request's client_id when the grant carries none: direct grants (password, magic
    // auth) have no originating authorization, and codes minted by a client-less /authorize —
    // a leniency production doesn't permit — store null. In both cases the redemption request
    // is the only client identity the emulator ever has.
    let grantClientId: string | undefined;
    // The connection an SSO sign-in came through, carried to the authentication.sso_succeeded
    // event, whose spec payload requires an `sso` block. Null for every other grant.
    let ssoContext: { organization_id: string | null; connection_id: string | null } | null = null;

    switch (grantType) {
      case 'authorization_code': {
        const code = body.code as string;

        // Production does not distinguish unknown from expired codes: both fail OAuth-style
        // as invalid_grant with the same description.
        const authCode = ws.authCodes.findOneBy('code', code);
        if (!authCode) {
          // A code minted by /sso/authorize is redeemable here too. The two endpoints wrote to
          // different stores, so an app that starts SSO with `sso.getAuthorizationUrl` — sending
          // people straight to their IdP rather than through a hosted screen — and finishes at
          // AuthKit's callback got invalid_grant for a code the emulator had just issued.
          // /sso/token still redeems the same code for a bare profile; this is the path that
          // produces a session, and the only one that records auth_method 'sso'.
          const ssoAuth = ws.ssoAuthorizations.findOneBy('code', code);
          if (ssoAuth) {
            user = redeemSsoAuthorization(ssoAuth, code);
            organizationId = ssoAuth.organization_id;
            ssoContext = { organization_id: ssoAuth.organization_id, connection_id: ssoAuth.connection_id };
            // Bound to the client that started the authorization, as a hosted code is, not to
            // the unvalidated redemption-time parameter; a record from before the field was
            // kept falls back to the redeeming request, the way a client-less /authorize does.
            grantClientId = ssoAuth.client_id ?? clientId;
            authMethod = 'SSO';
            break;
          }
          failAuth(
            'OAuth',
            {},
            new OauthApiError(400, 'invalid_grant', `The code '${code}' has expired or is invalid.`),
          );
        }
        // Standalone Connect codes, and those from /oauth2/authorize's hosted sign-in, belong to
        // /oauth2/token, which enforces the Connect client's authentication and redirect_uri.
        // Reject them here without consuming the code.
        if (authCode.auth_method === 'external_auth' || authCode.connect || isExpired(authCode.expires_at)) {
          failAuth(
            'OAuth',
            { userId: authCode.user_id, email: ws.users.get(authCode.user_id)?.email },
            new OauthApiError(400, 'invalid_grant', `The code '${code}' has expired or is invalid.`),
          );
        }

        // A code_challenge on this code was already held to its verifier by the PKCE guard.

        user = ws.users.get(authCode.user_id);
        // The third grant to need this guard, and the one an AuthKit callback actually takes:
        // deleting a user leaves its authorization codes behind (only sessions, memberships,
        // factors, identities, password resets, email verifications and magic auths cascade),
        // so a code can outlive its user. Without it the shared lookup below answers with a 404
        // the spec shapes as a bare {message} — no `error` for the client that is matching on
        // invalid_grant, and no authentication.oauth_failed event either. Thrown before the
        // delete, so a failure the caller cannot fix does not also cost them the code.
        if (!user) {
          failAuth(
            'OAuth',
            { userId: authCode.user_id },
            new OauthApiError(400, 'invalid_grant', `The code '${code}' has expired or is invalid.`),
          );
        }
        // A code outlives the membership that justified it easily enough: ten minutes is long
        // enough for one to be revoked in between. Neither obvious response is right. Trusting
        // the stored organization issues a session, tokens, a role and permissions for one the
        // user no longer belongs to. Clearing it and re-resolving is worse in a quieter way: a
        // user left with exactly one other membership is signed into that tenant instead,
        // without being told, having picked the first.
        //
        // So the grant fails. Its premise is gone, and the client's move is to authorize again,
        // where the selection page shows what is actually available now. Worded like the other
        // invalid-code failures rather than naming the membership, since the caller is
        // unauthenticated at this point and the distinction is not theirs to learn.
        if (
          authCode.organization_id &&
          !activeOrganizationsFor(ws, authCode.user_id).some((o) => o.id === authCode.organization_id)
        ) {
          failAuth(
            'OAuth',
            { userId: authCode.user_id, email: ws.users.get(authCode.user_id)?.email },
            new OauthApiError(400, 'invalid_grant', `The code '${code}' has expired or is invalid.`),
          );
        }
        organizationId = authCode.organization_id;
        // Bind the token's client_id to the authorization grant, not the unvalidated
        // redemption-time request parameter.
        grantClientId = authCode.client_id ?? undefined;
        browserSessionToken = authCode.browser_session ?? null;
        ws.authCodes.delete(authCode.id);
        // The interactive password page records how it verified the user and, when the login had
        // a gate to clear on the way, which one came last. The exchange then reports what the API
        // grant for that step reports: the gate's event, with the session recording the primary
        // method, exactly as the mfa-totp and email-verification grants leave it. The auto-redirect
        // verifies nothing and leaves both null, so the grant stays the OAuth it always was.
        authMethod = authCode.step_up_method ?? authCode.auth_method ?? 'OAuth';
        if (authCode.step_up_method && authCode.auth_method) sessionAuthMethod = authCode.auth_method;
        break;
      }

      case 'password': {
        const email = requireEmailString(body.email);
        const password = body.password as string;

        user = findUserByEmail(ws, email);
        if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
          // Verified live: 400 (not 401) with the email interpolated. `password` is an RFC 6749
          // grant that nonetheless fails with the plain shape, which is why the credential
          // failures rendered OAuth-style are an explicit allowlist — authorization_code,
          // refresh_token, device_code — rather than "standard grants fail OAuth-style". The
          // malformed-request failure just above is a different question, and the spec answers
          // it the other way for every grant.
          failAuth(
            'Password',
            { email, userId: user?.id },
            new WorkOSApiError(400, `Invalid credentials for '${email}'.`, 'invalid_credentials'),
          );
        }
        authMethod = 'Password';

        // Checked before the factor challenge below: an unverified mailbox is the earlier gate,
        // and challenging a second factor for an account whose first contact detail is unproven
        // would hand out a challenge production never issues.
        if (!user.email_verified) {
          return issueEmailVerification(user, organizationId, 'Password');
        }

        // A user with enrolled factors must clear a second factor before a session is issued:
        // hand back a pending token (recording 'Password' as the primary method) and a challenge.
        // Enrolled means verified, as production counts it: a factor whose enrollment challenge
        // never cleared cannot stop a sign-in, since nobody has proven they can answer it.
        const passwordFactors = verifiedAuthFactors(ws, user.id);
        if (passwordFactors.length > 0) {
          return issueMfaChallenge(user, organizationId, 'Password', passwordFactors[0]);
        }
        break;
      }

      case 'urn:workos:oauth:grant-type:magic-auth:code': {
        const code = body.code as string;
        const email = requireEmailString(body.email);

        // Production resolves the code by the email, not the email by the code: the user is
        // looked up (case-insensitively, as code creation resolves them) and the code compared
        // against the latest one issued to them. An address with no account, or an account never
        // sent a code, is a 404 — there is nothing to verify against — and an earlier code is
        // simply not the latest, so it fails as invalid while counting against the latest.
        // The DTO lets `user_id` name the user in place of `email`.
        const magicUser = email ? findUserByEmail(ws, email) : ws.users.get(body.user_id as string);
        if (!magicUser) throw notFound('User', email || (body.user_id as string));
        // Production's 404 here names the email factor it could not find for the user: a user
        // never sent a code has no such factor, which is what no record means in the emulator.
        // Only a code sent to the user's current address counts: production keys the email factor
        // by the address, so a code issued before the address changed proves nothing about the new one.
        const magicAuth = latestOneTimeCode(
          ws.magicAuths.findBy('user_id', magicUser.id).filter((ma) => emailsMatch(ma.email, magicUser.email)),
        );
        if (!magicAuth) throw notFound('Authentication Factor', magicUser.id);

        const outcome = verifyOneTimeCode(ws.magicAuths, magicAuth, code);
        if (outcome !== 'valid') {
          failAuth(
            'MagicAuth',
            { email: magicAuth.email, userId: magicAuth.user_id },
            oneTimeCodeError(outcome, magicAuth.email),
          );
        }
        // The token the code was requested with applies when the request names none. Production
        // accepts at redemption only an invitation that is still pending for the user. It ignores
        // one that is revoked, expired or accepted after the code was created, and the code signs
        // the user in with no organization from that invitation.
        if (!invitation && magicAuth.invitation_token) {
          invitation = findPendingInvitation(ws, magicAuth.invitation_token);
        }

        // Redeemed rather than deleted: a second use of the code is `one_time_code_previously_used`.
        redeemOneTimeCode(ws.magicAuths, magicAuth);

        user = ws.users.get(magicAuth.user_id);
        authMethod = 'MagicAuth';
        break;
      }

      case 'urn:workos:oauth:grant-type:email-verification:code': {
        const code = body.code as string;
        // The SDKs send `pending_authentication_token` and nothing else identifying the user
        // (`serializeAuthenticateWithEmailVerificationOptions` in @workos-inc/node), which is the
        // token the gate above hands out. Production's request schema has no other way to name
        // the user: a `user_id` is not read, so a call that relied on one here would fail there.
        const pendingToken = body.pending_authentication_token as string;
        const pending = requirePendingAuth(pendingToken, grantType);
        const userId = pending.user_id;

        // The user's latest verification code is the one compared, as with Magic Auth: an
        // earlier code is invalid, and a user never sent one has nothing to verify against.
        // Only a code sent to the user's current address counts, as with Magic Auth and the confirm
        // endpoint: a code issued before the address changed verifies nothing.
        const evUser = ws.users.get(userId);
        const ev = latestOneTimeCode(
          ws.emailVerifications
            .findBy('user_id', userId)
            .filter((v) => evUser !== undefined && emailsMatch(v.email, evUser.email)),
        );
        if (!ev) throw notFound('Authentication Factor', userId);
        const outcome = verifyOneTimeCode(ws.emailVerifications, ev, code);
        if (outcome !== 'valid') {
          failAuth('EmailVerification', { email: ev.email, userId: ev.user_id }, oneTimeCodeError(outcome, ev.email));
        }

        // Revalidated before the pending token is consumed, on the same rule the MFA grant
        // states: an invitation revoked mid-flow fails the request without destroying the state
        // behind it, so a retry still reports invitation_invalid.
        const deferredInvitation = pending.invitation_token ? resolveInvitation(pending.invitation_token) : null;

        redeemOneTimeCode(ws.emailVerifications, ev);
        ws.users.update(userId, { email_verified: true });
        store.setData(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`, undefined);
        user = ws.users.get(userId);
        organizationId = pending.organization_id;
        invitation = deferredInvitation;
        // Event is authentication.email_verification_succeeded; the session records the method
        // that was gated (e.g. 'password'), since verification is a gate rather than a way to
        // sign in.
        authMethod = 'EmailVerification';
        sessionAuthMethod = pending.auth_method;
        break;
      }

      case 'refresh_token': {
        // Optional to the DTO; the grant itself is what misses it.
        const token = body.refresh_token as string | undefined;
        if (!token) {
          throw new OauthApiError(400, 'invalid_request', 'Missing refresh token.');
        }

        const presented = ws.refreshTokens.findOneBy('token', token);
        // A refresh token from /oauth2/token is that endpoint's to rotate: it carries a scope and
        // resource this grant would drop, and belongs to a Connect client, not an AuthKit one.
        if (!presented || presented.connect) {
          throw new OauthApiError(400, 'invalid_grant', 'Invalid refresh token.');
        }

        // Revoking a session or logging out deletes its row, which a refresh of any of the
        // session's tokens must then fail like an unknown token — checked before the token's own
        // state, the order production checks in. Every token the session still has goes with
        // it, a replay's retired links included, since no rotation will ever sweep a session
        // that cannot refresh again.
        if (!ws.sessions.get(presented.session_id)) {
          for (const orphan of ws.refreshTokens.findBy('session_id', presented.session_id)) {
            ws.refreshTokens.delete(orphan.id);
          }
          throw new OauthApiError(400, 'invalid_grant', 'Invalid refresh token.');
        }

        // A retired token is replayed, not re-rotated: while its successor is unused, and for
        // REFRESH_TOKEN_REPLAY_GRACE_MS after the successor is itself exchanged, it resolves to
        // the live token at the end of its chain and the response hands that same token back
        // with a fresh access token. Past that it is terminally invalid. The row stays, so a
        // later replay answers the same way rather than as an unknown token, until a rotation
        // of the session sweeps it.
        // A token past its own expiry is spent whatever its retirement state, so a retired token
        // cannot ride an unused successor past its lifetime: the presented token is checked
        // before the chain is walked, and the live end of the chain after.
        if (isExpired(presented.expires_at)) {
          ws.refreshTokens.delete(presented.id);
          throw new OauthApiError(400, 'invalid_grant', 'Refresh token has expired.');
        }

        let refreshToken = presented;
        if (presented.exchanged_at !== null) {
          const live = replayableRefreshToken(ws, presented);
          if (!live) {
            throw new OauthApiError(400, 'invalid_grant', 'Refresh token already exchanged.');
          }
          if (isExpired(live.expires_at)) {
            ws.refreshTokens.delete(live.id);
            throw new OauthApiError(400, 'invalid_grant', 'Refresh token has expired.');
          }
          refreshToken = live;
          replayedRefreshToken = live;
        }

        user = ws.users.get(refreshToken.user_id);
        // A token whose user was deleted is as invalid as an unknown one — verified live;
        // without this the shared lookup below would answer with a plain 404.
        if (!user) {
          throw new OauthApiError(400, 'invalid_grant', 'Invalid refresh token.');
        }
        // Allow body.organization_id to switch org context (switchToOrganization). On a replay the
        // access token is minted for it and the response reports it, but the token handed back keeps
        // the organization the original exchange bound it to: production's replay returns before the
        // exchange hook that records the session's organization, so a replayed switch is not
        // persisted and the next plain refresh is back on the previous organization.
        //
        // An organization named on the request is authorized the way production authorizes it,
        // on a replay too: it has to exist, and the session's user has to hold an active
        // membership in it — the same membership a fresh login resolves roles from, so the
        // token this mints carries that membership's roles. Unchecked, a refresh could move a
        // session into any organization at all and mint an org_id claim production never would.
        // Failed before the presented token is retired, so the client keeps it for a retry.
        const switchTo = body.organization_id as string | undefined;
        if (switchTo) {
          if (!ws.organizations.get(switchTo)) {
            throw new OauthApiError(400, 'organization_not_found', 'Organization not found.');
          }
          const member = ws.organizationMemberships
            .findBy('organization_id', switchTo)
            .some((m) => m.user_id === refreshToken.user_id && m.status === 'active');
          if (!member) {
            throw new OauthApiError(
              400,
              'organization_membership_not_found',
              'User is not a member of the organization.',
            );
          }
        }
        organizationId = switchTo ?? refreshToken.organization_id;

        // Rotate within the existing session: capture it for reuse and issue a new token below —
        // no new session, no authentication event. The presented token is retired, not deleted,
        // once its successor exists, so a replay inside the grace period can find that successor.
        refreshSessionId = refreshToken.session_id;
        // Carry the original client_id forward across refresh rotations.
        grantClientId = refreshToken.client_id ?? undefined;
        if (!replayedRefreshToken) exchangedRefreshToken = refreshToken;
        authMethod = 'OAuth';
        isFreshLogin = false;
        break;
      }

      case 'urn:workos:oauth:grant-type:mfa-totp': {
        const code = body.code as string;
        const pendingToken = body.pending_authentication_token as string;
        const challengeId = body.authentication_challenge_id as string;

        const pending = requirePendingAuth(pendingToken, grantType);

        const challenge = ws.authChallenges.get(challengeId);
        if (!challenge) {
          throw new OauthApiError(400, 'invalid_request', 'Invalid authentication challenge.');
        }
        // The challenge has to belong to the user the pending token is for. Production reads
        // that user off the challenge's factor; the emulator's challenge records the factor's
        // user when it is created, which is the same thing. Without this, a token issued to one
        // user could be completed with any other user's challenge. Checked before the code is,
        // as production does, and consuming nothing.
        if (challenge.user_id !== pending.user_id) {
          throw new WorkOSApiError(
            400,
            'The pending_authentication_token is associated with a different user than the authentication_challenge.',
            'user_mismatch',
          );
        }
        // A TOTP code from the factor's secret verifies, as production's does, and so does the
        // code stored on the challenge; the verdict and the failures around it — expired, already
        // used, three misses — are production's, naming the challenge rather than an email.
        const outcome = verifyChallengeCode(ws, challenge, code);
        if (outcome !== 'valid') {
          failAuth(
            'MFA',
            { userId: pending.user_id, email: ws.users.get(pending.user_id)?.email },
            oneTimeCodeError(outcome, challenge.id),
          );
        }

        // A deferred invitation is revalidated before the challenge and pending token are consumed.
        // One revoked or expired during the challenge still fails the request, but the state behind
        // it survives, so a retry reports the same invitation_invalid rather than degrading into a
        // confusing invalid_pending_authentication_token once the record is gone.
        const deferredInvitation = pending.invitation_token ? resolveInvitation(pending.invitation_token) : null;

        redeemOneTimeCode(ws.authChallenges, challenge);
        touchFactorVerified(ws, challenge.factor_id);
        store.setData(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`, undefined);

        user = ws.users.get(pending.user_id);
        organizationId = pending.organization_id;
        // Accepted further down, now that the second factor has proven who is signing in.
        invitation = deferredInvitation;
        // Event is authentication.mfa_succeeded; the session records the primary factor the
        // pending token was issued for (MFA is a second factor, not a session auth method).
        authMethod = 'MFA';
        sessionAuthMethod = pending.auth_method;
        break;
      }

      case 'urn:workos:oauth:grant-type:organization-selection': {
        const pendingToken = body.pending_authentication_token as string;
        const orgId = body.organization_id as string;

        const pending = requirePendingAuth(pendingToken, grantType);

        const org = ws.organizations.get(orgId);
        if (!org) throw notFound('Organization', orgId);

        // Production only scopes a session to an organization the user actually belongs to.
        // Unvalidated, a client could select any organization id and receive a token whose
        // org_id claim production would never issue. Checked before the pending token is
        // consumed, so a client that picks the wrong organization can retry with the right one.
        const selectable = ws.organizationMemberships
          .findBy('organization_id', orgId)
          .find((m) => m.user_id === pending.user_id && m.status === 'active');
        if (!selectable) {
          throw new WorkOSApiError(
            400,
            'The user is not an active member of the selected organization',
            'organization_membership_not_found',
          );
        }

        const selectedUser = ws.users.get(pending.user_id);
        if (!selectedUser) throw notFound('User');

        // An organization that requires SSO cannot be entered through a non-SSO sign-in: the
        // hosted picker would have sent the selection to /sso/authorize, so leaving the choice to
        // this grant must refuse it too. Checked before the pending token is consumed so the
        // client can send the user to one of the returned connections, or let them choose another
        // organization. Mirrors production's 400 sso_required error body.
        if (pending.auth_method !== 'SSO' && org.require_sso === true) {
          const ssoConnections = organizationSsoConnections(ws, orgId);
          if (ssoConnections.length > 0) {
            return c.json(
              {
                error: 'sso_required',
                error_description: 'User must authenticate using one of the matching connections.',
                email: selectedUser.email,
                connection_ids: ssoConnections.map((conn) => conn.id),
                pending_authentication_token: pendingToken,
              },
              400,
            );
          }
        }

        // An invitation deferred to the selection step (one naming no organization of its own) is
        // revalidated on the same before-consumption rule as the MFA grant above.
        const deferredInvitation = pending.invitation_token ? resolveInvitation(pending.invitation_token) : null;

        store.setData(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`, undefined);

        user = selectedUser;
        organizationId = orgId;
        invitation = deferredInvitation;
        authMethod = pending.auth_method;
        // The browser a code deferred here was minted for: this grant starts the session it links to.
        browserSessionToken = pending.browser_session ?? null;
        break;
      }

      case 'urn:ietf:params:oauth:grant-type:device_code': {
        const deviceCode = body.device_code as string;

        // The spec renders every device-flow code as {error, error_description}, so the three
        // this endpoint can reach — invalid_grant, expired_token, authorization_pending — are
        // rendered that way. (The spec also defines slow_down and access_denied; the emulator
        // never emits them, having no polling-interval or user-denial surface.) These previously
        // used the plain envelope while already carrying OAuth error codes, so a polling client
        // matching `error` saw nothing and one matching `code` worked: the exact inverse of
        // every other grant here.
        const deviceAuth = ws.deviceAuthorizations.findOneBy('device_code', deviceCode);
        if (!deviceAuth) {
          throw new OauthApiError(400, 'invalid_grant', 'Invalid device code.');
        }
        if (isExpired(deviceAuth.expires_at)) {
          ws.deviceAuthorizations.delete(deviceAuth.id);
          throw new OauthApiError(400, 'expired_token', 'The device code has expired.');
        }
        if (!deviceAuth.user_id) {
          throw new OauthApiError(400, 'authorization_pending', 'The authorization request is still pending.');
        }

        user = ws.users.get(deviceAuth.user_id);
        // Mirrors the refresh_token guard: an approved code whose user was deleted is as invalid
        // as an unknown one, and without this the shared lookup below answers a polling client
        // with a plain 404 — the one shape this endpoint otherwise never returns, on the grant
        // whose whole contract is that the client reads `error` to decide whether to keep going.
        // Thrown before the delete, so nothing is consumed on a failure the caller cannot fix.
        if (!user) {
          throw new OauthApiError(400, 'invalid_grant', 'Invalid device code.');
        }
        ws.deviceAuthorizations.delete(deviceAuth.id);
        authMethod = 'OAuth';
        break;
      }

      default:
        // Only a grant production accepts but the emulator does not implement reaches here (the
        // Radar challenges, email completion): anything outside production's list was refused
        // above. `unsupported_grant_type` appears exactly once in the spec, under /sso/token,
        // and nowhere in authenticate's 400 — which does list `invalid_request` — so the
        // emulator's own limit is reported with the code the spec gives this endpoint, and the
        // description says what it means.
        throw new OauthApiError(400, 'invalid_request', `The grant type is not supported: ${grantType}`);
    }

    if (!user) throw notFound('User');

    // Accepting an invitation is the one way a caller can name the organization on a grant that
    // takes no organization_id, so an invitation's organization wins over anything the grant itself
    // chose and settles the resolution below.
    // Rejected before anything is consumed, so a token addressed to somebody else costs the caller
    // neither their credential nor the invitation. Compared case-insensitively: an invitation to
    // Foo@example.com is for the same person as foo@example.com, and rejecting on letter case alone
    // would be a false negative.
    if (invitation && !emailsMatch(invitation.email, user.email)) {
      throw new WorkOSApiError(
        400,
        'The invitation was issued for a different email address',
        'invitation_cannot_be_used_for_email',
      );
    }
    // The organization is read here, but the invitation is not spent until this request is known to
    // be issuing a session — see the acceptance below the resolution step.
    if (invitation?.organization_id) organizationId = invitation.organization_id;

    // Resolve the organization for any fresh login that hasn't already picked one. Production
    // does this on every grant: a single active membership is selected implicitly, several
    // return organization_selection_required so the client can choose. Only three of the grants
    // above set organizationId themselves, and authorization_code reads it off a code minted
    // with organization_id: null — so without this step magic-auth, password, email-verification,
    // device_code and the whole AuthKit hosted flow could each mint only an unscoped session,
    // and anything authorizing on the org_id claim rejected every token the emulator issued.
    //
    // Runs before the session is created so the session records the resolved organization and a
    // selection-required response leaves behind neither a session nor a sign-in timestamp. A
    // refresh is excluded: it reuses a session whose scope is already settled, and an explicit
    // body.organization_id stays the only way to move an existing session between orgs.
    if (isFreshLogin && !organizationId) {
      const selectableOrgs = activeOrganizationsFor(ws, user.id);

      if (selectableOrgs.length === 1) {
        organizationId = selectableOrgs[0].id;
      } else if (selectableOrgs.length > 1) {
        // The spec documents the organization_selection_required code but not this response body
        // (as with mfa_challenge above); the pending token, organization list and user mirror
        // WorkOS. The pending token carries the method so the session the organization-selection
        // grant eventually creates reports the original factor rather than 'unknown', and any
        // still-unspent invitation so the selection step can finish accepting it. It carries the
        // browser an authorization code was minted for too, which only the session the selection
        // grant starts can link: this request starts none.
        const pendingToken = generateId('pending');
        store.setData(`${STORE_KEY_PREFIXES.pendingAuth}${pendingToken}`, {
          user_id: user.id,
          organization_id: null,
          auth_method: sessionAuthMethod ?? authMethod,
          reason: 'OrganizationSelection',
          invitation_token: invitation?.token ?? null,
          browser_session: browserSessionToken,
        } satisfies PendingAuth);
        return c.json(
          {
            code: 'organization_selection_required',
            message: 'The user must choose an organization to finish their authentication.',
            pending_authentication_token: pendingToken,
            organizations: selectableOrgs,
            user: formatUser(user),
          },
          403,
        );
      }
    }

    // Past every continuation check, so this request is the one issuing a session. Spending the
    // invitation only now is what stops a one-time invitation being burned by an mfa_challenge or
    // organization_selection_required response the client may never come back from — and it still
    // lands before the role lookup below, which reads the membership it creates.
    if (invitation) {
      acceptInvitation(invitation, user, ws, store.getData<EventBus>(STORE_KEYS.eventBus));
    }

    // Render template claims before anything is persisted. A template that cannot render fails the
    // request, and rendering here means that failure leaves no orphaned session, no bumped
    // last_sign_in_at, and no session.created/user.updated webhook implying a login that never
    // completed. It has to follow acceptInvitation above, whose membership the context reads; the
    // pre-update `user` record is equivalent, since no template variable exposes last_sign_in_at.
    const templateClaims = renderConfiguredJwtTemplate(store, ws, user, organizationId);

    // A fresh login creates a new session (firing session.created); a refresh_token rotation
    // reuses the existing session, so it emits neither session.created nor an auth event.
    let session;
    if (isFreshLogin) {
      session = startLoginSession(ws, {
        user,
        organizationId,
        ipAddress: requestIp,
        userAgent: requestUserAgent,
        authMethod: sessionAuthMethod ?? authMethod,
        verifyEmail: authMethod === 'MagicAuth' && !user.email_verified,
      });
      if (browserSessionToken) {
        linkBrowserSession(store, ws, { token: browserSessionToken, userId: user.id, sessionId: session.id });
      }
    } else {
      const existing = refreshSessionId ? ws.sessions.get(refreshSessionId) : undefined;
      if (!existing) throw new OauthApiError(400, 'invalid_grant', 'Invalid refresh token.');
      session = existing;
    }
    const updatedUser = ws.users.get(user.id)!;

    // Resolve roles + permissions for org-scoped sessions
    let roleSlugs: string[] | undefined;
    let permissionSlugs: string[] | undefined;
    if (organizationId) {
      const membership = ws.organizationMemberships
        .findBy('organization_id', organizationId)
        .find((m) => m.user_id === user.id);
      if (membership) {
        roleSlugs = membershipRoleSlugs(ws, membership);
        // Same resolution as the authorization endpoints, so the token's
        // permissions claim agrees with /check and effective-permissions.
        permissionSlugs = permissionsForRoles(ws, organizationId, roleSlugs);
      }
    }

    // Prefer the client_id bound to the originating grant (auth code or refresh token)
    // over the unvalidated redemption-time request parameter.
    const tokenClientId = grantClientId ?? clientId;
    // `aud` keeps its placeholder when no client is bound; `iss` does not get one. A grant with
    // no client_id would otherwise mint `{issuer}/user_management/workos-emulate`, an issuer URL
    // whose discovery document 404s — production mints no such thing, and a client discovering
    // from `iss` would follow it nowhere. Absent a client, `iss` is the bare configured issuer,
    // which is a real value and production's `'Legacy'` shape.
    const tokenAudience = tokenClientId ?? 'workos-emulate';

    // Entitlements and feature flags re-resolve at every mint — including refresh grants — so
    // a plan change or flag toggle lands in the next token. Both claims are omitted rather
    // than minted as [] when nothing resolves, matching the docs marking them optional.
    const entitlements = organizationId ? ws.organizations.get(organizationId)?.entitlements : undefined;
    const flagSlugs = tokenFeatureFlags(ws, user.id, organizationId);

    // The seed's `sessionSettings` stands in for the dashboard's Sessions tab; absent one, the
    // access token lives production's default five minutes. Read at every mint, so a refresh
    // after reset() sees whatever the re-seed restored.
    const accessTokenTtlSeconds =
      store.getData<WorkOSSessionSettings>(STORE_KEYS.sessionSettings)?.access_token_ttl_seconds ??
      DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    const accessToken = jwt.sign(
      {
        sub: user.id,
        sid: session.id,
        jti: generateUlid(),
        org_id: organizationId ?? undefined,
        role: roleSlugs?.[0],
        // Production emits the plural `roles` alongside `role`: every role the membership
        // holds, with `role` the first of them.
        roles: roleSlugs,
        permissions: permissionSlugs,
        client_id: tokenClientId,
        // session.created_at gives the documented semantics: stamped at sign-in, unchanged by
        // refresh (which reuses the session). If in-session re-authentication is ever modeled,
        // this needs a dedicated session.authenticated_at to read instead.
        auth_time: Math.floor(new Date(session.created_at).getTime() / 1000),
        // RFC 8693 actor claim; the docs put the impersonator's email in the nested sub. The
        // emulator models impersonation as user config, so it is read off the user record.
        act: updatedUser.impersonator ? { sub: updatedUser.impersonator.email } : undefined,
        entitlements: entitlements?.length ? entitlements : undefined,
        feature_flags: flagSlugs.length ? flagSlugs : undefined,
        aud: tokenAudience,
      },
      { claims: templateClaims, issuerClientId: tokenClientId, expiresIn: accessTokenTtlSeconds },
    );

    // Store a real refresh token — unless this is a replay inside the grace period, which hands
    // back the token the original exchange minted so concurrent refreshes converge on one result.
    const newRefreshToken =
      replayedRefreshToken ??
      ws.refreshTokens.insert({
        token: generateId('ref'),
        user_id: user.id,
        organization_id: organizationId,
        session_id: session.id,
        expires_at: expiresIn(30 * 24 * 60), // 30 days
        client_id: tokenClientId ?? null,
        exchanged_at: null,
        exchanged_for_id: null,
      });
    // Retire the token a rotation consumed, pointing it at its successor. Done only now, after
    // every check that could still fail the grant, so a refresh that fails leaves the token
    // live for the client to retry.
    if (exchangedRefreshToken) {
      ws.refreshTokens.update(exchangedRefreshToken.id, {
        exchanged_at: new Date().toISOString(),
        exchanged_for_id: newRefreshToken.id,
      });
      // Sweep this session's retired tokens that can never be replayed again, since a replay is
      // the only other thing that ever touches one and a client that kept up never sends it
      // again — without this every rotation would leave a row behind for good. The token just
      // retired is never swept here (its successor was minted this instant), nor is the one
      // before it, whose successor it is: only links whose successor was exchanged more than
      // the grace period ago, or is gone.
      for (const retired of ws.refreshTokens.findBy('session_id', session.id)) {
        if (retired.exchanged_at !== null && replayGraceClosed(ws, retired)) {
          ws.refreshTokens.delete(retired.id);
        }
      }
    }

    // Emit authentication event (hybrid Option B for action-specific events)
    if (isFreshLogin) {
      emitAuthenticationEvent({
        eventBus: store.getData<EventBus>(STORE_KEYS.eventBus),
        method: authMethod,
        status: 'succeeded',
        userId: user.id,
        email: updatedUser.email,
        ipAddress: session.ip_address,
        userAgent: session.user_agent,
        // Required on authentication.sso_* by the spec's event data. This is the only SSO path
        // that reaches a session, so it is also the only one that can report a session_id.
        sso: ssoContext ? { ...ssoContext, session_id: session.id } : undefined,
      });
    }

    return c.json({
      user: formatUser(updatedUser),
      organization_id: organizationId,
      access_token: accessToken,
      refresh_token: newRefreshToken.token,
      // The response enum is PascalCase/provider-specific — the internal 'OAuth'/'MFA'/
      // 'EmailVerification' categories aren't valid here. Resolve to a spec-valid value, or
      // undefined (key omitted, like impersonator below) when the concrete method is unknown
      // rather than inventing a provider. A refresh reuses an existing session, so it echoes that
      // session's original method; a fresh login mirrors the session's sessionAuthMethod precedence.
      authentication_method: isFreshLogin
        ? resolveResponseAuthMethod(sessionAuthMethod ?? authMethod, {
            oauthProvider: updatedUser.oauth_provider,
          })
        : resolveSessionResponseAuthMethod(session.auth_method, {
            oauthProvider: updatedUser.oauth_provider,
          }),
      // Production never returns sealed_session for API requests: the SDKs seal client-side
      // with a caller-supplied cookie password the server never sees. A non-null value here
      // pushes authkit-nextjs session cookies past the 4096-byte browser cap (issue #93).
      sealed_session: null,
      impersonator: updatedUser.impersonator ?? undefined,
    });
  };

  app.post('/user_management/authenticate', authenticateHandler);
  app.post('/x/authkit/users/authenticate', authenticateHandler);
}
