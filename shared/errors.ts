/**
 * Safe narrowing helpers for unknown caught values (`catch (e)` / `.catch((e: unknown) => ...)`), replacing unsafe
 * `(e as Error).message` and `(e as NodeJS.ErrnoException).code` casts across shared/.
 */

/** Human-readable message for any thrown value. */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Node errno code (e.g. 'ENOENT', 'EEXIST') when `e` carries a string `code` property. */
export const errorCode = (e: unknown): string | undefined =>
    typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' ? e.code : undefined;
