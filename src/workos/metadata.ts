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
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of entries) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged as Record<string, string>;
}
