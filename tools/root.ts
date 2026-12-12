/**
 * Shared `--root <dir>` CLI argument parsing for the check-* scripts so external skill repos can run them as a
 * devDependency against their own root.
 */
import path from 'node:path';

export const SELF_ROOT = path.resolve(import.meta.dirname, '..');

/** Parse optional `--root <dir>` (or `--root=<dir>`), defaulting to `SELF_ROOT`. Returns null after logging usage. */
export const parseRoot = (argv: string[]): string | null => {
    let root = SELF_ROOT;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i] ?? '';
        if (arg === '--root') {
            const next = argv[i + 1];
            if (!next || next.startsWith('-')) {
                console.error('usage: check [--root <dir>]');
                return null;
            }
            root = path.resolve(next);
            i += 1;
        } else if (arg.startsWith('--root=')) {
            const val = arg.slice('--root='.length);
            if (!val) {
                console.error('usage: check [--root <dir>]');
                return null;
            }
            root = path.resolve(val);
        } else {
            console.error(`unknown argument: ${arg}\nusage: check [--root <dir>]`);
            return null;
        }
    }
    return root;
};
