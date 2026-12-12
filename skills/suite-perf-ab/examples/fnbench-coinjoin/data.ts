// Synthetic coinjoin account for getAccountInfo: real regtest segwit addresses (derived once with the
// bundle's own CoinjoinAddressController, cached in fnbench's cache dir) and wide `joint` transactions
// where most inputs/outputs are foreign and a few are owned. Deterministic: one shape, one input.
import fs from 'node:fs';
import path from 'node:path';

export interface CoinjoinShape {
    T: number;
    V: number;
    receive: number;
    change: number;
}

export interface CoinjoinPrederivedAddress {
    address: string;
    path: string;
}

export interface CoinjoinAddressCache {
    receive: CoinjoinPrederivedAddress[];
    change: CoinjoinPrederivedAddress[];
}

export interface CoinjoinMod {
    CoinjoinAddressController: new (
        xpub: string,
        network: unknown,
        opts: { blockHash: string; blockHeight: number; receiveCount: number; changeCount: number },
    ) => { receive: readonly CoinjoinPrederivedAddress[]; change: readonly CoinjoinPrederivedAddress[] };
    SEGWIT_XPUB: string;
    networks: { regtest: unknown };
    getAccountInfo: (input: CoinjoinInput) => CoinjoinOutput;
}

export interface CoinjoinMakeInputCtx {
    mod: CoinjoinMod;
    size: string;
    cacheDir: string;
}

export interface CoinjoinTxEntry {
    n: number;
    addresses: string[];
    isAddress: true;
    isAccountOwned: true | undefined;
    value: string;
    txid?: string;
    vout?: number;
}

export interface CoinjoinTx {
    type: 'joint';
    txid: string;
    blockHeight: number;
    blockTime: number;
    amount: string;
    fee: string;
    targets: never[];
    tokens: never[];
    internalTransfers: never[];
    details: {
        vin: CoinjoinTxEntry[];
        vout: CoinjoinTxEntry[];
        size: number;
        totalInput: string;
        totalOutput: string;
    };
}

export interface CoinjoinInput {
    descriptor: string;
    transactions: CoinjoinTx[];
    network: unknown;
    checkpoint: { blockHash: string; blockHeight: number; receiveCount: number; changeCount: number };
    cache: {
        receivePrederived: CoinjoinPrederivedAddress[];
        changePrederived: CoinjoinPrederivedAddress[];
    };
}

export interface CoinjoinOutput {
    addresses: { used: readonly unknown[] };
    utxo: readonly unknown[];
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const parseAddressList = (v: unknown): CoinjoinPrederivedAddress[] | null => {
    if (!Array.isArray(v)) return null;
    const out: CoinjoinPrederivedAddress[] = [];
    for (const item of v) {
        if (!isRec(item) || typeof item['address'] !== 'string' || typeof item['path'] !== 'string') return null;
        out.push({ address: item['address'], path: item['path'] });
    }

    return out;
};

const parseAddressCache = (raw: unknown): CoinjoinAddressCache | null => {
    if (!isRec(raw)) return null;
    const receive = parseAddressList(raw['receive']);
    const change = parseAddressList(raw['change']);
    if (!receive || !change) return null;

    return { receive, change };
};

const rng = (initial: number): (() => number) => {
    let seed = initial;

    return () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;

        return seed / 2 ** 32;
    };
};

const prederive = (
    mod: CoinjoinMod,
    cacheDir: string,
    receiveCount: number,
    changeCount: number,
): CoinjoinAddressCache => {
    const file = path.join(cacheDir, `coinjoin-addresses-${receiveCount}-${changeCount}.json`);
    if (fs.existsSync(file)) {
        const cached = parseAddressCache(JSON.parse(fs.readFileSync(file, 'utf8')));
        if (cached) return cached;
    }
    const ctl = new mod.CoinjoinAddressController(mod.SEGWIT_XPUB, mod.networks.regtest, {
        blockHash: 'x',
        blockHeight: 1,
        receiveCount,
        changeCount,
    });
    const strip = (list: readonly CoinjoinPrederivedAddress[]): CoinjoinPrederivedAddress[] =>
        list.map(({ address, path: p }) => ({ address, path: p }));
    const out: CoinjoinAddressCache = { receive: strip(ctl.receive), change: strip(ctl.change) };
    fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(out));
    fs.renameSync(`${file}.${process.pid}`, file);

    return out;
};

