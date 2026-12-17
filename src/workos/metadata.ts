/**
 * The `metadata` rule of `PUT /organizations/{id}` and `PUT /user_management/users/{id}`, as
 * production's `CustomMetadataService.update` applies it: the field absent or `null` leaves the
 * stored metadata alone, `{}` clears it, and any other object is merged over what is stored, where
 * a key set to `null` is removed. A `PUT` therefore never replaces the object wholesale.
 *
 * Returns `undefined` when nothing is to be written.
 */
export function mergeMetadata(existing: Record<string, string>, updated: unknown): Record<string, string> | undefined {
  if (updated === null || updated === undefined) return undefined;
  if (typeof updated !== 'object' || Array.isArray(updated)) return updated as Record<string, string>;
  const entries = Object.entries(updated as Record<string, unknown>);
  if (entries.length === 0) return {};
  // Built through a Map and `Object.fromEntries`, which define own properties: a plain
  // `merged[key] = value` would hand a `__proto__` key to the inherited setter and drop it.
  const merged = new Map<string, unknown>(Object.entries(existing));
  for (const [key, value] of entries) {
    if (value === null) merged.delete(key);
    else merged.set(key, value);
  }
  return Object.fromEntries(merged) as Record<string, string>;
}
