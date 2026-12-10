/**
 * Fund the <passphrase> wallet on the local regtest chain of trezor-user-env, so every session
 * of the run syncs the same small wallet. One confirmed transaction per call (the controller mines
 * a block after each send).
 *
 * Usage: node fund.mjs <accounts.json> <plan>   plan: "regtest/normal/0:30,regtest/taproot/0:4"
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tenv = await import(path.join(os.homedir(), '.claude/skills/suite-perf-ab/rig/tenv.mjs'));
const [, , file, plan] = process.argv;
const accounts = JSON.parse(fs.readFileSync(file, 'utf8'));
const c = await tenv.controller();
const done = [];
for (const item of plan.split(',')) {
    const [key, count] = item.split(':');
    const acc = accounts.find(a => a.k === key);
    if (!acc) throw new Error(`no account ${key} in ${file}`);
    for (let i = 0; i < Number(count); i++) {
        const address = acc.unused[i % 20];
        // 0.05 … 1.24 BTC, different for every transaction
        const btc_amount = Number((0.05 + ((i * 37 + key.length * 11) % 120) / 100).toFixed(2));
        await c.send('regtest-send-to-address', { btc_amount, address });
        done.push(`${key} ${address.slice(0, 14)}… ${btc_amount}`);
    }
}
await c.send('regtest-mine-blocks', { block_amount: 3 });
c.close();
console.log(`${done.length} transactions sent and confirmed`);
console.log(done.filter((_, i) => i < 3 || i > done.length - 3).join('\n'));
const bb = await fetch('http://127.0.0.1:19121/api/v2').then(r => r.json());
console.log(`chain height ${bb.blockbook.bestHeight}, in sync ${bb.blockbook.inSync}`);
process.exit(0);
