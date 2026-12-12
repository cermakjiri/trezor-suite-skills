// @ts-check
// Stands in for @playwright/test when trezor-suite's e2e mocks run outside the Playwright runner (shared/mock/hooks.mjs
// resolves the package here). Only what the mocks touch while serving works: `test.step` runs the step, the way the
// runner does minus its report. Everything else throws, naming itself, so a mock that starts needing more fails loudly.
/**
 * @param {string} name
 * @returns {() => never}
 */
const missing = name => () => {
    throw new Error(`@playwright/test stub (suite-skills shared/mock): ${name} is not available outside the runner`);
};
/**
 * @template T
 * @param {string} _title
 * @param {() => T | Promise<T>} body
 * @returns {Promise<T>}
 */
const step = async (_title, body) => await body();
const test = Object.assign(missing('test()'), {
    step,
    extend: missing('test.extend'),
    describe: missing('test.describe'),
    use: missing('test.use'),
    skip: missing('test.skip'),
    info: missing('test.info'),
});
export const expect = missing('expect');
export { test };
export default test;
