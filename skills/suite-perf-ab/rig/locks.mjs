// @ts-check
/**
 * The machine-wide locks are the suite-skills repo's shared/lock.ts: the same queue locks under $PERF_AB_HOME/locks,
 * with `machine` and `emulator` bridged to the locks the other skills' bash scripts take, so a page session or build
 * step here and another skill's build, app check or emulator wipe exclude each other. Kept at this path for the rig's
 * modules and for suite-bundle-ab copies that import it.
 */
export * from '../../../shared/lock.ts';
