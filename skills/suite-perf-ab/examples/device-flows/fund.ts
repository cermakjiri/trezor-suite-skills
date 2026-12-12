/**
 * Fund the <passphrase> wallet on the local regtest chain of trezor-user-env, so every session
 * of the run syncs the same small wallet. One confirmed transaction per call (the controller mines
 * a block after each send).
 *
 * Usage: node fund.ts <accounts.json> <plan>   plan: "regtest/normal/0:30,regtest/taproot/0:4"
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

import { parseJson, readJsonFile } from '../../../../shared/parse.ts';

interface TenvController {
    send: (type: string, params?: Record<string, unknown>) => Promise<unknown>;
    close: () => void;
}
interface TenvModule {
    controller: () => Promise<TenvController>;
}
const isTenvModule = (v: unknown): v is TenvModule =>
    typeof v === 'object' && v !== null && 'controller' in v && typeof v.controller === 'function';

const RegtestAccountsSchema = z.array(
    z.object({
        k: z.string(),
        unused: z.array(z.string()).min(1),
    }),
);

const BlockbookApiSchema = z.object({
    blockbook: z.object({
        bestHeight: z.number(),
        inSync: z.boolean(),
    }),
});

const loadTenv = async (): Promise<TenvModule> => {
    const candidates = [
        path.resolve(import.meta.dirname, '../../rig/tenv.ts'),
        path.join(os.homedir(), '.claude/skills/suite-perf-ab/rig/tenv.ts'),
        path.join(os.homedir(), '.copilot/skills/suite-perf-ab/rig/tenv.ts'),
    ];
    const target = candidates.find(p => fs.existsSync(p)) ?? candidates[1] ?? candidates[0];
    if (!target) throw new Error('unable to locate suite-perf-ab/rig/tenv.ts');
    const mod: unknown = await import(pathToFileURL(target).href);
    if (!isTenvModule(mod)) throw new Error(`${target} does not export controller()`);

    return mod;
};

const main = async (): Promise<void> => {
    const [, , file, plan] = process.argv;
    if (!file || !plan) {
        console.error('usage: node fund.ts <accounts.json> <plan>   plan: "regtest/normal/0:30,regtest/taproot/0:4"');
        process.exit(2);
    }
    const accounts = readJsonFile(RegtestAccountsSchema, file);
    const tenv = await loadTenv();
    const c = await tenv.controller();
    const done: string[] = [];
    try {
        for (const item of plan.split(',')) {
            const [key, count] = item.split(':');
            if (!key || !count) throw new Error(`invalid plan item ${item} (expected <accountKey>:<count>)`);
            const acc = accounts.find(a => a.k === key);
            if (!acc) throw new Error(`no account ${key} in ${file}`);
            const n = Number(count);
            if (!Number.isInteger(n) || n < 0) throw new Error(`invalid count ${count} for ${key}`);
            for (let i = 0; i < n; i++) {
                const address = acc.unused[i % Math.min(20, acc.unused.length)];
                if (!address) throw new Error(`no unused address at index ${i} for ${key}`);
                // 0.05 … 1.24 BTC, different for every transaction
                const btc_amount = Number((0.05 + ((i * 37 + key.length * 11) % 120) / 100).toFixed(2));
                await c.send('regtest-send-to-address', { btc_amount, address });
                done.push(`${key} ${address.slice(0, 14)}… ${btc_amount}`);
            }
        }
        await c.send('regtest-mine-blocks', { block_amount: 3 });
    } finally {
        c.close();
    }
    console.log(`${done.length} transactions sent and confirmed`);
    console.log(done.filter((_, i) => i < 3 || i > done.length - 3).join('\n'));
    const resp = await fetch('http://127.0.0.1:19121/api/v2');
    if (!resp.ok) throw new Error(`blockbook /api/v2 returned HTTP ${resp.status}`);
    const bb = parseJson(BlockbookApiSchema, await resp.text(), 'blockbook /api/v2');
    console.log(`chain height ${bb.blockbook.bestHeight}, in sync ${bb.blockbook.inSync}`);
    process.exit(0);
};

if (import.meta.main) await main();
