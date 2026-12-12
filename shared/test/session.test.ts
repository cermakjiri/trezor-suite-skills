// shared/session.ts: which session a command runs in, and the uses a folder records.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ANONYMOUS, SESSIONS_FILE, noteUse, sessionId, usesOf } from '../session.ts';

test('the explicit id wins over the harnesses; blank ones are skipped', () => {
    assert.equal(sessionId({ COPILOT_AGENT_SESSION_ID: 'c', CLAUDE_CODE_SESSION_ID: 'd' }), 'c');
    assert.equal(sessionId({ SUITE_SKILLS_SESSION: ' ', CLAUDE_CODE_SESSION_ID: 'd' }), 'd');
    assert.equal(sessionId({ SUITE_SKILLS_SESSION: 'x', COPILOT_AGENT_SESSION_ID: 'c' }), 'x');
    assert.equal(sessionId({}), null);
});

test("a folder records each session's first and last use, a line a minute at most, and keeps its own times", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-test-'));
    try {
        const t = Date.parse('2026-12-12T10:00:00Z');
        fs.utimesSync(dir, t / 1000, t / 1000);
        noteUse(dir, 'a', t);
        noteUse(dir, 'a', t + 30000);
        noteUse(dir, 'a', t + 3600000);
        noteUse(dir, 'b', t + 60000);
        noteUse(dir, null, t);
        noteUse(path.join(dir, 'gone'), 'a', t);
        assert.deepEqual(
            [...usesOf(dir)],
            [
                ['a', { first: t, last: t + 3600000 }],
                ['b', { first: t + 60000, last: t + 60000 }],
                // a process without a session id
                [ANONYMOUS, { first: t, last: t }],
            ],
        );
        assert.equal(fs.readFileSync(path.join(dir, SESSIONS_FILE), 'utf8').trim().split('\n').length, 4);
        assert.equal(fs.statSync(dir).mtimeMs, t);
        assert.deepEqual(usesOf(path.join(dir, 'gone')), new Map());
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
