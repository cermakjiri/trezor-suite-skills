// @ts-check
// Kept at this path for older notes and RC_E2E_SCRIPTS setups: node tenv-ws.mjs '<json cmd>' … (shared/tenv.ts `ws`).
import { wsCli } from '../../../../shared/tenv.ts';

process.exitCode = await wsCli(process.argv.slice(2));
