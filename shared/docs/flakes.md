# Known e2e flakes

Failures of suite/e2e tests that come from the test setup or the environment, not from the change under test. Each
has a signature (what the failure says), the cause and the guard that keeps a test clear of it. suite-ab-verify runs a
failure that matches one of them once more and labels it a known flake when it passes then; a base failure that
matches one while the PR passes says nothing about the change (`shared/flakes.json` has the same entries in machine
form). suite-e2e-author's tests use the guards. Add an entry once a failure is understood, with the run that showed it, here
and in `shared/flakes.json` (its step and message patterns, case-insensitive regular expressions that must both match,
and the models it happens on). The step is the deepest failed `test.step`, inside hooks too: a page object's method is
`Class.method(<its arguments as JSON>)`. The message is the error's first line, and for a timed-out call the locator
it waited for (`(waiting for getByTestId('…'))`).

## T3W1: automatic connection is not confirmed

- **Signature:** a T3W1 test times out in `allowAutoconnect` (`expected 'confirm on device' prompt` or
  `to connect automatically to this Trezor?` not on the display) during `completeOnboarding`.
- **Cause:** after THP pairing, `enableAutoconnect` opens the device settings and flips the switch; the device's prompt
  sometimes comes before the switch's state settles, or not at all when the emulator is still busy with the pairing.
- **Guard:** none in the test; a T3W1 setup failure at this step is not the change's. Rerun once.
- **Seen:** PR 36028's walkthrough, 2026-12-10, web and desktop.

## Networks enabled while the first discovery runs are never offered for activation

- **Signature:** a test that enables a network right after `completeOnboarding` times out in
  `SettingsPage.changeNetworks` waiting for the activate coins button (`@settings-coins/discovery-button`). The same
  race can also leave the network's account missing after discovery; that variant has no signature here yet, so it
  runs once more and shows as flaky.
- **Cause:** `completeOnboarding` can return before the device's first discovery starts. A network enabled while that
  discovery runs is discovered by it, so the network settings never offer to activate it.
- **Guard:** wait for the first discovery to end before changing networks: `onboardingPage.waitForFirstDiscovery()`
  (added by PR 36028; the device authorized and `wallet.discovery[path].status` complete, failed or cancelled).
- **Seen:** PR 36028's walkthrough, 2026-12-10.

## T3T1: the hidden wallet's setup stalls

- **Signature:** a T3T1 test that opens a hidden wallet times out in `addUnusedHiddenWallet` /
  `confirmPassphraseOnDevice` (`The next screen shows your passphrase.` not on the display).
- **Cause:** the emulator's passphrase screens on T3T1 come late after the second submit, and a debuglink read of the
  display can drop the button request.
- **Guard:** wait for the prompt in Suite (`confirmOnDevicePromptIsShown`) before reading the display, as the page
  objects do; a setup failure at this step is not the change's. Rerun once.
- **Seen:** PR 36028's walkthrough, 2026-12-10.
