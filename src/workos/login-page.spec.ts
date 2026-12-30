import { describe, it, expect } from 'bun:test';
import {
  renderCodePage,
  renderConnectPage,
  renderDeviceVerifyPage,
  renderLoginPage,
  renderMessagePage,
  renderOAuthErrorPage,
  renderOrganizationSelectPage,
  renderPasswordPage,
  renderRequestResetPage,
  renderResetPasswordPage,
} from './login-page.js';

const email = 'test@example.com';
const form = { formAction: '/submit', hiddenFields: { state: 'abc' } };
const error = 'Try again.';

const pages: Record<string, string> = {
  renderDeviceVerifyPage: renderDeviceVerifyPage({ title: 'Device approved', message: 'Return to your terminal.' }),
  renderOAuthErrorPage: renderOAuthErrorPage({ error: 'application_not_found' }),
  renderLoginPage: renderLoginPage({ ...form, title: 'Sign In', notice: 'Password reset.', users: [{ email }] }),
  renderOrganizationSelectPage: renderOrganizationSelectPage({
    ...form,
    email,
    organizations: [{ id: 'org_1', name: 'Acme' }],
  }),
  renderPasswordPage: renderPasswordPage({ ...form, email, error, backHref: '/back', resetHref: '/reset' }),
  renderConnectPage: renderConnectPage({ slug: 'google-calendar', email, formAction: '/submit' }),
  renderCodePage: renderCodePage({ ...form, title: 'Enter code', lead: 'Sent to', email, error, backHref: '/back' }),
  renderResetPasswordPage: renderResetPasswordPage({ token: 'token', formAction: '/submit', email, error }),
  renderRequestResetPage: renderRequestResetPage({ ...form, backHref: '/back' }),
  renderMessagePage: renderMessagePage({ title: 'Done', message: 'Check your email.' }),
};

const THEMED_TOKENS = [
  '--bg',
  '--card',
  '--fg',
  '--muted',
  '--border',
  '--hover',
  '--input-bg',
  '--input-border',
  '--notice-bg',
  '--notice-border',
  '--notice-fg',
  '--error-bg',
  '--error-border',
  '--error-fg',
];

const DARK_ROOT = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root\s*\{([^}]*)\}\s*\}/;

function parseTokens(declarations: string): Map<string, string> {
  return new Map(
    [...declarations.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)].map(([, name, value]) => [name, value.trim()]),
  );
}

function parseTheme(html: string) {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  const lightRoot = css.replace(DARK_ROOT, '').match(/:root\s*\{([^}]*)\}/)?.[1] ?? '';
  return {
    lightRoot,
    light: parseTokens(lightRoot),
    dark: parseTokens(css.match(DARK_ROOT)?.[1] ?? ''),
    used: [...css.matchAll(/var\(\s*(--[\w-]+)/g)].map(([, name]) => name),
  };
}

describe.each(Object.entries(pages))('%s color scheme', (_name, html) => {
  const { lightRoot, light, dark, used } = parseTheme(html);

  it('opts in to the light and dark schemes', () => {
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(lightRoot).toMatch(/color-scheme\s*:\s*light\s+dark/);
  });

  it('defines every custom property it uses', () => {
    expect(used).not.toBeEmpty();
    expect(used.filter((name) => !light.has(name))).toEqual([]);
  });

  it('gives the themed colors a different value in dark mode', () => {
    expect(THEMED_TOKENS.filter((name) => !dark.has(name) || dark.get(name) === light.get(name))).toEqual([]);
  });

  it('has no JavaScript', () => {
    expect(html).not.toMatch(/<script/i);
  });
});
