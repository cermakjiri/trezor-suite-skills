# Device flows, and what goes wrong in them

Device mode does on the emulator what suite/e2e's page objects do, by the same test ids (`shared/drive.ts`):

1. **Settings first** (`suite.dispatch`): firmware hash and revision checks off (the emulator's firmware trips both),
   the authenticity check off on secure-element models (T3B1, T3T1, T3W1), language `en-US` without autodetect, the
   disconnect tooltip marked seen.
2. **Networks and backend**: the state's networks on, the mock's URL set as their custom Blockbook backend.
3. **Onboarding**: analytics off, continue; on a T3W1 the THP pairing (allow on the device, the 6-digit code read from
   the end of the emulator's screen and typed into `@modal/thp-paring`); the device-check boxes, `complete-onboarding`.
4. **Discovery** until every `wallet.discovery` entry is `complete`.
5. **Hidden wallets**: the device switcher, a new hidden wallet, the passphrase typed in Suite and confirmed on the
   device, twice (`addUnusedHiddenWallet`).

## Symptoms

**`waiting for getByTestId('@onboarding/complete-onboarding')` times out on a T3W1:** the pairing did not finish.
Look at the app (suite-drive): "Incorrect security code" means the code was misread; the code is the last six digits
on the emulator's screen.

**`the emulator never showed "…"`:** the device shows another prompt than the flow expects. Read the screen with the
`trezor-user-env` MCP (`emulator_get_debug_state`) and compare it with suite/e2e's page objects for the same step;
the flow follows them, so a changed prompt in the firmware or in Suite shows up there first.

**Discovery never completes:** on the mock, a network the state enables has no fixtures (only eth, ltc, doge, ada and
trx have them); on real backends, a slow backend. `fresh-onboarded` uses the real backends on purpose.

**`suite.state: "wallet.accounts" serializes to … above maxChars`:** a read without a limit on a big wallet; the
skill's own reads allow 4 MB.

**The emulator is held after a failure:** a failed apply leaves its app up, emulator included, for a look. Quit it.
