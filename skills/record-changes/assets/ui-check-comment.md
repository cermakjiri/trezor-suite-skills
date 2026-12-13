## UI check, before vs after

Each flow is a script (Playwright over CDP) replayed on a production build without the change and on one with it, from the same clean state: fresh profile, a wiped <MODEL> emulator with the all-all seed<, and a fresh regtest chain where regtest is used>. The visible state after every step was dumped and compared<, and the dumps of all N flows are byte-identical>.

**Coverage:** <Runtime-tested scope vs any affected areas NOT runtime-tested here (covered by E2E / static-only / environment-limited / out of scope). Say "partial" if affected areas remain untested.>

| flow                         | covers                        | what it does                                                                                                                    | before vs after                             |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| <Flow name, target, backend> | #<issue> `<changed function>` | <The steps in one or two sentences, with the numbers that matter: which account, how many rows, which pages. What is compared.> | identical                                   |
| <Flow name>                  | #<issue> `<function>`         | <Steps.>                                                                                                                        | <**differs**: what, and why it is intended> |

### Screenshots / clips

For clips, the pointer shows every click. Use `![<label>](<asset URL>)` for PNG screenshots, or a bare `<asset URL>` alone in the cell for `.mp4` clips.

| flow / step | before      | after       |
| ----------- | ----------- | ----------- |
| <Flow name> | <asset URL> | <asset URL> |

- <Which build each side is: before `<short sha>`, after `<short sha>`.>
- <Affected areas not runtime-tested here, and what covers them instead (Playwright E2E, compiled unit test, static audit, or still pending).>
- <Any capture that predates a later change of the code, and whether it was re-captured.>
