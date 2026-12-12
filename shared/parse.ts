/**
 * Schema-first JSON and CLI parsing utilities backed by Zod v4. Every reader of outside data (state files, JSONL
 * streams, CDP replies, `gh`/Docker/bridge output, CLI arguments) validates at the boundary here so TypeScript types
 * are inferred from the same schema (`z.infer<typeof ...>`) instead of drifting behind hand-written guards.
 */
import fs from 'node:fs';
import { z } from 'zod';

import { PrepError, errorMessage } from './errors.ts';

// ------------------------------------------------------------------ shared domain primitives
export const TargetSchema = z.enum(['web', 'desktop']);
export type Target = z.infer<typeof TargetSchema>;
export const TARGETS: readonly Target[] = TargetSchema.options;

export const ProfileSchema = z.enum(['e2e', 'plain', 'release']);
export type Profile = z.infer<typeof ProfileSchema>;

export const ModelSchema = z.enum(['T3W1', 'T3T1', 'T3B1', 'T2T1', 'T1B1']);
export type Model = z.infer<typeof ModelSchema>;
export const MODELS: readonly Model[] = ModelSchema.options;

export const Sha40Schema = z.string().regex(/^[0-9a-f]{40}$/, '40-char hex commit SHA');
export const KebabIdSchema = z.string().regex(/^[a-z0-9-]+$/, 'kebab-case');
export const PortSchema = z.int().min(1).max(65535);
export const PositiveIntSchema = z.int().min(1);
export const NonNegIntSchema = z.int().min(0);

/** Minimal package.json fields read across trezor-suite checkouts. */
export const PackageJsonSchema = z.object({
    name: z.exactOptional(z.string()),
    version: z.exactOptional(z.string()),
    scripts: z.exactOptional(z.record(z.string(), z.string())),
    workspaces: z.exactOptional(
        z.union([z.array(z.string()), z.object({ packages: z.exactOptional(z.array(z.string())) })]),
    ),
});
export type PackageJson = z.infer<typeof PackageJsonSchema>;

// ------------------------------------------------------------------ formatting & parsing
/** Compact single-line issue list (`a.b[0]: message; ...`) for CLI errors. */
export const formatZodError = (err: z.ZodError): string =>
    err.issues
        .map(issue => {
            const at = issue.path.reduce<string>(
                (acc, part) =>
                    typeof part === 'number' ? `${acc}[${part}]` : acc ? `${acc}.${String(part)}` : String(part),
                '',
            );

            return at ? `${at}: ${issue.message}` : issue.message;
        })
        .join('; ');

/** Parse raw JSON text and validate against `schema`, throwing PrepError(1) with context on failure. */
export const parseJson = <S extends z.ZodType>(schema: S, text: string, context: string): z.infer<S> => {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        throw new PrepError(`${context} is not JSON (${errorMessage(e)})`, 1);
    }
    const r = schema.safeParse(raw);
    if (!r.success) throw new PrepError(`${context}: ${formatZodError(r.error)}`, 1);

    return r.data;
};

/** Read and validate a JSON file; throws PrepError(1) if unreadable, malformed JSON, or schema-invalid. */
export const readJsonFile = <S extends z.ZodType>(schema: S, file: string, context = file): z.infer<S> =>
    parseJson(schema, fs.readFileSync(file, 'utf8'), context);

/** Best-effort read and validate a JSON file; returns null if missing, unreadable, malformed, or schema-invalid. */
export const tryReadJsonFile = <S extends z.ZodType>(schema: S, file: string): z.infer<S> | null => {
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
    const r = schema.safeParse(raw);

    return r.success ? r.data : null;
};

/** Read a JSONL file, keeping lines that parse as JSON and satisfy `schema` (truncated/invalid lines skipped). */
export const readJsonLines = <S extends z.ZodType>(schema: S, file: string): z.infer<S>[] => {
    if (!fs.existsSync(file)) return [];
    const out: z.infer<S>[] = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let raw: unknown;
        try {
            raw = JSON.parse(line);
        } catch {
            continue;
        }
        const r = schema.safeParse(raw);
        if (r.success) out.push(r.data);
    }

    return out;
};

// ------------------------------------------------------------------ CLI argument helpers
/** Parse an integer CLI option inside [min, max], throwing PrepError(2) on invalid input. */
export const parseIntArg = (
    raw: string | undefined,
    name: string,
    opts: { default?: number; min?: number; max?: number } = {},
): number => {
    const n = raw === undefined ? opts.default : Number(raw);
    const min = opts.min ?? Number.MIN_SAFE_INTEGER;
    const max = opts.max ?? Number.MAX_SAFE_INTEGER;
    if (n === undefined || !Number.isInteger(n) || n < min || n > max) {
        const range =
            opts.min !== undefined && opts.max !== undefined
                ? `${opts.min} to ${opts.max}`
                : opts.min !== undefined
                  ? `>= ${opts.min}`
                  : opts.max !== undefined
                    ? `<= ${opts.max}`
                    : 'an integer';
        throw new PrepError(`${name} must be ${range}, not ${String(raw)}`, 2);
    }

    return n;
};

/** Parse a TCP port CLI option (1–65535), throwing PrepError(2) on invalid input. */
export const parsePortArg = (raw: string | undefined, name = '--port', dflt?: number): number =>
    parseIntArg(raw, name, { ...(dflt !== undefined ? { default: dflt } : {}), min: 1, max: 65535 });

/** Parse a string CLI option against a Zod enum schema, throwing PrepError(2) on unknown values. */
export const parseEnumArg = <T extends string>(
    schema: z.ZodEnum<Record<T, T>>,
    raw: string | undefined,
    name: string,
): T => {
    const r = schema.safeParse(raw);
    if (!r.success) throw new PrepError(`${name} must be one of ${schema.options.join(', ')}, not ${String(raw)}`, 2);

    return r.data;
};
