/**
 * Build a self-contained HTML report (inline CSS and SVG, Google Fonts only) from a run's
 * summary.json, its session files and an optional narrative.json written by the agent.
 *
 *   node report.ts --run=<name|dir> [--narrative=<file>] [--out=<file.html>] [--main=<pass>] [--text]
 *
 * --text also writes report.txt next to it: every visible text of the page (verdict cards, findings,
 * sections, every table as rows, controls, rig health, caveats, method; the session medians of the
 * strip charts from their tooltips) and then every href/src URL and any <script> in the HTML — no CSS
 * or SVG markup. Review that file before publishing instead of reading the HTML (~4x smaller).
 *
 * narrative.json (all optional): { "title", "pageTitle", "summary", "verdicts": [{ "label", "big",
 * "from", "why", "tone": "better|worse|tradeoff|flat" }], "findings": [html], "caveats": [html],
 * "sections": [{ "title", "html" }], "passLabels": { "<pass>": "label" }, "metricLabels": {},
 * "inputSizes": { "n": html, "rows": [{ "case", "n", "source", "measured", "effect" }], "growth": html } }
 * inputSizes becomes the "Input sizes in real use" section (after the findings): what one unit of size
 * is, the sizes real use produces with where each comes from, which pass or size stands for it and
 * what the change does there, then how n grows. Without it the caveats say the sizes are unstated.
 * Without verdicts, cards are generated from the scenario's first four headline metrics in the
 * main pass: the first timing pass (lib.ts passRole) or --main; with none, "no timing pass yet".
 * Publish the page with the Artifact tool (load the artifact-design skill first).
 */
import fs from 'node:fs';
import path from 'node:path';

import { readJsonFile, tryReadJsonFile } from '../../../shared/parse.ts';
import { bundlesText } from './bundlediff.ts';
import { compilerText } from './fingerprint.ts';
import {
    CALL_P,
    RIG,
    called,
    controlText,
    controlVerdict,
    countKeys,
    exists,
    importScenario,
    isMs,
    loadRun,
    median,
    parseArgs,
    passRole,
    resolveScenarioFile,
    strArg,
    verdictMetrics,
} from './lib.ts';
import {
    type DiscoverySummary,
    FailedPassesFileSchema,
    type Narrative,
    NarrativeSchema,
    type NarrativeVerdict,
    PlanStatusSchema,
    type Role,
    type ScenarioModule,
    SummaryFileSchema,
    type SummaryMetricDelta,
    type SummaryMetricSide,
    type SummaryRate,
    type SummaryRunSide,
    type SummarySession,
    metricDelta,
    metricSide,
} from './schemas.ts';

const USAGE =
    'usage: node report.ts --run=<name|dir> [--narrative=<file>] [--out=<file.html>] [--main=<pass>] [--text]';

const args = parseArgs();
if (args['help']) {
    console.log(USAGE);
    process.exit(0);
}

const run = loadRun(strArg(args['run']));
const S = readJsonFile(SummaryFileSchema, path.join(run.dir, 'summary.json'));
const narrArg = strArg(args['narrative']);
const narrFile = narrArg ? path.resolve(narrArg) : path.join(run.dir, 'narrative.json');
const N: Narrative = exists(narrFile) ? readJsonFile(NarrativeSchema, narrFile) : {};
let scenario: ScenarioModule = {};
try {
    scenario = await importScenario(resolveScenarioFile(run.dir, run.scenario));
} catch {
    // optional
}
const OUT = path.resolve(strArg(args['out']) ?? path.join(run.dir, 'report.html'));

// ------------------------------------------------------------------ formatting
const esc = (s: string | number | boolean | null | undefined): string =>
    String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
const fmtMs = (v: number | null | undefined): string => {
    if (v === null || v === undefined || Number.isNaN(v)) return '–';
    const a = Math.abs(v);
    if (a >= 10000) return `${(v / 1000).toFixed(1)} s`;
    if (a >= 1000) return `${(v / 1000).toFixed(2)} s`;
    if (a >= 100) return `${Math.round(v)} ms`;

    return `${+v.toFixed(1)} ms`;
};
const fmtN = (v: number | null | undefined): string =>
    v === null || v === undefined
        ? '–'
        : Math.abs(v) >= 100
          ? Math.round(v).toLocaleString('en-US')
          : String(+v.toFixed(2));
const fmtV = (k: string, v: number | null | undefined): string => (isMs(k) ? fmtMs(v) : fmtN(v));
const fmtPct = (p: number | null | undefined): string =>
    p === null || p === undefined || !Number.isFinite(p)
        ? '–'
        : `${p > 0 ? '+' : p < 0 ? '−' : '±'}${Math.abs(p) >= 10 ? Math.round(Math.abs(p)) : Math.abs(p).toFixed(1)}%`;
const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 10) : '');
const headline = S.headline ?? scenario.headline ?? [];
// the gate's placement metric: shown in every table, never toned as better or worse
const PLACEMENT = 'pcore.eSharePct';
const RIG_LABELS: Record<string, string> = {
    [PLACEMENT]: 'Main-thread CPU on efficiency cores, %',
    'pcore.eJudgedSharePct': 'Main-thread CPU on efficiency cores, judged %',
};
const labelOf = (k: string): string =>
    N.metricLabels?.[k] || headline.find(h => h.key === k)?.label || RIG_LABELS[k] || k;
