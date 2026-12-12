// @ts-check
/**
 * Electron main-process preload (`-r`, launch.ts): holds the app's `ready` event until the rig
 * has registered its init script, then lets it through (launch.ts calls __perfAbRelease()).
 *
 * Playwright defers `ready` itself only when it starts its own Electron; with an executablePath
 * (the rig always passes one) the app starts at once, and an app that creates its window quickly
 * loads it before addInitScript() has reached the browser: the React hook and the probes miss the
 * first load (the June 2026 desktop app lost that race every time without --offline-mode).
 * Holding `ready`, the way Playwright's own loader does, means the window is created after the
 * script is in place. Holding only the window's load instead leaves a blank window that
 * Playwright never reports (firstWindow times out).
 */
'use strict';

/**
 * @typedef {{
 *   whenReady: () => Promise<unknown>;
 *   emit: (event: string, ...args: unknown[]) => boolean;
 *   listenerCount: (event: string) => number;
 *   isReady: () => boolean;
 * }} ElectronApp
 */

/** @type {{ app: ElectronApp }} */
// @ts-expect-error -- 'electron' is resolved inside Electron's runtime
const { app } = require('electron');

const nativeReady = app.whenReady();
const emit = app.emit.bind(app);
/** @type {unknown[] | null} */
let readyArgs = null;
let forwarded = false;
let releasing = false;
let isReady = false;
/** @type {(value: unknown) => void} */
let resolveReady = () => {};
const ready = new Promise(resolve => {
    resolveReady = resolve;
});

app.emit = (event, ...args) => {
    if (event === 'ready' && !forwarded) {
        readyArgs = args;

        return app.listenerCount('ready') > 0;
    }

    return emit(event, ...args);
};
app.isReady = () => isReady;
app.whenReady = () => ready;

/** @returns {Promise<boolean>} */
const release = async () => {
    if (releasing) return true;
    releasing = true;
    const event = await nativeReady;
    isReady = true;
    forwarded = true;
    resolveReady(event);
    emit('ready', ...(readyArgs ?? [event]));

    return true;
};
/** @type {{ __perfAbRelease?: () => Promise<boolean> }} */ (globalThis).__perfAbRelease = release;
// never hold the app for good: without the rig's call it starts after 20 s
setTimeout(() => {
    void release();
}, 20000);
