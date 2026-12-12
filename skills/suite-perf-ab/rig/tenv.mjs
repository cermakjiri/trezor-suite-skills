// @ts-check
/** Backward-compatible wrapper path for rig/tenv.ts (documented in README.md). */
export * from './tenv.ts';
import { runCli } from './tenv.ts';

if (import.meta.main) await runCli();