const dirOf = (k: string): string =>
    k.startsWith('pcore.') ? 'none' : headline.find(h => h.key === k)?.dir || 'lower';
// CALL_P and called() (lib.ts): a direction is called only when every session separates and that
// is unlikely by chance; aggregate's advice uses the same rule
const tone = (d: SummaryMetricDelta | undefined, dir: string): string => {
    if (!d || d.medPct === null || dir === 'none') return 'flat';
    if (!called(d) || Math.abs(d.medPct) < 3) return 'flat';
    const lower = d.separated === 'B lower';

    return (dir === 'lower') === lower ? 'better' : 'worse';
};
const sideKeys = Object.keys(S.run.sides);
const KA = sideKeys[0] ?? 'A';
const KB = sideKeys[1] ?? 'B';
const sideInfo = (k: string): SummaryRunSide => S.run.sides[k] ?? {};
const sideLabel = (k: string): string => `${sideInfo(k).label || k} · ${k}`;
const passNames = Object.keys(S.passes);
// summary.json has each pass's role (plan.json's, or inferred); an older one gets it inferred here
const roleOf = (p: string): Role => S.passes[p]?.role ?? passRole(p, S.passes[p]?.meta);
// verdict cards come from a timing pass only: never a counting, trial or control pass
const mainPass = strArg(args['main']) ?? passNames.find(p => roleOf(p) === 'timing') ?? null;
const passLabel = (p: string): string => N.passLabels?.[p] || p;

// ------------------------------------------------------------------ pieces
const strip = (a: readonly number[] | undefined, b: readonly number[] | undefined, k: string): string => {
    const all = (a ?? []).concat(b ?? []);
    if (!all.length) return '';
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    if (lo === hi) {
        lo -= 1;
        hi += 1;
    }
    const x = (v: number): number => 8 + ((v - lo) / (hi - lo)) * 152;
    const dots = (vals: readonly number[], cls: string, y: number): string =>
        vals
            .map(
                v =>
                    `<circle cx="${x(v).toFixed(1)}" cy="${y}" r="3.6" class="${cls}"><title>${esc(fmtV(k, v))}</title></circle>`,
            )
            .join('');

    return `<svg class="strip" viewBox="0 0 168 30" role="img" aria-label="session medians"><line x1="4" x2="164" y1="15" y2="15" class="axis"/>${dots(a ?? [], 'dot-a', 9)}${dots(b ?? [], 'dot-b', 21)}</svg>`;
};
const statCell = (k: string, x: SummaryMetricSide | undefined): string =>
    x?.stats
        ? `<td class="num"><span class="p75">${esc(fmtV(k, x.stats.p75))}</span><span class="spread">p50 ${esc(fmtV(k, x.stats.p50))} · ${esc(fmtV(k, x.stats.min))}–${esc(fmtV(k, x.stats.max))}</span></td>`
        : '<td class="num">–</td>';
const metricRows = (R: SummaryRate, keys: readonly string[]): string =>
    keys
        .filter(k => Boolean(R.metrics[k]))
        .map(k => {
            const m = R.metrics[k];
            const d = metricDelta(m);
            const ma = metricSide(m, KA);
            const mb = metricSide(m, KB);
            const t = tone(d, dirOf(k));
            const verdict = !d?.separated
                ? 'too few sessions'
                : d.separated === 'overlap'
                  ? `sessions overlap · p ${d.p ?? '–'}`
                  : `${called(d) ? 'sessions separate' : 'consistent, too few to call'} · p ${d.p ?? '–'}`;

            return `<tr><th scope="row">${esc(labelOf(k))}<span class="hint">${esc(k)}</span></th>${statCell(k, ma)}${statCell(k, mb)}<td class="num delta ${t}">${esc(fmtPct(d?.medPct))}<span class="verdict-tag">p75 ${esc(fmtPct(d?.p75Pct))}</span></td><td class="sessions">${strip(ma?.sessions, mb?.sessions, k)}<span class="verdict-tag">${esc(verdict)}</span></td></tr>`;
        })
        .join('');
const table = (caption: string, R: SummaryRate, keys: readonly string[], note: string | null): string =>
    `<figure class="tbl"><figcaption>${caption}</figcaption><div class="scroll"><table>
<thead><tr><th scope="col">Metric</th><th scope="col" class="num">${esc(sideLabel(KA))} <span class="n">n ${R.sides[KA]?.n ?? 0}</span></th><th scope="col" class="num">${esc(sideLabel(KB))} <span class="n">n ${R.sides[KB]?.n ?? 0}</span></th><th scope="col" class="num">Δ median</th><th scope="col">Sessions</th></tr></thead>
<tbody>${metricRows(R, keys)}</tbody></table></div>${note ? `<p class="note">${note}</p>` : ''}</figure>`;

