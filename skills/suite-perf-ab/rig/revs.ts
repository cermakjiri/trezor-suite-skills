/**
 * Pin the two revisions of a run: the target branch (side A) and the feature branch (side B), after
 * checking that the feature branch is up to date with its target. Writes run.json's `base` and
 * `sides.A/B.rev` (full SHAs), creating the run folder from rig/templates/ when it does not exist.
 *
 *   node revs.ts --run=<id> --pr=<number|url>                   base = the PR's target branch (gh)
 *   node revs.ts --run=<id> --branch=<name|sha> [--base=develop]
 *        [--accept-behind=replay|merge-base|merge-ref] [--also-pr=<n>[,<n>…]] [--no-fetch] [--repo=<checkout>]
 *        [--json]
 *
 * Up to date = every commit of the target branch's tip is in the feature branch (merge-base == tip):
 * then A = the target's tip, B = the head, exactly the branch's own commits apart. Behind = the target
 * moved on since the branch forked. Comparing the head with today's tip would then charge the
 * target's newer commits to the branch, and comparing with the old fork point measures the change on
 * a base that no longer exists — either can be inconclusive. So a branch that is behind stops here
 * (exit 3) with what moved on the target, and the advice to rebase first. Only on an explicit choice:
 *   --accept-behind=merge-base  A = the fork point, B = the head: the branch's own commits on its old
 *                               base (the report carries the caveat)
 *   --accept-behind=merge-ref   A = first parent, B = GitHub's refs/pull/<n>/merge: the PR applied to
 *                               the target as CI tests it (a PR only; not when it conflicts)
 *   --accept-behind=replay      A = the target's tip, B = the branch's own commits replayed onto it
 *                               (shared/builds.ts replayOnto, as suite-env's --rebased: the same inputs
 *                               always give the same commit). A conflict pins nothing and names it
 *                               (exit 3); then rebase, or --accept-behind=merge-base
 *
 * --also-pr=<n>[,<n>…] adds sides C, D, … for more PRs on the same target branch, each replayed onto
 * the same tip when it is behind (A must be that tip: up to date or --accept-behind=replay). Every
 * script but the report handles them; the report pairs A and B and says which sides it leaves out
 * (aggregate.ts has every side; rig/boot.ts --aggregate shows A against each).
 *
 * Fetches into the main checkout: origin/<base> and refs/perf-ab/pull/<n>/{head,merge} (a namespace
 * of the rig's own, so the commits stay reachable until the clones are built; cleanup.mjs --refs
 * drops it). Exit 0 pinned, 3 behind (nothing pinned), 2 error. Runs in the sandbox (network: github.com).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { replayOnto } from '../../../shared/builds.ts';
import { errorMessage } from '../../../shared/errors.ts';
import { parseJson, readJsonFile } from '../../../shared/parse.ts';
import {
    RIG,
    exists,
    git,
    isPlainRecord,
    list,
    log,
    mainCheckout,
    parseArgs,
    repoRoot,
    runDir,
    strArg,
    writeJson,
} from './lib.ts';
import {
    GhPrViewAlsoSchema,
    GhPrViewFullSchema,
    type RebasedInfo,
    type RunBase,
    RunFileSchema,
    type RunSide,
} from './schemas.ts';

const USAGE =
    'usage: node revs.ts --run=<id> (--pr=<number|url> | --branch=<name|sha>) [--base=develop] [--accept-behind=replay|merge-base|merge-ref] [--also-pr=<n>,…] [--no-fetch] [--repo=<checkout>] [--json]';

interface PrInfo {
    number: number;
    url: string;
    title?: string;
    headRefName?: string;
    headSha?: string;
    cross?: boolean;
    mergeable?: string;
    state?: string;
    draft?: boolean;
    baseRefName?: string;
}

interface PinTarget {
    rev: string;
    label: string;
    rebased?: RebasedInfo;
}

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const ACCEPT = strArg(args['acceptBehind']) ?? null;
if (ACCEPT && !['replay', 'merge-base', 'merge-ref'].includes(ACCEPT))
    throw new Error('--accept-behind is replay, merge-base or merge-ref');
const alsoPrRaw = strArg(args['alsoPr']);
const ALSO = list(args['alsoPr']).map(n => {
    const m = /(\d+)\/?$/.exec(n);
    if (!m?.[1]) throw new Error(`--also-pr=${alsoPrRaw ?? ''}: PR numbers, comma separated`);

    return Number(m[1]);
});
const runArg = strArg(args['run']);
const prArg = strArg(args['pr']);
const branchArg = strArg(args['branch']);
if (!runArg) throw new Error('--run=<id> is required');
if (!prArg && !branchArg) throw new Error('--pr=<number|url> or --branch=<name|sha> is required');

const baseRoot = repoRoot(strArg(args['repo']));
const repo = mainCheckout(baseRoot) || baseRoot;
const short = (s: string | null | undefined): string => (s ? s.slice(0, 10) : '–');
const tryGit = (argv: readonly string[]): string | null => {
    try {
        return git(argv, repo);
    } catch {
        return null;
    }
};
function fail(msg: string, code = 2): never {
    console.error(msg);
    process.exit(code);
}

// ------------------------------------------------------------------ the run folder
const dir = runDir(runArg);
const file = path.join(dir, 'run.json');
if (!exists(file)) {
    fs.mkdirSync(dir, { recursive: true });
    const tpl = readJsonFile(RunFileSchema, path.join(RIG, 'templates', 'run.json'));
    writeJson(file, { ...tpl, id: path.basename(dir) });
    if (!exists(path.join(dir, 'plan.json')))
        fs.copyFileSync(path.join(RIG, 'templates', 'plan.json'), path.join(dir, 'plan.json'));
    log(`created ${dir} (run.json, plan.json from rig/templates)`);
}
const run = readJsonFile(RunFileSchema, file);

// ------------------------------------------------------------------ what to compare
const slugOf = (): string => {
    const url = tryGit(['remote', 'get-url', 'origin']) ?? '';
    const m = /github\.com[:/]([^/]+\/[^/.]+?)(\.git)?$/.exec(url);

    return m?.[1] ?? 'trezor/trezor-suite';
};
let pr: PrInfo | null = null;
let base: string | null = strArg(args['base']) ?? null;
let headRef: string;
const refspecs: string[] = [];
if (prArg) {
    const m = /(?:github\.com\/([^/]+\/[^/]+)\/pull\/)?(\d+)\/?$/.exec(prArg);
    if (!m?.[2]) fail(`--pr=${prArg}: not a PR number or URL`);
    const slug = m[1] || slugOf();
    const number = Number(m[2]);
    const gh = spawnSync(
        'gh',
        [
            'pr',
            'view',
            String(number),
            '--repo',
            slug,
            '--json',
            'number,title,url,baseRefName,headRefName,headRefOid,isCrossRepository,mergeable,state,isDraft',
        ],
        { encoding: 'utf8' },
    );
    if (gh.status === 0) {
        const j = parseJson(GhPrViewFullSchema, gh.stdout, `gh pr view ${number}`);
        pr = {
            number,
            url: j.url,
            title: j.title,
            headRefName: j.headRefName,
            headSha: j.headRefOid,
            cross: j.isCrossRepository,
            mergeable: j.mergeable,
            state: j.state,
            draft: j.isDraft,
            baseRefName: j.baseRefName,
        };
        if (base && base !== j.baseRefName)
            log(`note: --base=${base} overrides the PR's target branch ${j.baseRefName}`);
        base = base || j.baseRefName;
    } else {
        pr = { number, url: `https://github.com/${slug}/pull/${number}` };
        base = base || 'develop';
        const errText = (gh.stderr || (gh.error ? errorMessage(gh.error) : '')).trim().split('\n')[0] ?? '';
        log(
            `warning: gh pr view failed (${errText}) — target branch assumed ${base}; pass --base if the PR targets another branch`,
        );
    }
    if (pr.state && pr.state !== 'OPEN') log(`note: PR #${number} is ${pr.state.toLowerCase()}`);
    headRef = `refs/perf-ab/pull/${number}/head`;
    refspecs.push(`+refs/pull/${number}/head:${headRef}`);
    if (ACCEPT === 'merge-ref') refspecs.push(`+refs/pull/${number}/merge:refs/perf-ab/pull/${number}/merge`);
} else {
    const branch = branchArg ?? '';
    base = base || 'develop';
    const name = branch.replace(/^origin\//, '');
    // a pushed branch is fetched (with --no-fetch: its remote-tracking ref as it is); a local one or a sha is taken as it is
    const remote =
        /^[\w./-]+$/.test(name) &&
        (args['noFetch']
            ? Boolean(tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]))
            : spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', name], { cwd: repo, encoding: 'utf8' })
                  .status === 0);
    if (remote) {
        headRef = `refs/remotes/origin/${name}`;
        refspecs.push(`+refs/heads/${name}:${headRef}`);
    } else {
        headRef = branch;
        if (!tryGit(['rev-parse', '--verify', `${headRef}^{commit}`]))
            fail(`--branch=${branch}: not on origin and not a local ref or commit`);
        log(
            `note: ${branch} is not a branch on origin — using the local ${tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${headRef}`]) ? 'branch' : 'revision'} as it is`,
        );
    }
}

const resolvedBase = base || 'develop';

// --also-pr: more PRs on the same target, their heads fetched like the first one's
const also = ALSO.map(number => {
    const gh = spawnSync(
        'gh',
        ['pr', 'view', String(number), '--repo', slugOf(), '--json', 'number,title,url,baseRefName,headRefName,state'],
        { encoding: 'utf8' },
    );
    if (gh.status !== 0) fail(`--also-pr=${number}: gh pr view failed (${gh.stderr.trim().split('\n')[0] ?? ''})`);
    const j = parseJson(GhPrViewAlsoSchema, gh.stdout, `gh pr view ${number}`);
    if (j.baseRefName !== resolvedBase)
        fail(`--also-pr=${number} targets ${j.baseRefName}, not ${resolvedBase}: the sides would not share a tip`);
    if (j.state !== 'OPEN') log(`note: PR #${number} is ${j.state.toLowerCase()}`);
    const ref = `refs/perf-ab/pull/${number}/head`;
    refspecs.push(`+refs/pull/${number}/head:${ref}`);

    return { number, ref, url: j.url, title: j.title, headRefName: j.headRefName };
});
// a base on origin is fetched; a local-only branch (a stacked, unpushed base) is taken as it is
const baseOnOrigin = args['noFetch']
    ? Boolean(tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${resolvedBase}`]))
    : spawnSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', resolvedBase], {
          cwd: repo,
          encoding: 'utf8',
      }).status === 0;
const baseLocal = !baseOnOrigin && Boolean(tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${resolvedBase}`]));
const baseRef = baseLocal ? `refs/heads/${resolvedBase}` : `refs/remotes/origin/${resolvedBase}`;
if (baseLocal) log(`note: base ${resolvedBase} is not a branch on origin — using the local branch as it is`);
else refspecs.unshift(`+refs/heads/${resolvedBase}:${baseRef}`);

// ------------------------------------------------------------------ fetch
let fetchedAt: string | null = null;
if (!args['noFetch'] && refspecs.length) {
    // a parallel run fetching into the same checkout can hold a ref lock for a moment: retry once
    for (let attempt = 0; attempt < 2; attempt++) {
        // explicit refspecs only, and the user's FETCH_HEAD left alone
        const r = spawnSync('git', ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', 'origin', ...refspecs], {
            cwd: repo,
            encoding: 'utf8',
        });
        if (r.status === 0) {
            fetchedAt = new Date().toISOString();
            break;
        }
        if (attempt)
            fail(
                `git fetch origin ${refspecs.join(' ')} failed:\n${r.stderr.trim()}${ACCEPT === 'merge-ref' ? '\n(no merge ref: the PR conflicts with its target, or GitHub has not computed it yet)' : ''}`,
            );
    }
}
const head = tryGit(['rev-parse', '--verify', `${headRef}^{commit}`]);
const tip = tryGit(['rev-parse', '--verify', `${baseRef}^{commit}`]);
if (!head) fail(`cannot resolve ${headRef}${args['noFetch'] ? ' (--no-fetch: fetch it first)' : ''}`);
if (!tip) fail(`cannot resolve origin/${resolvedBase}${args['noFetch'] ? ' (--no-fetch: fetch it first)' : ''}`);
if (pr?.headSha && pr.headSha !== head)
    log(
        `note: GitHub reported head ${short(pr.headSha)}, the fetch got ${short(head)} (a push in between?) — pinning the fetched one`,
    );
const mergeBase = tryGit(['merge-base', tip, head]);
if (!mergeBase) fail(`${short(head)} and origin/${resolvedBase} share no history`);
const behind = Number(git(['rev-list', '--count', `${head}..${tip}`], repo));
const ahead = Number(git(['rev-list', '--count', `${tip}..${head}`], repo));
const what = pr ? `PR #${pr.number}${pr.headRefName ? ` ${pr.headRefName}` : ''}` : (branchArg ?? '');
log(
    `${what} → ${resolvedBase} · head ${short(head)} · ${ahead} commit${ahead === 1 ? '' : 's'} of its own${pr?.mergeable ? ` · ${pr.mergeable.toLowerCase()}` : ''}${pr?.draft ? ' · draft' : ''}`,
);
log(
    `base ${baseLocal ? '' : 'origin/'}${resolvedBase} @ ${short(tip)}${baseLocal ? ' (local branch)' : fetchedAt ? ' (just fetched)' : ' (not fetched: --no-fetch)'} · merge-base ${short(mergeBase)}`,
);
if (!ahead)
    fail(
        `${what} has no commits on top of origin/${resolvedBase}: nothing to compare (merged already, or the wrong branch?)`,
    );

// ------------------------------------------------------------------ what moved on the target
const appPath = (f: string): boolean =>
    !/^(suite-native|docs|skills|\.github|\.husky|\.claude)\//.test(f) &&
    !/\.(md|mdx|snap)$/.test(f) &&
    !/(\.test|\.spec)\.[jt]sx?$|\/(__tests__|e2e|tests?)\//.test(f);
const changed = (a: string, b: string): string[] =>
    (tryGit(['diff', '--name-only', a, b]) ?? '').split('\n').filter(Boolean);
const baseInfo: RunBase = {
    branch: resolvedBase,
    tip,
    mergeBase,
    behind,
    ahead,
    checkedAt: new Date().toISOString(),
    fetchedAt,
    pr: pr
        ? {
              number: pr.number,
              url: pr.url,
              title: pr.title ?? null,
              headRefName: pr.headRefName ?? null,
              cross: pr.cross ?? null,
              mergeable: pr.mergeable ?? null,
          }
        : null,
    head,
};
if (behind) {
    const moved = changed(mergeBase, tip);
    const ours = new Set(changed(mergeBase, head));
    // files both sides touched, app code only: where the target's newer commits can interact with the branch
    const overlap = moved.filter(f => ours.has(f) && appPath(f));
    const app = moved.filter(appPath);
    baseInfo.movedFiles = moved.length;
    baseInfo.movedAppFiles = app.length;
    baseInfo.overlap = overlap.slice(0, 20);
    baseInfo.lockfile = moved.includes('yarn.lock');
    const newest = (tryGit(['log', '--format=%h %s', '-n', '4', `${mergeBase}..${tip}`]) ?? '')
        .split('\n')
        .filter(Boolean);
    log(
        `BEHIND: ${behind} commit${behind === 1 ? '' : 's'} on ${resolvedBase} are not in the branch — ${moved.length} files changed there since the merge-base, ${app.length} of them app code${overlap.length ? `, ${overlap.length} also changed by the branch (${overlap.slice(0, 4).join(', ')}${overlap.length > 4 ? ', …' : ''})` : ''}${baseInfo.lockfile ? '; yarn.lock moved' : ''}`,
    );
    for (const l of newest) log(`   ${l.slice(0, 110)}`);
}

// ------------------------------------------------------------------ decide
let A: PinTarget;
let B: PinTarget;
let mode: string;
if (!behind) {
    mode = 'tip';
    A = { rev: tip, label: resolvedBase };
    B = { rev: head, label: pr ? `PR #${pr.number}` : (branchArg ?? '') };
} else if (ACCEPT === 'replay') {
    let replayed: string;
    try {
        replayed = replayOnto(repo, mergeBase, head, tip);
    } catch (e) {
        console.error(
            [
                `${what} does not replay onto origin/${resolvedBase} ${short(tip)} without a conflict:`,
                `  ${errorMessage(e).replace(/\n/g, '\n  ')}`,
                '→ Rebase the branch (resolving the conflict) and pin again, or measure its own commits on its old base:',
                '    --accept-behind=merge-base   (caveat in the report)',
            ].join('\n'),
        );
        process.exit(3);
    }
    mode = 'replay';
    A = { rev: tip, label: resolvedBase };
    B = {
        rev: replayed,
        label: `${pr ? `PR #${pr.number}` : (branchArg ?? '')} rebased`,
        rebased: { head, onto: tip },
    };
    baseInfo.replayed = replayed;
    log(
        `accepted: the branch's ${ahead} commit${ahead === 1 ? '' : 's'} replayed onto origin/${resolvedBase} ${short(tip)} (B = ${short(replayed)}, A = the tip): what a rebase without conflicts gives, a commit nobody pushed`,
    );
} else if (ACCEPT === 'merge-base') {
    mode = 'merge-base';
    A = { rev: mergeBase, label: `${resolvedBase} (merge-base)` };
    B = { rev: head, label: pr ? `PR #${pr.number}` : (branchArg ?? '') };
    log(
        `accepted: measuring the branch's own commits on its old base (A = merge-base ${short(mergeBase)}); the report says it is ${behind} behind`,
    );
} else if (ACCEPT === 'merge-ref') {
    if (!pr) fail('--accept-behind=merge-ref needs --pr (GitHub computes the merge ref per PR)');
    if (pr.mergeable === 'CONFLICTING')
        fail(`PR #${pr.number} conflicts with ${resolvedBase}: there is no merge ref — the branch has to be rebased`);
    const mergeSha = tryGit(['rev-parse', '--verify', `refs/perf-ab/pull/${pr.number}/merge^{commit}`]);
    if (!mergeSha) fail(`no refs/pull/${pr.number}/merge fetched`);
    const [, p1, p2] = git(['rev-list', '--parents', '-n', '1', mergeSha], repo).split(' ');
    if (!p1 || !p2) fail(`merge ref ${short(mergeSha)} does not have two parents`);
    if (p2 !== head)
        fail(
            `GitHub's merge ref ${short(mergeSha)} was made for head ${short(p2)}, not ${short(head)} — it is recomputed when the PR is viewed (gh pr view ${pr.number}); try again in a minute`,
        );
    const lag = Number(git(['rev-list', '--count', `${p1}..${tip}`], repo));
    mode = 'merge-ref';
    A = { rev: p1, label: `${resolvedBase} (merge ref parent)` };
    B = { rev: mergeSha, label: `PR #${pr.number} merged into ${resolvedBase}` };
    baseInfo.mergeRef = mergeSha;
    baseInfo.mergeRefBase = p1;
    baseInfo.mergeRefLag = lag;
    log(
        `accepted: GitHub's merge of PR #${pr.number} into ${resolvedBase} (B = ${short(mergeSha)}, A = its first parent ${short(p1)}${lag ? `, ${lag} commits behind origin/${resolvedBase}` : ', the current tip'})`,
    );
} else {
    baseInfo.state = 'behind';
    run.base = baseInfo;
    writeJson(file, run);
    console.log(
        [
            '',
            `→ Rebase the branch onto origin/${resolvedBase} first${pr?.cross ? ' (the author has to: it comes from a fork)' : ''}, then pin again. Measured as it stands, the`,
            `  result can be inconclusive: against today's ${resolvedBase} the PR would be charged with ${behind} commits it does not`,
            '  contain, and against its fork point the change is measured on a base that no longer exists.',
            '  Without a rebase, only on an explicit choice:',
            `    --accept-behind=replay       the branch's own commits replayed onto origin/${resolvedBase}'s tip (a rebase without conflicts)`,
            "    --accept-behind=merge-base   the branch's own commits on its old base (caveat in the report)",
            pr?.mergeable === 'CONFLICTING'
                ? `    (no merge ref: PR #${pr.number} conflicts with ${resolvedBase})`
                : pr
                  ? `    --accept-behind=merge-ref    GitHub's merge of the PR into ${resolvedBase}, as CI tests it`
                  : null,
        ]
            .filter((l): l is string => l !== null)
            .join('\n'),
    );
    process.exit(3);
}

// ------------------------------------------------------------------ more PRs on the same tip
const extra: Record<string, PinTarget> = {};
if (also.length && mode !== 'tip' && mode !== 'replay')
    fail(`--also-pr needs A to be origin/${resolvedBase}'s tip: the branch up to date, or --accept-behind=replay`);
for (const [i, p] of also.entries()) {
    const key = String.fromCharCode(67 + i);
    const h = tryGit(['rev-parse', '--verify', `${p.ref}^{commit}`]);
    if (!h) fail(`cannot resolve ${p.ref}${args['noFetch'] ? ' (--no-fetch: fetch it first)' : ''}`);
    const mb = tryGit(['merge-base', tip, h]);
    if (!mb) fail(`PR #${p.number} shares no history with origin/${resolvedBase}`);
    const late = Number(git(['rev-list', '--count', `${h}..${tip}`], repo));
    let rev = h;
    if (late) {
        try {
            rev = replayOnto(repo, mb, h, tip);
        } catch (e) {
            fail(`PR #${p.number} does not replay onto origin/${resolvedBase} ${short(tip)}: ${errorMessage(e)}`, 3);
        }
    }
    extra[key] = {
        rev,
        label: `PR #${p.number}${late ? ' rebased' : ''}`,
        ...(late ? { rebased: { head: h, onto: tip } } : {}),
    };
    const alsoList = (baseInfo.also ??= []);
    alsoList.push({ key, pr: p.number, url: p.url, head: h, mergeBase: mb, behind: late, rev });
    log(
        `${key}: PR #${p.number} ${p.headRefName || ''} · head ${short(h)}${late ? ` · ${late} behind, replayed onto the tip: ${short(rev)}` : ' · up to date'}`,
    );
}

// ------------------------------------------------------------------ write run.json
baseInfo.mode = mode;
baseInfo.state = behind ? 'behind-accepted' : 'up-to-date';
// a side whose revision changed loses what build.ts derived from the old one
const BUILT = new Set(['sha', 'buildSha', 'web', 'desktop', 'clone', 'profile', 'fingerprint', 'bridgePort']);
const SKIP_PIN = new Set(['rev', 'label', 'url', 'rebased']);
const pin = (key: string, s: PinTarget): RunSide => {
    const old: RunSide = run.sides[key] ?? {};
    const keep: Record<string, unknown> = Object.fromEntries(
        Object.entries(old).filter(([k]) => !SKIP_PIN.has(k) && (old.rev === s.rev || !BUILT.has(k))),
    );
    // template placeholders are not markers
    if (isPlainRecord(keep['markers']) && Object.keys(keep['markers']).some(k => k.startsWith('<')))
        delete keep['markers'];

    return {
        ...keep,
        label: s.label,
        rev: s.rev,
        ...(s.rebased ? { rebased: s.rebased } : {}),
    };
};
// sides an earlier --also-pr pinned and this pin does not: they would be measured against the new A on their old tip
const before = run.base?.also ? run.base.also.map(a => a.key) : [];
const sides: Record<string, RunSide> = { ...run.sides };
for (const k of before)
    if (!extra[k] && sides[k]) {
        delete sides[k];
        log(`dropped side ${k} (an earlier --also-pr pinned it on ${short(run.base?.tip)})`);
    }
const others = Object.keys(sides).filter(k => !['A', 'B'].includes(k) && !extra[k]);
if (others.length)
    log(
        `note: side${others.length > 1 ? 's' : ''} ${others.join(', ')} ${others.length > 1 ? 'are' : 'is'} not pinned by revs.ts and stay${others.length > 1 ? '' : 's'} as written (a variant, a hand-picked commit): check ${others.length > 1 ? 'they still fit' : 'it still fits'} the new A`,
    );
run.sides = {
    ...sides,
    A: pin('A', A),
    B: pin('B', B),
    ...Object.fromEntries(Object.entries(extra).map(([k, s]) => [k, pin(k, s)])),
};
run.base = baseInfo;
if (pr) {
    run.pr = pr.url;
    if (!run.title || run.title.includes('<')) run.title = `PR #${pr.number}${pr.title ? ` — ${pr.title}` : ''}`;
}
if (!run.id || run.id.includes('<')) run.id = path.basename(dir);
writeJson(file, run);
log(
    `pinned ${path.basename(dir)}: A ${short(A.rev)} (${A.label}) · B ${short(B.rev)} (${B.label})${Object.entries(
        extra,
    )
        .map(([k, s]) => ` · ${k} ${short(s.rev)} (${s.label})`)
        .join('')} · ${behind ? `behind ${behind}, accepted as ${mode}` : 'up to date'}`,
);
log(`next: node ${path.join(RIG, 'build.ts')} --run=${path.basename(dir)} --targets=${run.target || 'web'}`);
if (args['json'])
    console.log(
        JSON.stringify(
            {
                base: run.base,
                sides: Object.fromEntries(['A', 'B', ...Object.keys(extra)].map(k => [k, run.sides[k]])),
            },
            null,
            1,
        ),
    );
