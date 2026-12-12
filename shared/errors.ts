/**
 * Shared error class and safe narrowing helpers for unknown caught values (`catch (e)` / `.catch((e: unknown) => ...)`),
 * replacing unsafe `(e as Error).message` and `(e as NodeJS.ErrnoException).code` casts across shared/.
 */

/** Operational error carrying the CLI exit code (1: runtime failure, 2: usage/refusal). */
export class PrepError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode = 1) {
        super(message);
        this.exitCode = exitCode;
    }
}

/** Human-readable message for any thrown value. */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Node errno code (e.g. 'ENOENT', 'EEXIST') when `e` carries a string `code` property. */
export const errorCode = (e: unknown): string | undefined =>
    typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' ? e.code : undefined;
