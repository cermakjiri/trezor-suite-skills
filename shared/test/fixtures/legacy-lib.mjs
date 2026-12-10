// The rig/lib.mjs helpers legacy-locks.mjs imports, as they were.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const home = () => process.env.PERF_AB_HOME || path.join(os.homedir(), '.local', 'share', 'suite-perf-ab');
export const sleep = ms => delay(ms);
export const exists = f => fs.existsSync(f);
export const tryJson = f => {
    try {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
        return null;
    }
};
export const alive = pid => {
    if (!pid) return null;
    try {
        process.kill(pid, 0);

        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
};
