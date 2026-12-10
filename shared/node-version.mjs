// Node version preflight for shared/. Plain JavaScript on purpose: it has to run, and fail with a clear message, on a
// Node too old to strip the types from shared/*.ts (type stripping is on by default from Node 22.18).
//   node shared/node-version.mjs     exit 0 on a new enough Node, else prints why and exits 3
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MIN_NODE = '22.18.0';

/** Whether a version string (default: this process's) is at least MIN_NODE. */
export const nodeOk = (version = process.versions.node) => {
    const have = version.split('.').map(Number);
    const want = MIN_NODE.split('.').map(Number);
    for (let i = 0; i < want.length; i++) {
        if ((have[i] ?? 0) !== want[i]) return (have[i] ?? 0) > want[i];
    }

    return true;
};

export const nodeProblem = () =>
    nodeOk()
        ? null
        : `the suite skills' shared scripts need Node >= ${MIN_NODE} (they run TypeScript through Node's type ` +
          `stripping); this is ${process.version} at ${process.execPath}. Put a newer Node first on PATH ` +
          '(e.g. nvm use 24) and run the command again.';

const invokedDirectly = () => {
    try {
        return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
};

if (invokedDirectly()) {
    const problem = nodeProblem();
    if (problem) {
        console.error(`FATAL: ${problem}`);
        process.exit(3);
    }
}