const autoVerdicts = (): NarrativeVerdict[] => {
    const P = mainPass ? S.passes[mainPass] : undefined;
    if (!P) return [];
    const out: NarrativeVerdict[] = [];
    for (const [rate, R] of Object.entries(P.rates)) {
        for (const h of verdictMetrics(headline)) {
            const m = R.metrics[h.key];
            const d = metricDelta(m);
            const ma = metricSide(m, KA);
            const mb = metricSide(m, KB);
            if (!d || !ma || !mb) continue;
            const t = tone(d, h.dir || 'lower');
            out.push({
                label: `${h.label}, ${rate}x`,
                big: fmtPct(d.medPct),
                from: `${fmtV(h.key, median(ma.sessions))} → ${fmtV(h.key, median(mb.sessions))}`,
                why: !d.separated
                    ? 'Fewer than two sessions a side: no call.'
                    : d.separated === 'overlap'
                      ? `Session medians overlap (p ${d.p ?? '–'}): not a difference this run can call.`
                      : `Every ${KB} session median is ${d.separated === 'B lower' ? 'below' : 'above'} every ${KA} one (p ${d.p ?? '–'})${called(d) ? '.' : ': consistent, but too few sessions to call.'}`,
                tone: t,
            });
        }
    }

    return out;
};
const verdictCards = (list: readonly NarrativeVerdict[]): string =>
    `<div class="verdicts">${list.map(v => `<article class="verdict ${esc(v.tone || 'flat')}"><span class="label">${esc(v.label)}</span><span class="big">${esc(v.big)}</span>${v.from ? `<span class="from">${esc(v.from)}</span>` : ''}${v.why ? `<p class="why">${v.why}</p>` : ''}</article>`).join('')}</div>`;

// ------------------------------------------------------------------ environment
const firstSession = (side: string): SummarySession | null => {
    const order = mainPass ? [mainPass, ...passNames] : passNames;
    for (const p of order) {
        const s = S.passes[p]?.sessions[side];
        if (s?.[0]) return s[0];
    }

    return null;
};
const sessionsOf = (side: string): SummarySession[] => passNames.flatMap(p => S.passes[p]?.sessions[side] ?? []);
// the performance-core gate (summary.pcore): wait, discards by cause, the efficiency share kept (macOS's
// own placement), the median P clock
const pcoreText = (side: string): string => {
    const g = S.pcore?.[side];
    if (!g) return '– (sessions from before the gate)';
    if (!g.gated && !g.partly) return `off: ${g.off.join('; ') || 'unknown'}`;
    const rates = Object.entries(g.rates)
        .map(
            ([r, x]) =>
                `${r}x: E share ${x.medianEPct ?? '–'} % median (≤ ${x.maxEPct ?? '–'} %), P ${x.medianGHz ?? '–'} GHz`,
        )
        .join(' · ');
    const partly = g.partly
        ? ` · ${g.partly} partly gated (${g.ungatedIterations} measured iterations ungated: ${g.off.join('; ')})`
        : '';
    const why = Object.entries(g.causes)
        .map(([c, n]) => `${n} ${c}`)
        .join(', ');
    const scope = g.scopes.includes('process') ? ' · process scope (no per-thread counters): no main-thread share' : '';

    return `${g.gated}/${g.sessions} sessions gated${partly} · waited ${fmtMs(g.waitMs)} · ${g.discards} discarded${why ? ` (${why})` : ''}${g.timeouts ? ` · ${g.timeouts} gates not met` : ''}${rates ? ` · ${rates}` : ''}${scope}`;
};
const placementFlags = S.advice?.placement ?? [];
const loads = sideKeys.flatMap(k =>
    sessionsOf(k)
        .map(s => s.load?.[0])
        .filter((x): x is number => typeof x === 'number'),
);
// which build each side ran: the commit its sessions' bundles carried, checked against the build's own fingerprint
const buildText = (k: string): string => {
    const s = sideInfo(k);
    const fp = s.fingerprint;
    const ran = s.commit || null;
    const want = s.buildSha || s.sha || null;
    const seen = sessionsOf(k)
        .map(x => x.env?.build?.verified)
        .filter((v): v is boolean | 'offline' => v !== undefined && v !== null);
    const proof = !ran
        ? 'commit not recorded (sessions from before the build proof)'
        : want
          ? ran === want
              ? `${short(ran)} in every session${seen.length && seen.every(v => v === true) ? ' (seen in the loaded bundle)' : ''} ✓`
              : `${short(ran)} — NOT the pinned ${short(want)}`
          : `${short(ran)} in every session (deployed preview)`;
    const rel = fp?.release
        ? ` · ${fp.release.version}.${fp.release.suiteType}${fp.release.codesign ? '.codesign' : ''}`
        : '';
    const prof = s.profile ? ` · ${s.profile} profile` : '';

    return `${proof}${rel}${prof}${s.url ? ` · ${s.url}` : ''}`;
};
const POWER_NAMES: Record<string, string> = { ac: 'AC', battery: 'battery' };
// the power source the sessions ran on (run.ts meta.power; aggregate refuses a timing pass on two)
const powerText = (k: string): string =>
    Object.entries(
        Object.groupBy(
            sessionsOf(k).filter((x): x is SummarySession & { power: string } => Boolean(x.power)),
            x => x.power,
        ),
    )
        .map(([p, l]) => `${POWER_NAMES[p] ?? p} in ${l?.length ?? 0} sessions`)
        .join(' · ') || '– (not recorded: sessions from before the power gate)';
// page-provided tools (devtoolstooldiscovery, references/discovery.md), as the first session saw them
const toolsText = (t: DiscoverySummary | null | undefined): string =>
    t?.found
        ? t.groups.map(g => `${g.name}${g.description ? ` — ${g.description}` : ''}: ${g.tools.join(', ')}`).join('; ')
        : 'none (no devtoolstooldiscovery answer)';
