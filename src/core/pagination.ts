export interface Entity {
  id: string;
  created_at: string;
  updated_at: string;
}

/**
 * `normal` lists newest first, like `desc`, with the cursors the other way around: `before` leads
 * to older items and `after` to newer ones.
 */
export type PaginationOrder = 'asc' | 'desc' | 'normal';

export interface CursorPaginationOptions<T> {
  filter?: (item: T) => boolean;
  sort?: (a: T, b: T) => number;
  limit?: number;
  order?: PaginationOrder;
  before?: string;
  after?: string;
}

export interface CursorPaginatedResult<T> {
  data: T[];
  list_metadata: {
    before: string | null;
    after: string | null;
  };
}

export function parseListParams(url: URL) {
  const limit = parseInt(url.searchParams.get('limit') ?? '10') || 10;
  const order = (url.searchParams.get('order') as PaginationOrder) ?? 'desc';
  const before = url.searchParams.get('before') ?? undefined;
  const after = url.searchParams.get('after') ?? undefined;
  return { limit, order, before, after };
}

/**
 * Reads an array query parameter the way production does. Production parses the query with `qs`
 * and splits a scalar on commas, so it takes `name=a,b`, repeated `name=` (workos-go, -node,
 * -ruby), `name[]=` (workos-dotnet) and indexed `name[0]=` (workos-php).
 */
export function parseArrayParam(url: URL, name: string): string[] {
  return [...url.searchParams]
    .filter(([key]) => key === name || (key.startsWith(`${name}[`) && /^\[\d*\]$/.test(key.slice(name.length))))
    .flatMap(([, value]) => value.split(','));
}

export function cursorPaginate<T extends Entity>(
  items: T[],
  options: CursorPaginationOptions<T> = {},
): CursorPaginatedResult<T> {
  if (options.order === 'normal') {
    const { data, list_metadata } = cursorPaginate(items, {
      ...options,
      order: 'desc',
      before: options.after,
      after: options.before,
    });
    return { data, list_metadata: { before: list_metadata.after, after: list_metadata.before } };
  }

  // Callers must pass a fresh array (e.g. Collection.all()) — sort mutates in-place
  let filtered = options.filter ? items.filter(options.filter) : items;

  const order = options.order ?? 'desc';
  const defaultSort = (a: T, b: T) =>
    order === 'desc'
      ? b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)
      : a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

  filtered.sort(options.sort ?? defaultSort);

  const limit = Math.max(1, Math.min(options.limit ?? 10, 100));

  let startIndex = 0;
  let endIndex = filtered.length;
  let backwards = false;

  if (options.after) {
    const afterIndex = filtered.findIndex((item) => item.id === options.after);
    if (afterIndex !== -1) {
      startIndex = afterIndex + 1;
    }
  }

  if (options.before) {
    const beforeIndex = filtered.findIndex((item) => item.id === options.before);
    if (beforeIndex !== -1) {
      endIndex = beforeIndex;
      backwards = !options.after;
    }
  }

  const window = filtered.slice(startIndex, endIndex);
  // Paging backwards takes the items closest to the cursor, not the start of the list
  const page = backwards ? window.slice(-limit) : window.slice(0, limit);

  const hasMore = backwards || window.length > limit;
  const hasPrev = backwards ? window.length > limit : startIndex > 0;

  return {
    data: page,
    list_metadata: {
      before: page.length > 0 && hasPrev ? page[0].id : null,
      after: page.length > 0 && hasMore ? page[page.length - 1].id : null,
    },
  };
}
