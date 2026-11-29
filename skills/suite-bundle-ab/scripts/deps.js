#!/usr/bin/env node
/**
 * yarn.lock helpers shared by ab.sh and build-one.js.
 *
 *   node deps.js hash <yarn.lock|->          stable hash of the npm resolutions (workspaces ignored)
 *   node deps.js diff <old.lock> <new.lock>  npm resolutions removed/added between two lockfiles
 *   node deps.js seed <yarn.lock> <cache> <source-cache>...
 *                                            clonefile the zips the lockfile resolves from other
 *                                            caches into <cache>; prints how many were copied
 *
 * Two revisions whose hashes match resolve every npm package identically, so one `node_modules`
 * serves both; a lockfile diff that only touches workspace entries does not change the hash.
 */
const fs = require('fs');
const crypto = require('crypto');

/** `name@version` for every npm (or patched npm) resolution; workspaces and links are skipped. */
const npmResolutions = lockText => {
    const out = new Set();
    for (const m of lockText.matchAll(/^ {2}resolution: "(.+)"$/gm)) {
        let locator = m[1];
        const patch = locator.indexOf('@patch:');
        if (patch > 0) locator = decodeURIComponent(locator.slice(patch + 7).split('#')[0]);
        const at = locator.lastIndexOf('@npm:');
        if (at <= 0) continue;
        out.add(`${locator.slice(0, at)}@${locator.slice(at + 5).split('::')[0]}`);
    }
    return out;
};

const nameOf = entry => entry.slice(0, entry.lastIndexOf('@'));

/**
 * Packages (`{ name, version }`) whose version the lockfile never resolves although it does resolve
 * the name — the signature of a `node_modules` installed for some other revision.
 */
const findStale = (lockText, packages) => {
    const resolved = npmResolutions(lockText);
    const names = new Set([...resolved].map(nameOf));
    return packages.filter(p => names.has(p.name) && !resolved.has(`${p.name}@${p.version}`));
};

/**
 * Copies into `cacheDir` every zip from `sourceDirs` whose `name-npm-version-` prefix the lockfile
 * resolves and that `cacheDir` does not hold yet (APFS clonefile when possible, so no extra space).
 * Yarn's cache filenames are `<name with / as ->-npm-<version>-<hash>-<checksum>.zip`.
 */
const seedCache = (lockText, cacheDir, sourceDirs) => {
    const path = require('path');
    const prefixes = new Set(
        [...npmResolutions(lockText)].map(entry => {
            const at = entry.lastIndexOf('@');
            return `${entry.slice(0, at).replace('/', '-')}-npm-${entry.slice(at + 1)}-`;
        }),
    );
    fs.mkdirSync(cacheDir, { recursive: true });
    const present = new Set(fs.readdirSync(cacheDir));
    let copied = 0;
    for (const dir of sourceDirs) {
        if (!fs.existsSync(dir)) continue;
        for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith('.zip') || present.has(file)) continue;
            const prefix = file.slice(0, file.lastIndexOf('-', file.lastIndexOf('-') - 1) + 1);
            if (!prefixes.has(prefix)) continue;
            const target = path.join(cacheDir, file);
            try {
                fs.copyFileSync(path.join(dir, file), target, fs.constants.COPYFILE_FICLONE);
            } catch {
                continue;
            }
            present.add(file);
            copied += 1;
        }
    }
    return copied;
};

const hash = lockText =>
    crypto
        .createHash('sha1')
        .update([...npmResolutions(lockText)].sort().join('\n'))
        .digest('hex')
        .slice(0, 12);

module.exports = { npmResolutions, findStale, hash, seedCache };

if (require.main === module) {
    const read = file => fs.readFileSync(file === '-' ? 0 : file, 'utf8');
    const [command, a, b] = process.argv.slice(2);
    if (command === 'hash' && a) {
        console.log(hash(read(a)));
    } else if (command === 'diff' && a && b) {
        const before = npmResolutions(read(a));
        const after = npmResolutions(read(b));
        const removed = [...before].filter(e => !after.has(e));
        const added = [...after].filter(e => !before.has(e));
        console.log(`npm resolutions: ${removed.length} removed, ${added.length} added`);
        for (const e of removed.slice(0, 10)) console.log(`  - ${e}`);
        for (const e of added.slice(0, 10)) console.log(`  + ${e}`);
    } else if (command === 'seed' && a && b) {
        console.log(seedCache(read(a), b, process.argv.slice(5)));
    } else {
        console.error(
            'usage: deps.js hash <yarn.lock|-> | deps.js diff <old.lock> <new.lock> | deps.js seed <yarn.lock> <cache> <source-cache>...',
        );
        process.exit(2);
    }
}