const sideCard = (k: string, i: number): string => {
    const s = sideInfo(k);
    const f = firstSession(k);
    const env = f?.env ?? {};
    const calib = f?.calib ?? {};
    const rates = Object.keys(calib)
        .map(Number)
        .sort((a, b) => a - b);
    const cal = rates.map(r => `${r}x ${fmtMs(median(calib[String(r)] ?? []))}`).join(' · ');
    const firstRate = rates[0];
    const lastRate = rates.at(-1);
    const medFirst = firstRate !== undefined ? median(calib[String(firstRate)] ?? []) : null;
    const medLast = lastRate !== undefined ? median(calib[String(lastRate)] ?? []) : null;
    const ratio = rates.length > 1 && medFirst && medLast !== null ? (medLast / medFirst).toFixed(2) : null;
    const spreadMed = env.canary ? median(env.canary.spread) : null;
    const sliceMed = env.canary ? median(env.canary.slice) : null;
    const canary = spreadMed !== null && sliceMed !== null ? (spreadMed / Math.max(0.1, sliceMed)).toFixed(1) : null;
    const idle = f?.idle
        ? Object.entries(f.idle)
              .map(([r, v]) => `${r}x ${v.taskPerS ?? '–'} ms/s`)
              .join(' · ')
        : '';
    // explicit markers only: the commit needles are the build proof below
    const markers = env.markers
        ? Object.entries(env.markers)
              .filter(([n]) => !/^[0-9a-f]{40}$/.test(n))
              .map(([n, c]) => `${esc(n)} ×${c}`)
              .join(', ')
        : '';

    return `<div class="sidecard${i ? ' b' : ''}"><h3>${esc(sideLabel(k))}</h3><dl class="kv">
<dt>revision</dt><dd><code>${esc(short(s.sha || s.rev))}</code>${s.variant ? ` + ${esc(s.variant)}${s.buildSha ? ` = <code>${esc(short(s.buildSha))}</code>` : ''}` : ''}</dd>
<dt>build</dt><dd>${esc(buildText(k))}</dd>
<dt>React Compiler</dt><dd>${esc(s.fingerprint ? compilerText(s.fingerprint.compiler, 6) : '–')}</dd>
<dt>sessions</dt><dd>${sessionsOf(k).length} (${sessionsOf(k).filter(x => x.complete).length} complete)</dd>
${markers ? `<dt>code markers</dt><dd>${markers}</dd>` : ''}
<dt>coverage files</dt><dd>${env.coverageFiles ?? '–'}</dd>
<dt>React renderers</dt><dd>${env.renderers ?? '–'}${(env.desktopLaunches ?? 0) > 1 ? ` (desktop: ${env.desktopLaunches ?? '?'} launches)` : ''}${env.pageHook?.installed && !env.hook ? " (commits from the page's early hook)" : ''}</dd>
<dt>page tools</dt><dd>${esc(toolsText(env.discovery))}</dd>
<dt>calibration loop</dt><dd>${esc(cal)}${ratio ? ` → ${ratio}x` : ''}</dd>
<dt>idle CPU</dt><dd>${esc(idle)}</dd>
<dt>debugger canary</dt><dd>${canary ? `spread/slice ${canary} (≈1 = no debugger)` : '–'}</dd>
<dt>performance cores</dt><dd>${esc(pcoreText(k))}</dd>
<dt>power</dt><dd>${esc(powerText(k))}</dd>
<dt>browser</dt><dd>${esc(f?.browser || '–')}</dd></dl></div>`;
};

