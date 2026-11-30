# Maestro status-bar comparison

This is a separate diagnostic for the iPhone XCTest server failure observed on
30 November 2026. It is **not a Smart Farmer acceptance pass or a proven fix**.
No product screen, authentication rule, native flow, assertion, retry policy or
existing workflow deadline is changed. The recorded attempts below distinguish
completed Darwin build/regression evidence from the still-unqualified comparison.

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
   device type. Require the original available ARM64 runtime: identifier
   `com.apple.CoreSimulator.SimRuntime.iOS-26-4`, version `26.4.1`, build `23E254a`.
   Its display name is iOS 26.4. An absent, unavailable, ambiguous or different
   build fails setup; no runtime download or fallback occurs. Fix `DEVELOPER_DIR`
   for the whole comparison.
2. Compile and ad-hoc sign a disposable UIKit form with no network or stored data.
   It contains title/body fields in a scrolling sheet, real keyboard show/hide
   observations and an input-dependent completed-record counter. Preserve the
   signed `.app` ZIP and each member's path, mode, size and hash before read-only
   verification. Check the actual bundle/executable identity, ARM64 simulator
   platform, compatible minimum OS, selected build SDK and signature consistency.
   Retain the actual Info.plist, linkage, build and signature output. The build SDK
   need not equal the simulator runtime version. The fixture construction is
   unchanged, and the same verified bytes/modes must precede both installations.
3. Build the **unmodified source control** with the documented `installDist`
   path. Run the real Java resource extractor. Check that every extracted product
   has the same content as its packaged resource, the resources match the current source build,
   embedded source matches the lock, and the test binary is ARM64 with the selected
   Xcode/SDK. Record all JAR/resource/executable hashes.
