// @ts-check
// --import hook for shared/mock/blockbook.ts: resolves @playwright/test to the stub next to this file, so trezor-suite's
// own BlockbookMock (its methods wrap themselves in test.step) runs outside the Playwright runner.
import { registerHooks } from 'node:module';

const stub = new URL('./playwright-stub.mjs', import.meta.url).href;

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@playwright/test') return { url: stub, shortCircuit: true };

        return nextResolve(specifier, context);
    },
});