// ------------------------------------------------------------------ sections
const passSections = passNames
    .map(p => {
        const P = S.passes[p];
        if (!P) return '';
        const meta = P.meta ?? {};
        const counts = roleOf(p) === 'counts';
        const firstRate = Object.values(P.rates)[0];
        const headKeys = headline.length
            ? headline.map(h => h.key)
            : Object.keys(firstRate?.metrics ?? {}).filter(k => k.startsWith('total.'));
        const blocks = Object.entries(P.rates)
            .map(([rate, R]) => {
                // a counting pass is instrumented: its counts, never its timing; gated passes add the placement row
                const keys = counts
                    ? countKeys(R, headline)
                    : headKeys.concat(R.metrics[PLACEMENT] && !headKeys.includes(PLACEMENT) ? [PLACEMENT] : []);
                const extra = counts
                    ? []
                    : Object.keys(R.metrics).filter(k => {
                          const d = metricDelta(R.metrics[k]);

                          return (
                              !keys.includes(k) && !k.startsWith('pcore.') && called(d) && Math.abs(d?.medPct ?? 0) >= 5
                          );
                      });
                const problems = sideKeys.flatMap(k => R.sides[k]?.problems ?? []);
                const ctlVerdict = R.control ? controlVerdict(R.control) : null;
                const ctl = R.control
                    ? `<figure class="tbl"><figcaption>Injected-cost control <span class="sub">a known busy block per unit of work, 0 / ${esc(meta.altInject)} ms inside each session (order: 0 plain, I injected); the metric should move by the injected total. Landed: each injected iteration against its plain neighbours (the line between the nearest plain one before and after it; the one neighbour at an end), on the phases the cost went into, the session's median — slow variation such as a climb inside the session cancels pair by pair; this is what the verdict reads. Trend fit: the injected iterations against the line through all plain ones (a cross-check). Naive: median injected − median plain on total.taskMs</span></figcaption><div class="scroll"><table class="plain"><thead><tr><th>Session</th><th>Order</th><th class="num">Expected</th><th class="num">Landed</th><th class="num">Trend fit</th><th class="num">Naive</th><th class="num">Plain trend</th></tr></thead><tbody>${Object.values(
                          R.control,
                      )
                          .flat()
                          .map(c => {
                              const t = c.landed['total.taskMs'] ?? Object.values(c.landed)[0];
                              const tr = c.trend;
                              const nb = c.neighbour;

                              return `<tr><td class="mono">${esc(c.session)}</td><td class="mono">${esc(c.seq || '–')}</td><td class="num">${esc(fmtMs(tr ? tr.expectedMs : c.expectedMs))}</td><td class="num">${nb ? `${esc(nb.landedPct)}%<span class="spread">${esc(nb.metric)} · ${esc(nb.pairs)} pairs: ${esc(nb.pcts.join(' '))}</span>` : '–'}</td><td class="num">${tr ? `${esc(tr.landedPct ?? '–')}%<span class="spread">${esc(fmtMs(tr.deltaMs))}</span>` : '–'}</td><td class="num">${esc(t?.landedPct ?? '–')}%<span class="spread">total.taskMs ${esc(fmtMs(t?.deltaMs))}</span></td><td class="num">${tr ? esc(`${tr.slopeMsPerIter > 0 ? '+' : ''}${fmtMs(tr.slopeMsPerIter)} / it`) : '–'}</td></tr>`;
                          })
                          .join(
                              '',
                          )}</tbody></table></div>${ctlVerdict ? `<p class="note">${esc(controlText(ctlVerdict))}</p>` : ''}</figure>`
                    : '';
                // in-session drift of the headline CPU metric (aggregate: R.drift, sessions[].drift)
                const d = R.drift;
                const signed = (v: number): string => `${v > 0 ? '+' : ''}${v}`;
                const driftText = d
                    ? `In-session drift of <code>${esc(d.key)}</code> (slope over each session's kept iterations, % of its median per iteration): ${sideKeys
                          .filter(k => Boolean(R.sides[k]))
                          .map(
                              k =>
                                  `${esc(k)} ${(R.sides[k]?.sessions ?? []).map(x => (x.drift ? esc(signed(+x.drift.pctPerIter.toFixed(1))) : '–')).join(' ')}`,
                          )
                          .join(
                              ' · ',
                          )} — median ${esc(signed(d.medianPctPerIter))} %/it (${esc(`${d.medianMsPerIter > 0 ? '+' : ''}${fmtMs(d.medianMsPerIter)}`)} / it)`
                    : '';
                const vs = d?.ref
                    ? `${fmtMs(d.climbMs)} over a session (|slope| × k/2) against the ${esc(d.ref.key)}${d.ref.key === 'injected cost' ? '' : ' Δ'} of ${fmtMs(d.ref.ms)}`
                    : '';
                const drift = !d
                    ? ''
                    : d.flagged
                      ? `<div class="callout"><p><b>The load builds up inside the sessions.</b> ${driftText}: past ${esc(d.thresholdPct)} %/it with most sessions agreeing, and ${vs} — enough to matter. The session medians hold for this k${roleOf(p) === 'control' ? '; the control verdict pairs each injected iteration with its neighbours' : ''}.</p></div>`
                      : `<p class="note">${driftText}${d.consistent ? ` — information only: ${vs}, under a third of it` : ''}.</p>`;

                return `${table(`${esc(passLabel(p))} @ ${esc(rate)}x CPU<span class="sub">k ${esc(meta.k)} per session, first ${esc(meta.warmup)} discarded · ${sideKeys.map(k => `${k} ${R.sides[k]?.sessions.length ?? 0} sessions`).join(', ')}${meta.altInject ? ' · inject=0 iterations only' : ''}${counts ? ' · counts only: the instrumentation taxes timing' : ''}</span>`, R, keys, null)}
${extra.length ? table(`Other metrics whose sessions separate (p ≤ ${CALL_P}) by 5% or more · ${esc(rate)}x`, R, extra, null) : ''}
${drift}
${ctl}
${problems.length ? `<div class="callout"><p><b>${problems.length} iterations dropped</b>: ${problems.slice(0, 6).map(esc).join('; ')}${problems.length > 6 ? ' …' : ''}</p></div>` : ''}`;
            })
            .join('\n');

        return `<section><h2>${esc(passLabel(p))}</h2>${meta.cfg ? `<p class="note">cfg <code>${esc(JSON.stringify(meta.cfg))}</code></p>` : ''}${blocks}</section>`;
    })
    .join('\n');

const base = S.run.base;
const baseCaveat = !base
    ? 'Revisions not checked against their target branch (sides pinned by hand).'
    : base.mode === 'replay'
      ? `B was ${base.behind} commits behind <code>origin/${esc(base.branch)}</code>; measured as its own ${base.ahead} commits replayed onto that tip (B = <code>${esc(short(base.replayed))}</code>, A = the tip): what a rebase without conflicts gives, a commit nobody pushed.`
      : base.mode === 'merge-ref'
        ? `B was ${base.behind} commits behind <code>origin/${esc(base.branch)}</code>; measured as GitHub's merge of the PR into it (B = the merge commit, A = its first parent${base.mergeRefLag ? `, ${base.mergeRefLag} commits behind the tip at the time` : ''}).`
        : base.mode === 'merge-base'
          ? `B was ${base.behind} commits behind <code>origin/${esc(base.branch)}</code> and was measured on its own fork point (A = the merge-base): the branch's own commits, on a base ${base.behind} commits older than today's — a rebase can change the result.`
          : `B was up to date with <code>origin/${esc(base.branch)}</code> when pinned (${esc(base.checkedAt.slice(0, 10))}); A is that tip, so exactly the branch's ${base.ahead} commits apart.`;