// shape: T confirmed txs, V inputs+outputs per tx, receive/change address counts
export const makeInput = (
    { T, V, receive: receiveCount, change: changeCount }: CoinjoinShape,
    { mod, cacheDir }: CoinjoinMakeInputCtx,
): CoinjoinInput => {
    const cache = prederive(mod, cacheDir, receiveCount, changeCount);
    const rand = rng(T * 7919 + V);
    let foreign = 0;
    const foreignAddress = (): string => `bcrt1qforeign${(foreign++).toString(36).padStart(28, '0')}`;
    const vv = (
        n: number,
        address: string,
        value: number,
        owned: boolean,
        extra?: { txid: string; vout: number },
    ): CoinjoinTxEntry => ({
        n,
        addresses: [address],
        isAddress: true,
        isAccountOwned: owned ? true : undefined,
        value: String(value),
        ...extra,
    });

    const unspent: { txid: string; vout: number; value: number; address: string }[] = [];
    const txs: CoinjoinTx[] = [];
    for (let t = 0; t < T; t++) {
        const txid = t.toString(16).padStart(64, '0');
        const nIn = V / 2;
        const nOut = V - nIn;
        const vin: CoinjoinTxEntry[] = [];
        const vout: CoinjoinTxEntry[] = [];
        // 1–2 owned inputs spending earlier owned outputs (the first round comes from a receive address)
        const ownedIn = Math.min(unspent.length, 1 + Math.floor(rand() * 2));
        let sent = 0;
        for (let i = 0; i < ownedIn; i++) {
            const u = unspent.splice(Math.floor(rand() * unspent.length), 1)[0];
            if (!u) continue;
            sent += u.value;
            vin.push(vv(vin.length, u.address, u.value, true, { txid: u.txid, vout: u.vout }));
        }
        if (!ownedIn) {
            const recv = cache.receive[t % cache.receive.length];
            if (!recv) throw new Error('prederive returned no receive addresses');
            vin.push(vv(0, foreignAddress(), 500000, false, { txid: 'f'.repeat(64), vout: t }));
            vout.push(vv(0, recv.address, 400000, true));
            unspent.push({ txid, vout: 0, value: 400000, address: recv.address });
        }
        while (vin.length < nIn) {
            const value = 100000 + Math.floor(rand() * 900000);
            vin.push(vv(vin.length, foreignAddress(), value, false, { txid: 'e'.repeat(64), vout: vin.length }));
        }
        // 2–4 owned outputs to change addresses (cycled), the rest foreign
        const ownedOut = 2 + Math.floor(rand() * 3);
        let received = 0;
        for (let i = 0; i < ownedOut; i++) {
            const chg = cache.change[(t * 4 + i) % cache.change.length];
            if (!chg) throw new Error('prederive returned no change addresses');
            const value = 50000 + Math.floor(rand() * 200000);
            received += value;
            unspent.push({ txid, vout: vout.length, value, address: chg.address });
            vout.push(vv(vout.length, chg.address, value, true));
        }
        while (vout.length < nOut) {
            vout.push(vv(vout.length, foreignAddress(), 50000 + Math.floor(rand() * 200000), false));
        }
        txs.push({
            type: 'joint',
            txid,
            blockHeight: t + 1,
            blockTime: 1700000000 + t * 600,
            amount: String(received - sent),
            fee: '0',
            targets: [],
            tokens: [],
            internalTransfers: [],
            details: { vin, vout, size: V * 60, totalInput: '0', totalOutput: '0' },
        });
    }

    return {
        descriptor: mod.SEGWIT_XPUB,
        transactions: txs,
        network: mod.networks.regtest,
        checkpoint: { blockHash: 'x', blockHeight: T, receiveCount, changeCount },
        cache: { receivePrederived: cache.receive, changePrederived: cache.change },
    };
};

// what the table prints next to the shape (from the reference variant's output)
export const describe = (input: CoinjoinInput, output: CoinjoinOutput): Record<string, number> => ({
    addresses: input.cache.receivePrederived.length + input.cache.changePrederived.length,
    used: output.addresses.used.length,
    utxo: output.utxo.length,
});
