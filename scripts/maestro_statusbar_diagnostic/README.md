# Maestro status-bar comparison

This is a separate diagnostic for the iPhone XCTest server failure observed on
30 November 2026. It is **not a Smart Farmer acceptance pass or a proven fix**.
No product screen, authentication rule, native flow, assertion, retry policy or
existing workflow deadline is changed. The driver candidate has not yet been
compiled or exercised on Darwin when this diagnostic is introduced.

## Evidence and scope

The retained iPhone run completed its app hierarchy query, then XCTest reported
`kAXErrorInvalidUIElement` while resolving a SpringBoard status-bar query involving
the system InputUI process. The HTTP-server test failed and subsequent Maestro
requests received connection refusals. This failure differs from earlier app
main-run-loop stalls, whose cause remains unknown.

Pinned [Maestro cli-2.12.0](https://github.com/mobile-dev-inc/Maestro/tree/0df4cf3c8cad946e0494f462c6ce4987145cd36f)
queries `statusBars.firstMatch.exists` and `allElementsBoundByIndex`, then suppresses
snapshot errors with `try?`. The production patch replaces those individual
element queries with one throwing SpringBoard snapshot and retains the complete
status-bar subtrees in their original order. Successful snapshots with no bars
return an empty list. Real errors are propagated, including the existing
classification of genuine UI-query/main-loop timeouts as HTTP 408. No fallback,
restart, new retry or added wait is introduced.

The exact upstream commit, original file hashes, candidate hashes and separate
patch hashes are in `source-lock.json`. The production patch changes one Swift
file. `statusbar-regressions.patch` adds eight tests and is used only for the
separately selected regression build. It is removed before packaging the runtime
driver. The upstream sources remain subject to Maestro's Apache 2.0 license.

## Build and installer support

Maestro's [contribution guide](https://github.com/mobile-dev-inc/Maestro/blob/cli-2.12.0/CONTRIBUTING.md)
documents `:maestro-cli:installDist` and the iOS driver build script. On macOS the
driver module's `processResources` invokes that script, so the distribution
contains the rebuilt simulator driver. Its shell script requires a checkout
directory named `Maestro`.

The normal simulator installer resolves bundled resources from the Java
classpath. A filesystem override is supported for physical-device setup, not
for simulator resources. `USE_XCODE_TEST_RUNNER` changes lifecycle ownership and
startup behavior, so this diagnostic does not use it. It also keeps the ordinary
driver startup timeout, installer and shutdown path.

The official release archive was independently downloaded and checked against
SHA-256 `a6044a84542f522f434c5dc3d609e60c7446d423f3ed1b2ae513f5c48663ec5e`.
Its simulator products reside in `maestro/lib/maestro-ios-driver.jar`; the
embedded handler matches the pinned upstream source. The actual release's
`IOSBuildProductsExtractor` successfully extracted its runner, host and xctestrun
on Linux. Those release binaries were built with Xcode 26.2 (17C52), whereas the
observed hosted run used Xcode 26.6. A comparison against only the old binary
would therefore confound the source change with rebuilding under another Xcode.

## Controlled Darwin run

The dedicated workflow triggers only on pushes affecting these diagnostic files
on `fix/maestro-ios-statusbar-20261130` in the canonical repository. It uses one
standard `macos-26` job with read-only repository permission, no protected
environment or deployment credentials, no artifact cache and no workflow dispatch. Standard
hosted compute for this public repository is free under GitHub's
[runner policy](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job).
Publishing that branch is a separate action; preparing these files does not run
the workflow.

The harness performs these steps once, in order:

1. Verify the upstream checkout is clean, including staged and ignored build
   inputs, and verify patch/source hashes. Capture the actual
   default Xcode, SDK/build, Swift, Java, Node, architecture, selected runtime and
   device type. Fix `DEVELOPER_DIR` for the whole comparison.
2. Compile and ad-hoc sign a disposable UIKit form with no network or stored data.
   It contains title/body fields in a scrolling sheet, real keyboard show/hide
   observations and an input-dependent completed-record counter.
3. Build the **unmodified source control** with the documented `installDist`
   path. Run the real Java resource extractor. Check that every extracted product
   has the same content as its packaged resource, the resources match the current source build,
   embedded source matches the lock, and the test binary is ARM64 with the selected
   Xcode/SDK. Record all JAR/resource/executable hashes.
4. On a fresh iPhone 17 Pro using the selected runtime, set the simulated status
   bar clock to 09:41 and run the fixed synthetic flow once. It performs 12
   title-entry, keyboard-dismissal, body-entry and save cycles in one normal
   Maestro session, with mandatory visible assertions for the fields, entered
   text, keyboard states and fixed clock. Failure is retained without rerunning
   that flow or restarting its active driver. The control simulator is deleted.
5. Apply the handler patch and the test-only patch. Build the separate regression
   target. Select only `StatusBarSnapshotTests` in a separate xctestrun and at the
   command line; observe all eight XCTest methods pass. Remove the test-only patch
   even if a regression fails. The regression simulator is deleted.
6. Build the **patched, unreleased distribution** under the same Xcode/SDK and
   repeat the extraction/identity checks. Confirm the original test source and
   normal runtime test discovery are restored, and the control/patched test
   executables differ. Apply the identical fixed-clock setup and run the same
   synthetic flow once on another fresh simulator of the identical type/runtime,
   then delete it.

Both synthetic runs use JUnit reports and the same assertions. The evidence gate
requires the exact ordered completed, non-optional assertion records in
`commands.json`: 60 fixed-clock checks, 24 shown-keyboard checks, 36 hidden-keyboard
checks, both fields and entered values in every cycle, and the final count of 12.
The keyboard label comes from real UIKit keyboard show/hide notifications. The
clock override uses Apple's documented
[simctl status-bar command](https://developer.apple.com/videos/play/wwdc2020/10647/).
These added queries can affect the race and are applied identically to both builds.

Maestro's pinned
[ArtifactsGenerator](https://github.com/mobile-dev-inc/Maestro/blob/0df4cf3c8cad946e0494f462c6ce4987145cd36f/maestro-orchestra/src/main/kotlin/maestro/orchestra/debug/ArtifactsGenerator.kt)
writes hierarchy JSON only for failed/warned steps. Passing-step hierarchy dumps,
actual bounds or unique SpringBoard origin are therefore **not claimed** by this
flow. The separate eight Swift regressions check subtree/order/metadata and error
preservation at the snapshot boundary. The live visible assertions test clock and
form availability through the normal driver. This native UIKit fixture does not
establish React Native-specific or full Smart Farmer behavior.

The new diagnostic has finite independent limits: one first runtime-discovery
command at 3 minutes, other metadata commands at 30 seconds, 25 minutes per distribution
build, 8 minutes for the regression build, 5 minutes for its tests, 8 minutes per
synthetic journey, 3 minutes per simulator boot, and 100 minutes for the job.
A timed-out command is terminated, recorded and never retried. Existing acceptance
limits are untouched. Fresh simulator creation between independent controls is
not an active-journey restart.

### First setup attempt

[Run 46481250314](https://github.com/DruHustle/smart-farmer/actions/runs/46481250314)
at source `cc1499c8bf03eb2d1ad18d61a324883ba0fb0dc4` acquired a standard ARM runner
and completed checkouts and Java/Node setup. It stopped when its first
`xcrun simctl list runtimes --json` exceeded the original generic 30-second cap.
It built no fixture or driver and ran no regression, control or candidate journey.
The retained 316-byte ZIP matched GitHub's SHA-256 and contained only the setup
failure summary. This attempt provides no evidence about the proposed driver fix.

The [runner-images report #15247](https://github.com/actions/runner-images/issues/15247)
records first-call times of 5.0–65.9 seconds on standard macOS 26 ARM runners,
and up to 152.9 seconds on macOS 15, with later calls below 2.5 seconds. That
report concerns runtime scanning on other hosts; it does not establish the cause
on this runner. Existing native acceptance performs simulator discovery later
in setup and has no separate 30-second discovery cap.

Only the first runtime-inventory command now has a 180-second bound. It runs once,
retaining the exact command, elapsed time, configured bound, exit/timeout result
and output. Toolchain metadata is saved before that command, so a discovery
failure cannot discard it. No warm-up, retry, extra service manipulation or
change to any other command, boot, test, journey or workflow bound is introduced.

## Interpreting the outcome

| Outcome | Exit | Meaning |
| --- | --- | --- |
| `controlled_reproduction_candidate_survived` | 0 | The rebuilt control failed with the original AX/status-bar/server/connection-refusal signature; all eight regressions and the patched synthetic run's mandatory form/keyboard/clock assertions passed. Full native acceptance is still required. |
| `inconclusive_control_did_not_reproduce` | 2 | Both may pass, but the baseline did not expose the failure. This does not qualify the proposed fix. |
| `inconclusive_control_failed_elsewhere` or `inconclusive_control_timed_out` | 2 | The control failure cannot establish the intended comparison. |
| `candidate_failed` or `diagnostic_failed` | 1 | A candidate, build, regression, identity or evidence check failed. Inspect the retained cause. |

`summary.json` records source/input hashes and the exact conclusion. Artifacts
retain public toolchain metadata, synthetic logs/screenshots, any failure hierarchies, the
regression result bundle, product identities and generated simulator resource
ZIPs for three days. No application accounts, APIs, private records, signing
profiles or keys are involved. Generated driver ZIPs are artifacts, not Git
changes, and are not labeled as the official release.

Failure classification requires the actual status-bar query immediately before
the invalid-element XCTest error and the server-test failure shortly afterward.
An unrelated app query error after an earlier successful status-bar query is
inconclusive. The classifier matches the retained failure, but a different future
log shape is deliberately left unclassified.

## Local review and later integration

Portable harness checks can be run without Xcode:

```sh
python3 -B -m unittest discover -s scripts/maestro_statusbar_diagnostic -p 'test_*.py'
```

The Swift regressions cover subtree/order/frame/metadata preservation, nested
status-bar handling, an empty successful snapshot, a stale-element error with no
retry, both recognized timeout domains, unrelated timeout wording and preservation
of an existing `AppError`. Linux parsing and resource extraction cannot establish
their Darwin runtime result.

After independent review and actual controlled Darwin evidence, a separate
change could select the exact reviewed source-built distribution in native CI.
Any later cache must bind source, patch, Xcode, SDK and architecture. It must not
share an identity with the official 2.12.0 package. The original full Smart Farmer
acceptance flows then have to pass on the exact combined source. That integration,
any publication upstream and any retry or expanded reproducer require separate
review of the observed result.

Remaining risks include the cost of a full SpringBoard snapshot, coordinate/tree
differences, the untouched SpringBoard frame query, changes caused by rebuilding
under the hosted toolchain, and the inability of a finite fixture to force a
transient InputUI race. A passing control leaves those causal questions open.
