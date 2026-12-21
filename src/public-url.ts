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
    throw new Error(`Invalid ${source}: must be an absolute http or https URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid ${source}: must be an absolute http or https URL`);
  }
  if (url.href.includes('?') || url.href.includes('#') || url.username || url.password) {
    throw new Error(`Invalid ${source}: must not carry a query, fragment or credentials`);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * `path` under the path of `baseUrl`, for a form action, link or redirect a browser follows. Behind
 * a proxy that serves the emulator at `https://example.test/workos` and strips `/workos`, the bare
 * path would leave the prefix and miss the emulator. Without a path in `baseUrl` it is `path`.
 */
export function publicPath(baseUrl: string, path: string): string {
  const { origin, pathname } = new URL(baseUrl);
  const prefix = pathname.replace(/\/+$/, '');
  return `${prefix.startsWith('//') ? origin : ''}${prefix}${path}`;
}
