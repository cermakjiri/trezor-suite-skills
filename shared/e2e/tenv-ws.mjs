// @ts-check
// Drive trezor-user-env's websocket API (ws://127.0.0.1:9001): node tenv-ws.mjs '<json cmd>' ['<json cmd>' ...]
// Each command is sent with an `id`; the reply carries the same id. A command with `_out: "/abs/file.png"` saves
// a base64 response (emulator-get-screenshot) to that file. With no commands it only connects and prints the
// firmware list, which proves the API is up. Retries the connection for up to 5 min while the container starts.
// Needs Node 26.14.0+ and the sandbox OFF (host → localhost). Kept at this path for its callers (record-changes'
// lib.mjs and rc.sh, RC_E2E_SCRIPTS overrides); the implementation is shared/tenv.ts `ws`.
import { wsCli } from '../tenv.ts';

process.exitCode = await wsCli(process.argv.slice(2));
