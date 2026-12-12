// @ts-check
// A Playwright reporter for suite/e2e runs (shared/e2e-run.ts adds it after line and json): the step each failed run
// stopped in, from every step category. The JSON reporter keeps only test.step steps and drops a hook's whole subtree,
// so a failure in beforeEach (where completeOnboarding runs) has no step in its report.
// Plain JS with no imports beyond node: Playwright loads it from outside the checkout it runs in.
import fs from 'node:fs';

/**
 * @typedef {{ category?: string; title: string; error?: unknown; steps?: ReporterStep[] }} ReporterStep
 * @typedef {{ parent: { project: () => { name: string } | undefined }; title: string }} ReporterTestCase
 * @typedef {{ status: string; startTime: Date; workerIndex: number; steps: ReporterStep[] }} ReporterTestResult
 */

/**
 * The deepest failed test.step on the chain of failed steps, else the deepest failed hook or fixture.
 * @param {ReporterStep[] | undefined} steps
 * @returns {string | null}
 */
const failedStep = steps => {
    /** @type {string | null} */
    let own = null;
    /** @type {string | null} */
    let hook = null;
    for (let level = steps; level?.length;) {
        const s = level.find(x => x.error);
        if (!s) break;
        if (s.category === 'test.step') own = s.title;
        else if (s.category === 'hook' || s.category === 'fixture') hook = s.title;
        level = s.steps;
    }

    return own ?? hook;
};

export default class StepsReporter {
    file = process.env.SUITE_E2E_STEPS_FILE;

    /** @returns {boolean} */
    printsToStdio() {
        return false;
    }

    /**
     * @param {ReporterTestCase} test
     * @param {ReporterTestResult} result
     * @returns {void}
     */
    onTestEnd(test, result) {
        if (!this.file || result.status === 'passed' || result.status === 'skipped') return;
        // the JSON report's keys for the same run: its project, title, startTime and workerIndex
        const line = {
            project: test.parent.project()?.name ?? '',
            title: test.title,
            startTime: result.startTime.toISOString(),
            workerIndex: result.workerIndex,
            step: failedStep(result.steps),
        };
        fs.appendFileSync(this.file, `${JSON.stringify(line)}\n`);
    }
}