const sideProfiles = [...new Set(sideKeys.map(k => sideInfo(k).profile).filter((p): p is string => Boolean(p)))];
const profileCaveat =
    sideProfiles.length > 1
        ? `The sides are built with different profiles (${sideKeys.map(k => `${esc(k)} ${esc(sideInfo(k).profile || '–')}`).join(', ')}): this is a build-config comparison, not only a code one.`
        : S.run.profile === 'release'
          ? 'Release profile (IS_CODESIGN_BUILD=true, as installed by users): no redux-logger. The bundled message-system config is signed with the development key, which a codesign build rejects: no message-system banners on either side.'
          : S.run.profile === 'preview'
            ? 'Preview profile (IS_CODESIGN_BUILD unset, as CI previews): redux-logger logs every dispatch on both sides, which inflates absolute numbers and per-dispatch costs and keeps logged states reachable.'
            : null;
const compilerDiffers = (() => {
    const t = sideKeys.map(k => sideInfo(k).fingerprint?.compiler.files);

    return t.every((x): x is number => typeof x === 'number') && new Set(t).size > 1;
})();
// page-provided tools (devtoolstooldiscovery, references/discovery.md): the sides must offer the same contract
const sideTools = sideKeys.map(k => toolsText(sideInfo(k).tools));
const toolsCaveat =
    sideTools.length > 1 && new Set(sideTools).size > 1
        ? `The sides offer different page tools (${sideKeys.map((k, i) => `${esc(k)}: ${esc(sideTools[i])}`).join('; ')}): the change touches Suite's automation tools; where a tool was missing the rig used its own helpers.`
        : null;
// narrative.json inputSizes: what the measured size counts, which sizes real use produces and what the change
// does at each. Cells are html, like findings.
const inputSizes = N.inputSizes?.rows?.length ? N.inputSizes : null;
const inputSizesSection = inputSizes
    ? `<section><h2>Input sizes in real use</h2>${inputSizes.n ? `<p>${inputSizes.n}</p>` : ''}<table><thead><tr><th>Case</th><th class="num">n</th><th>Where it comes from</th><th>Measured as</th><th>Effect of the change</th></tr></thead><tbody>${(inputSizes.rows ?? []).map(r => `<tr><td>${r.case ?? ''}</td><td class="num">${r.n ?? ''}</td><td>${r.source ?? ''}</td><td>${r.measured ?? '<span class="hint">not measured</span>'}</td><td>${r.effect ?? '–'}</td></tr>`).join('')}</tbody></table>${inputSizes.growth ? `<p class="note">${inputSizes.growth}</p>` : ''}</section>`
    : '';
const autoCaveats = [
    baseCaveat,
    sideKeys.length > 2
        ? `This report compares ${esc(KA)} with ${esc(KB)} only; ${esc(sideKeys.slice(2).join(', '))} are in summary.json (aggregate.ts --brief has every side).`
        : null,
    profileCaveat,
    toolsCaveat,
    sideKeys.every(k => Boolean(sideInfo(k).bridgePort))
        ? `Every side is a build variant with the desktop app's bridge on :${esc(sideInfo(KA).bridgePort)} instead of 21328 (run.json <code>bridgePort</code>: three one-line port edits, its main bundle checked to keep no 21328), so trezor-user-env's bridge, which Docker publishes on 21328, never reached a session. The variant is the measured code; the change under test is the same on every side.`
        : sideKeys.some(k => Boolean(sideInfo(k).bridgePort))
          ? `The sides differ in the desktop bridge's port (${sideKeys.map(k => `${esc(k)} ${esc(sideInfo(k).bridgePort || 21328)}`).join(', ')}): rebuild them with one run.json <code>bridgePort</code>.`
          : null,
    S.run.device === 'synthetic'
        ? 'Synthetic state: seeded store and mocked backend, identical on both sides; no device and no network.'
        : `Device: ${esc(S.run.device)} (trezor-user-env emulator) — real connect flow; backend latency adds noise to wall times, CPU totals are less affected.`,
    'Percentiles pool iterations from several page sessions; iterations inside a session are correlated, so the session columns decide whether a timing difference is real.',
    `One machine${loads.length ? `, 1-min load average ${Math.min(...loads)}–${Math.max(...loads)} at session starts` : ''}; numbers do not transfer to other hardware, only the direction and the session separation do.`,
    `Compared against ${esc(sideLabel(KA))} at <code>${esc(short(sideInfo(KA).sha || sideInfo(KA).rev))}</code>.`,
    inputSizes
        ? null
        : "The report does not say which input sizes real use produces (narrative.json <code>inputSizes</code>): the measured sizes are the scenario's own, not evidence of what users hit.",
];

