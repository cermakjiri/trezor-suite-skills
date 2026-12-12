// @ts-check
// Node version and runtime-dependency preflight for shared/. Plain JavaScript on purpose: it has to run, and fail with
// a clear message, on a Node older than MIN_NODE (or too old to strip types from shared/*.ts) or in a fresh worktree
// whose node_modules have not been installed yet.
//   node shared/node-version.mjs     exit 0 when Node and runtime deps are ready, else prints why and exits 3
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_NODE = '26.14.0';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Whether a version string (default: this process's) is at least MIN_NODE.
 * @param {string} [version]
 * @returns {boolean}
 */
export const nodeOk = (version = process.versions.node) => {
    const have = version.split('.').map(Number);
    const want = MIN_NODE.split('.').map(Number);
    for (let i = 0; i < want.length; i++) {
        if ((have[i] ?? 0) !== want[i]) return (have[i] ?? 0) > (want[i] ?? 0);
    }

    return true;
};

/** @returns {string | null} */
export const nodeProblem = () =>
    nodeOk()
        ? null
        : `the suite skills' shared scripts need Node >= ${MIN_NODE} (they run TypeScript through Node's type ` +
          `stripping); this is ${process.version} at ${process.execPath}. Put a newer Node first on PATH ` +
          '(e.g. nvm use 26) and run the command again.';

/**
 * Whether the sole runtime dependency (zod) is installed under `root/node_modules`.
 * @param {string} [root]
 * @returns {string | null}
 */
export const depsProblem = (root = REPO_ROOT) =>
    existsSync(path.join(root, 'node_modules', 'zod', 'package.json'))
        ? null
        : `missing runtime dependency zod in ${root}/node_modules: run \`pnpm install\` in ${root} and try again.`;

/** @returns {boolean} */
const invokedDirectly = () => {
    try {
        return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
};

if (invokedDirectly()) {
    const problem = nodeProblem() ?? depsProblem();
    if (problem) {
        console.error(`FATAL: ${problem}`);
        process.exit(3);
    }
}
