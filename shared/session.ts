/**
 * The agent session a command runs in, so the shared homes can say what one session added (shared/cleanup.ts
 * --session). Its id is $SUITE_SKILLS_SESSION, else the one the agent's harness exports: GitHub Copilot's
 * $COPILOT_AGENT_SESSION_ID, Claude Code's $CLAUDE_CODE_SESSION_ID. None: null, and nothing is attributed.
 *
 * A clone or run folder records the sessions that use it in `.suite-skills-sessions`, one `<time>\t<session>` line per
 * use (at most one a minute per session): shared/builds.ts when it writes a clone's build.json or its build is done,
 * shared/lock.ts when an app starts or stops serving a clone, the rig when it loads a run, suite-bundle-ab when it
 * starts a run or reuses a clone, suite-e2e when it runs in a clone. A clone's build.json also keeps the real disk
 * each session's steps took. A use by a process with no session id is recorded too, as `-` (ANONYMOUS): a person in a
 * terminal, a harness that exports none.
 *
 * CLI:
 *   node session.ts id                 the session id, exit 1 when there is none
 *   node session.ts note <dir>         record a use of <dir> by this session (without one: by ANONYMOUS)
 */
import fs from 'node:fs';
import path from 'node:path';

export const SESSION_ENV = ['SUITE_SKILLS_SESSION', 'COPILOT_AGENT_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'] as const;
export const SESSIONS_FILE = '.suite-skills-sessions';
/** The id a use without a session is recorded under. */
export const ANONYMOUS = '-';
/** Uses closer together than this are one line. */
export const NOTE_EVERY_MS = 60000;

export const sessionId = (env: NodeJS.ProcessEnv = process.env): string | null =>
    SESSION_ENV.map(k => env[k]?.trim()).find(v => !!v) ?? null;

export interface SessionUses {
    first: number;
    last: number;
}
/** The sessions a folder records, each with its first and last use (ms). */
export const usesOf = (dir: string): Map<string, SessionUses> => {
    let text = '';
    try {
        text = fs.readFileSync(path.join(dir, SESSIONS_FILE), 'utf8');
    } catch {
        return new Map();
    }
    const out = new Map<string, SessionUses>();
    for (const line of text.split('\n')) {
        const [at, id] = line.split('\t');
        const t = at ? Date.parse(at) : NaN;
        if (!id || Number.isNaN(t)) continue;
        const u = out.get(id);
        out.set(id, u ? { first: Math.min(u.first, t), last: Math.max(u.last, t) } : { first: t, last: t });
    }

    return out;
};

/**
 * Records a use of a folder by the session (no session: ANONYMOUS). Best-effort: a folder that is gone or not writable
 * records nothing. The folder keeps its own times, which shared/cleanup.ts reads as activity.
 */
export const noteUse = (dir: string, session: string | null = sessionId(), now: number = Date.now()): void => {
    const id = session ?? ANONYMOUS;
    try {
        const last = usesOf(dir).get(id)?.last;
        if (last !== undefined && now - last < NOTE_EVERY_MS && now >= last) return;
        const file = path.join(dir, SESSIONS_FILE);
        const st = fs.existsSync(file) ? null : fs.statSync(dir);
        fs.appendFileSync(file, `${new Date(now).toISOString()}\t${id}\n`);
        if (st) fs.utimesSync(dir, st.atime, st.mtime);
    } catch {
        // best-effort
    }
};

if (import.meta.main) {
    const [cmd, dir] = process.argv.slice(2);
    if (cmd === 'id') {
        const id = sessionId();
        if (id) console.log(id);
        process.exitCode = id ? 0 : 1;
    } else if (cmd === 'note' && dir) {
        noteUse(path.resolve(dir));
    } else {
        console.error('usage: node session.ts id | note <dir>');
        process.exitCode = 2;
    }
}