// passes plan.ts marked failed (a phase timeout, a runaway first iteration): never silently missing
const planStatus = tryReadJsonFile(PlanStatusSchema, path.join(run.dir, 'out', 'plan-status.json'));
// out/failed-passes.json keeps them across plans (plan.ts); the last plan's status as the fallback
const failedPassesMap =
    tryReadJsonFile(FailedPassesFileSchema, path.join(run.dir, 'out', 'failed-passes.json')) ??
    planStatus?.failedPasses ??
    {};
const failedPasses = Object.entries(failedPassesMap);
const failedCallout = failedPasses.length
    ? `<div class="callout"><p><b>Passes that failed and were not run to the end.</b> ${failedPasses.map(([n, f]) => esc(`${passLabel(n)}: ${f.reason} (${f.session}${f.via ? `, the trial ${f.via}` : ''})`)).join(' · ')}</p></div>`
    : '';
// build.ts's bundle comparison (run.json bundles): a code-identical target is unaffected by the change
const bundleNote =
    run.bundles && Object.keys(run.bundles).length
        ? `<p class="note">Bundle comparison (each side's JS with mangled names, chunk hashes, the commit and the signed config masked): ${Object.entries(
              run.bundles,
          )
              .flatMap(([t, pairs]) => Object.entries(pairs).map(([pair, r]) => esc(bundlesText(t, pair, r))))
              .join(' · ')}.</p>`
        : '';
