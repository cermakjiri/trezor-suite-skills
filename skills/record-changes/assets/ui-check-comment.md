## UI check, before vs after

Each flow is a script (Playwright over CDP) replayed on a production build without the change and on one with it, from the same clean state: fresh profile, a wiped <MODEL> emulator with the all-all seed<, and a fresh regtest chain where regtest is used>. The visible state after every step was dumped and compared<, and the dumps of all N flows are byte-identical>.

| flow                         | covers                        | what it does                                                                                                                    | before vs after                             |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| <Flow name, target, backend> | #<issue> `<changed function>` | <The steps in one or two sentences, with the numbers that matter: which account, how many rows, which pages. What is compared.> | identical                                   |
| <Flow name>                  | #<issue> `<function>`         | <Steps.>                                                                                                                        | <**differs**: what, and why it is intended> |

### Clips

The pointer shows every click.

| flow        | before      | after       |
| ----------- | ----------- | ----------- |
| <Flow name> | <asset URL> | <asset URL> |

- <Which build each side is: before `<short sha>`, after `<short sha>`.>
- <What the flows did not cover, and what covers it instead (a unit test).>
- <Any clip that predates a later change of the code, and whether it was re-recorded.>