4. On a fresh iPhone 17 Pro using the selected runtime, set the simulated status
   bar clock to 09:41 and run the fixed synthetic flow once. It performs 12
   title-entry, keyboard-dismissal, body-entry and save cycles in one normal
   Maestro session, with mandatory visible assertions for the fields, entered
   text, keyboard states and clock presence. Failure is retained without rerunning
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
`commands.json`: 60 clock-presence checks, 24 shown-keyboard checks, 36 hidden-keyboard
checks, both fields and entered values in every cycle, and the final count of 12.
The keyboard label comes from real UIKit keyboard show/hide notifications. The
clock override uses Apple's documented
[simctl status-bar command](https://developer.apple.com/videos/play/wwdc2020/10647/).
The fixed visual clock remains useful for comparable screenshots, but the retained
accessibility labels contain live time. The mandatory clock selector accepts only
a complete valid 24-hour value, or a 12-hour value with `AM`/`PM` separated by one
space, no-break space or narrow no-break space. It rejects invalid hours/minutes
and unrelated prefixes/suffixes; it does not require accessibility time to equal
the screenshot override. All five clock checks in each of the 12 cycles remain.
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
synthetic journey, 3 minutes per fixture installation, 3 minutes per simulator
boot, and 100 minutes for the job.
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

### Second setup attempt and runtime fidelity

[Run 46483016383](https://github.com/DruHustle/smart-farmer/actions/runs/46483016383)
at source `6f6b3aa61f76f0697ecaf17ed25bf621986afad0` completed first runtime discovery
in 5.776 seconds, the unmodified distribution build in 418.617 seconds and actual
Java extraction in 2.175 seconds. Its simulator bootstatus finished in 95.932
seconds. The fixture installer then exceeded its unchanged 60-second bound,
recording exit 124 and no stdout/stderr. No control journey, Swift regression,
patched build or candidate journey executed. The verified artifact retained
control package identity, but not the complete fixture `.app`; no package defect
or host-service cause was established.

That diagnostic selected the latest runtime, iOS 26.5/build 23F77. The original
farm failure instead used iPhone 17 Pro on the runtime named iOS 26.4, whose
actual version is 26.4.1/build 23E254a. Original helper/XCTest logs record the exact
build path and version, and the second diagnostic's inventory lists that runtime
as available for ARM64. The exact runtime lock corrects experiment drift; it does
not identify the installation timeout's cause. The recorded Xcode 26.6/SDK 26.5
matched the original build environment. The existing workflow still records and
uses the host-selected toolchain, then fixes `DEVELOPER_DIR` for the comparison;
this change adds no Xcode override.

Fixture verification adds evidence without changing construction. Apple's
[code-signing guidance](https://developer.apple.com/documentation/technotes/tn3161-inside-code-signing-certificates)
distinguishes signature consistency from proof of installation or execution on a
destination. A verified fixture package still requires actual installation and
the unchanged synthetic assertions.

If the first fixture installation times out, the existing client termination
finishes before a one-time observation collection. It has a 45-second overall
allowance and at most 512 KiB of retained text including metadata. Individual
queries have 5–10-second bounds and byte limits. The collection records host load,
memory/free-disk counters, selected installer/CoreSimulator process rows without
arguments or environment, and owned-simulator `installd`/`lsd` logs restricted to
the UTC interval captured immediately before installation through termination.
Apple documents [time and predicate filtering](https://developer.apple.com/documentation/technotes/tn3163-understanding-the-synchronization-of-nspersistentcloudkitcontainer)
for `log show`. No broad host logs, logging reconfiguration or system-service
sampling/signals are used. A single container lookup records only post-timeout
availability; it cannot convert a late installation into a passing command.

Observation failures, truncated output and query timeouts are retained separately.
They cannot replace the installation timeout, continue the comparison or prevent
owned-simulator cleanup. Cleanup failures also remain secondary to the original
installation error. The collection runs before disposal, with no install retry,
warm-up or active-journey restart.

### Third attempt and live accessibility clock

[Run 46490078359](https://github.com/DruHustle/smart-farmer/actions/runs/46490078359)
at source `8b0d7aad172cb8d2498d0beb8a03e9e735aeea20` used the locked
26.4.1/build 23E254a runtime and Xcode 26.6/SDK 26.5. Both distributions built and
passed extraction/identity checks; the same verified fixture installed within
the unchanged 60-second bound on both simulators. All eight Swift regression
tests passed, and all owned-simulator cleanup commands succeeded.

Both journeys then failed the first clock assertion before any keyboard
transition. Each retained screenshot shows 9:41, while the corresponding
accessibility node reads `7:16\u202fPM` for control and `7:24\u202fPM` for patched
(the escaped character is a narrow no-break space). Neither retained log set
contains the original invalid-AX/status-bar/server/refusal failure signature.
The recorded `candidate_failed` outcome reflects the failed assertion and does
not establish a candidate driver defect. This attempt does not qualify the patch.
The clock-presence correction changes only the five selectors and their exact
expected assertion value; all 182 mandatory ordered assertions, source/runtime
pins, fixture bytes, driver patches and limits remain unchanged.

### Fourth attempt and fixture-install setup allowance

[Run 46497019378](https://github.com/DruHustle/smart-farmer/actions/runs/46497019378)
at source `45dcf6c075afb7ad26d3225c24dbfe573c896142` again used the locked runtime
and the same Xcode/SDK. Every signed fixture member's bytes, size and mode matched
the prior fixture that installed successfully in 45.634 and 54.641 seconds.
This attempt's installation exceeded the 60-second cap, recording exit 124 and
63.220 seconds including termination. No control journey, Swift regressions,
patched build or candidate journey ran; the corrected clock selector was not
exercised.

Retained installer logs show the fixture's installation request arriving about
60 seconds after command start, followed by placeholder installation beginning.
They contain no fixture rejection or completed installation. The separate
5-second container lookup also timed out, so late availability is unknown.
High post-timeout host load does not prove the cause of the delay. The original
failure and its verified artifact remain retained as setup-only evidence.

The shared fixture-install helper now permits one installation command up to
180 seconds for each of control and candidate. This gives accepted setup work
up to two additional minutes per simulator within the unchanged 93-minute step
and 100-minute job caps; it is not a measured upper bound or a guaranteed fix.
It does not retry installation or alter Maestro's normal driver startup deadline.
The runtime lock, fixture construction/identity, source pins, eight Swift tests,
all 182 ordered assertions, boot/discovery/build/journey limits, and bounded
post-timeout observations with primary-error preservation and cleanup are
unchanged. This setup allowance supplies no driver qualification evidence by
itself.

## Interpreting the outcome

| Outcome | Exit | Meaning |
| --- | --- | --- |
| `controlled_reproduction_candidate_survived` | 0 | The rebuilt control failed with the original AX/status-bar/server/connection-refusal signature; all eight regressions and the patched synthetic run's mandatory form/keyboard/clock assertions passed. Full native acceptance is still required. |
| `inconclusive_control_did_not_reproduce` | 2 | Both may pass, but the baseline did not expose the failure. This does not qualify the proposed fix. |
| `inconclusive_control_failed_elsewhere` or `inconclusive_control_timed_out` | 2 | The control failure cannot establish the intended comparison. |
| `candidate_failed` or `diagnostic_failed` | 1 | A candidate, build, regression, identity or evidence check failed. Inspect the retained cause. |

`summary.json` records source/input hashes and the exact conclusion. Artifacts
retain public toolchain metadata, synthetic logs/screenshots, any failure hierarchies, the
regression result bundle, the signed synthetic fixture, product identities and generated simulator resource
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