const prNum = S.run.pr ? (/(\d+)\/?$/.exec(S.run.pr)?.[1] ?? null) : null;
const pageTitle = N.pageTitle || (prNum ? `PR ${prNum} perf A/B` : `${S.run.id || 'Suite'} perf A/B`);
const title = N.title || S.run.title || pageTitle;
const verdicts = N.verdicts?.length ? N.verdicts : autoVerdicts();
const css = fs.readFileSync(path.join(RIG, 'report.css'), 'utf8');
const mainIdleMs = (mainPass ? S.passes[mainPass]?.meta?.idleMs : undefined) ?? 10000;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(pageTitle)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@600;700;800&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>${css}</style></head>
<body><main class="page">
<header class="top"><span class="eyebrow">Suite perf A/B · ${esc(S.run.target)} · ${esc(S.run.device)} · ${esc(S.run.scenario)}</span>
<h1>${esc(title)}</h1>
${N.summary ? `<p class="lede">${N.summary}</p>` : scenario.description ? `<p class="lede">${esc(scenario.description)}</p>` : ''}
<div class="chips">${sideKeys.map(k => `<span class="chip"><b>${esc(k)}</b> ${esc(sideInfo(k).label || '')} <code>${esc(short(sideInfo(k).sha || sideInfo(k).rev))}</code></span>`).join('')}${S.run.pr ? `<a class="chip" href="${esc(S.run.pr)}">${esc(prNum ? `#${prNum}` : 'PR')}</a>` : ''}<span class="chip">${esc(S.generated.slice(0, 10))}</span></div></header>
${verdicts.length ? `<section><h2>Verdict</h2>${verdictCards(verdicts)}</section>` : mainPass ? '' : '<section><h2>Verdict</h2><p class="note">No timing pass yet: counting, trial and control passes make no timing claim.</p></section>'}
${N.findings?.length ? `<section><h2>Findings</h2><ul>${N.findings.map(f => `<li>${f}</li>`).join('')}</ul></section>` : ''}
${inputSizesSection}
${(N.sections ?? []).map(s => `<section><h2>${esc(s.title)}</h2>${s.html}</section>`).join('\n')}
${passSections}
<section><h2>Builds and rig health</h2>${failedCallout}${placementFlags.length ? `<div class="callout"><p><b>Efficiency-core placement differs between the sides.</b> ${placementFlags.map(f => esc(`${passLabel(f.pass)} @ ${f.rate}x: ${f.text}.`)).join(' ')}</p></div>` : ''}${S.warnings?.length ? `<div class="callout"><p><b>Aggregate warnings.</b> ${S.warnings.map(w => esc(w)).join(' · ')}</p></div>` : ''}<div class="sidecards">${sideKeys.map(sideCard).join('')}</div>
${bundleNote}
${compilerDiffers ? `<div class="callout"><p><b>The sides differ in React Compiler coverage.</b> ${sideKeys.map(k => esc(`${k}: ${compilerText(sideInfo(k).fingerprint?.compiler, 4)}`)).join(' · ')}. Manual memoization reads differently on each side: redundant where compiled, the only mechanism where not.</p></div>` : ''}
<p class="note">Every Suite bundle inlines the commit it was built from (COMMITHASH and the release string): the build's fingerprint checks it against the clone, and every session found its own side's commit and no other side's in the loaded modules — no hand-picked marker needed. React Compiler coverage counts the compiler's memo blocks (<code>react.memo_cache_sentinel</code>), mapped to source files through the source maps. The calibration loop is a fixed busy loop per CPU rate (the higher rate should read about that many times slower). The spread/slice canary reads about 1 without a debugger and about 25 when a DevTools debugger taxes spreads.</p>
${
    S.advice?.next.length
        ? `<p class="note">Could more sessions change a verdict? ${S.advice.controls
              .filter(c => c.state !== 'failed')
              .map(c => esc(controlText(c, `${c.pass} @ ${c.rate}x`)))
              .concat(S.advice.next.map(esc))
              .join(' · ')}</p>`
        : ''
}</section>
<section><h2>Caveats</h2><ul>${autoCaveats
    .concat(N.caveats ?? [])
    .filter((c): c is string => Boolean(c))
    .map(c => `<li>${c}</li>`)
    .join('')}</ul></section>
<section><h2>Method</h2><ul>
<li>Each session is one fresh ${S.run.target === 'desktop' ? 'Electron app launch (own user-data dir, wiped at start)' : 'headless Chromium page'} serving a local production build; sessions alternate ${esc(sideKeys.join('/'))} in ABBA order.</li>
<li>Per CPU rate: a calibration loop, a ${esc(mainIdleMs / 1000)}-second idle window (background CPU per second), then k iterations of a two-spin warm-up and the measured phases <code>${esc((scenario.phases ?? []).map(p => (typeof p === 'string' ? p : p.name)).join(' → '))}</code>.</li>
<li>Main-thread time is CDP <code>Performance.getMetrics</code> in thread ticks, read at every phase boundary; frames, timer lag, long tasks, long animation frames and React commits come from in-page probes that are identical on both sides.</li>
<li>Δ median compares the medians of the per-session medians; "sessions separate" means every ${esc(KB)} session median lies beyond every ${esc(KA)} one, with a permutation p-value over the session medians.</li></ul></section>
<footer>Generated ${esc(S.generated)} by the suite-perf-ab rig from <code>${esc(run.dir)}</code>.</footer>
</main></body></html>
`;
fs.writeFileSync(OUT, html);
console.log('written', OUT, `${Math.round(fs.statSync(OUT).size / 1024)} KB`);

// ------------------------------------------------------------------ report.txt
const ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    middot: '·',
    times: '×',
    hellip: '…',
    le: '≤',
    ge: '≥',
    minus: '−',
    rarr: '→',
    larr: '←',
    plusmn: '±',
};
const decode = (s: string): string =>
    s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) =>
        e[0] === '#'
            ? String.fromCodePoint(e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
            : (ENTITIES[e.toLowerCase()] ?? m),
    );
/**
 * The page as plain text for a review before publishing: what a reader sees, in reading order, tables
 * as `| cell | cell |` rows, a strip chart as its session medians (the dots' tooltips), then every
 * URL the page links or loads and every script it carries.
 */
const htmlText = (page: string): string => {
    const urls = [
        ...new Set(
            [...page.matchAll(/\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map(m => decode(m[1] ?? m[2] ?? '')),
        ),
    ];
    const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map(m => {
        const attrs = (m[1] ?? '').trim();
        const body = (m[2] ?? '').trim();

        return `${attrs || '(inline)'} ${body.length} chars${body ? `: ${body.slice(0, 120)}` : ''}`;
    });
    const pageTitle_ = /<title>([\s\S]*?)<\/title>/i.exec(page)?.[1];
    const chart = (svg: string): string => {
        const dots = (cls: string): string[] =>
            [...svg.matchAll(new RegExp(`class="${cls}"[^>]*><title>([\\s\\S]*?)</title>`, 'g'))].map(m => m[1] ?? '');
        const a = dots('dot-a');
        const b = dots('dot-b');
        if (a.length || b.length) return ` sessions ${KA}: ${a.join(' ') || '–'} | ${KB}: ${b.join(' ') || '–'} `;
        const titles = [...svg.matchAll(/<title>([\s\S]*?)<\/title>/g)].map(m => m[1] ?? '');
        const label = /aria-label="([^"]*)"/.exec(svg)?.[1];

        return label || titles.length
            ? ` [chart${label ? `: ${label}` : ''}${titles.length ? ` — ${titles.join(', ')}` : ''}] `
            : ' ';
    };
    let t = page
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<head\b[\s\S]*?<\/head>/gi, '')
        .replace(/<(style|script|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<svg\b[\s\S]*?<\/svg>/gi, chart)
        .replace(/<h([1-6])\b[^>]*>/gi, (_m, n: string) => `\n\n${'#'.repeat(Number(n))} `)
        .replace(/<\/h[1-6]>/gi, '\n')
        .replace(/<li\b[^>]*>/gi, '\n- ')
        .replace(/<tr\b[^>]*>/gi, '\n|')
        .replace(/<\/t[hd]>/gi, ' |')
        .replace(/<dt\b[^>]*>/gi, '\n')
        .replace(/<\/dt>/gi, ': ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|section|header|footer|figure|figcaption|table|thead|tbody|ul|ol|dl|article|main)>/gi, '\n')
        // spans carry the report's sub-labels (hint, spread, verdict-tag): a word boundary on both sides
        .replace(/<\/?span\b[^>]*>/gi, ' ')
        .replace(/<\/dd>/gi, ' ')
        .replace(/<[^>]+>/g, '');
    t = decode(t)
        .split('\n')
        .map(l => l.replace(/[ \t]+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return `${pageTitle_ ? `title: ${decode(pageTitle_)}\n\n` : ''}${t}\n\n## URLs in the page (href/src)\n${urls.map(u => `- ${u}`).join('\n') || '- none'}\n\n## Scripts in the page\n${scripts.map(s => `- ${s}`).join('\n') || '- none'}\n`;
};
if (args['text']) {
    const TXT = `${OUT.replace(/\.html?$/, '')}.txt`;
    fs.writeFileSync(TXT, htmlText(html));
    console.log(
        'written',
        TXT,
        `${Math.round(fs.statSync(TXT).size / 1024)} KB — review it before publishing: every visible text, tables as rows, every URL and script`,
    );
}
