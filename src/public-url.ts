/**
 * Validate a public URL (`--public-url`, `WORKOS_EMULATE_PUBLIC_URL`, the `publicUrl` option) and
 * return it in the form links are built from: an absolute http(s) URL without a trailing slash,
 * since every link is `${publicUrl}/<route>`. A query, fragment or credentials would end up in
 * the middle of every link, so they are refused. `source` names the option in the error.
 */
export function normalizePublicUrl(value: string, source: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid ${source}: ${withoutCredentials(value)} (must be an absolute http or https URL)`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid ${source}: ${withoutCredentials(value)} (must be an absolute http or https URL)`);
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error(
      `Invalid ${source}: ${withoutCredentials(value)} (must not carry a query, fragment or credentials)`,
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * `path` under the path of `baseUrl`, for a form action, link or redirect a browser follows. Behind
 * a proxy that serves the emulator at `https://example.test/workos` and strips `/workos`, the bare
 * path would leave the prefix and miss the emulator. Without a path in `baseUrl` it is `path`.
 */
export function publicPath(baseUrl: string, path: string): string {
  return `${new URL(baseUrl).pathname.replace(/\/+$/, '')}${path}`;
}

/**
 * `value` for an error message, with anything before an `@` in its authority replaced, so stderr
 * never shows a user name or password. It works on the raw string, so it also covers a value that
 * `URL` cannot parse and one without `//` (`user:pass@host` parses with `user:` as its scheme).
 */
function withoutCredentials(value: string): string {
  return value.replace(/^([a-z][a-z\d+.-]*:)?(\/\/)?[^/?#@]*@/i, (_match, scheme = '', slashes = '') =>
    slashes ? `${scheme}${slashes}***@` : '***@',
  );
}
