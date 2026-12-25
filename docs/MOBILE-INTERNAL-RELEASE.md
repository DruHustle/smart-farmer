# Internal mobile store pipeline

## Validate without signing

Choose **Run workflow** on **Internal mobile store release** and leave
`platform` at `validate`. Leave the SHA, build number and Play review blank or
unchecked. This tests the selected revision, checks its release contract, runs
the native test suite and exports the iOS and Android JavaScript bundles.
Validation has no signing or store credentials and publishes nothing.

Run **Native acceptance** with the invoice replay enabled and diagnostics-only disabled
on current main if a non-mobile change omitted the installed checks. Both
installed platforms and every other required job must pass on the same SHA
before signing. A JavaScript export alone cannot qualify a native release.

## Sign and distribute

The repository owns `.github/workflows/mobile-internal-release.yml` and its local
`scripts/mobile_release/` implementation. Pull requests run credential-free native
source and release-contract checks. Publication is an explicit `workflow_dispatch`
on **current main**, with the exact reviewed `source_sha`, a deliberately chosen
unused positive `build_number`, and `android`, `ios`, or `both`. The separate
`android-console` choice prepares the first signed Play Console upload; it does
not authenticate to Google or publish a release.

For `android`, `both`, or `android-console`, an authorized operator must inspect
this app's Google Play Console Publishing overview immediately before dispatch. Confirm there are
no unrelated changes ready to send for review and no concurrent Console/API writer.
Set `play_console_reviewed=true` only after that fresh observation. The input
defaults to false on every dispatch; an unset or false value stops every Android choice
before build or signing work. This is an operational check that an already
authorized operator or assistant can perform, not a request for new permission.
If the Console state cannot be checked, leave the input false and do not dispatch
Android. An iOS-only release does not require this Google Play observation.

All Android choices also require `GITHUB_RUN_ATTEMPT=1`. GitHub's **Re-run jobs**
reuses old inputs, so it cannot supply a fresh Console observation. The early
workflow gate and uploader both reject missing, malformed or later attempts.
Inspect any previous provider outcome first, then make a new dispatch after
checking the Console again. Do not use a rerun to replay an uncertain upload.

The workflow runs source checks first, then builds, signs, verifies and uploads the
same artifact. Its protected environment is **mobile-internal**, restricted to main.
The committed marketing version and release manifest define this build.
Only the disposable runner checkout receives the supplied native build counter.
Record that counter with the source SHA; the pipeline does not guess a new version
or change the checked-in product version. Existing release, staged acceptance and
hardware gates still apply before dispatch. Internal beta distribution does not
establish public launch or physical-device acceptance.

## First Google Play upload

Google's [Edits guide](https://developers.google.com/android-publisher/edits)
requires an initial upload through Play Console before the Edits API can manage
an app. An empty app record or draft release is insufficient. Its guide uses the
older APK terminology; the [current first-release instructions](https://support.google.com/googleplay/android-developer/answer/9859348)
require an Android App Bundle for a new app.

Use `platform=android-console` for this one-time preparation, with the reviewed
current-main SHA, an independently checked unused build counter and the fresh
Console observation above. It uses the same protected main-only environment,
independent product CI gates, prepared-source snapshot, native compilation,
upload-key signing, strict signature checks, package/version inspection and
16 KB native-library checks as the normal Android release. It rechecks current
main, all required CI results and the prepared source after signing. Only this
explicit choice uses signing-only input preflight. It receives no Google API
credential, runs neither Google OAuth nor any Play API operation, and leaves the
receipt at `signed-not-uploaded`. Normal `android`/`both` preflight and upload
requirements are unchanged.

After a successful preparation run:

1. Download the direct **upload.aab** artifact and the existing
   **internal-android-SHA-build** archive containing `receipt.json`. The direct
   AAB is retained without an enclosing ZIP and only after signing and the final
   exact-source checks succeed. A failed run's retained diagnostics are not a
   ready-to-upload release.
2. Check the AAB's SHA-256 against `artifactSha256` in the receipt. Confirm the
   receipt's repository, source SHA, package (`appId`), marketing version, build
   counter, prepared-source digest and pinned upload-certificate fingerprint.
   Recheck that this source is still current main and that its required native
   and product checks succeeded before uploading the exact bytes.
3. In the existing app's **Internal testing** release, follow the first-release
   Console flow and upload that AAB. Preserve the configured Google-managed app
   signing identity and selected internal tester lists. Verify the resulting
   package, version/build and upload-certificate fingerprint against the receipt
   before confirming the internal release. Any new legal consent remains a
   separate account-owner action.
4. Record the observed Console result separately from the unchanged signing
   receipt. Confirm the actual internal release and tester availability; a
   successful preparation workflow alone is not a store deployment.

Subsequent releases can use `android` or `both` with a new unused build counter
after inspecting the previous outcome and completing a fresh Console check.
Do not re-upload the first bundle through the API or reuse its consumed counter.
The Console can support [internal testing before full app setup](https://support.google.com/googleplay/android-developer/answer/9845334);
this does not waive the repository's native acceptance, source or signing gates.

The source check reads the current `main` reference and check runs with the
workflow's read-only GitHub token on public and private repositories. It leaves
checkout credentials disabled and stops if the reference cannot be confirmed
or has moved since dispatch.

The `requiredChecks` list in `.github/mobile-release.json` names the product CI
checks that must have completed successfully on that exact main SHA. The workflow
reads GitHub check runs with a read-only token before preparation and again before
upload. Only GitHub Actions results from an independent run qualify; a missing,
queued, skipped, cancelled or failed check blocks publication. The release workflow
cannot qualify itself. If path filters omitted a required product workflow on a
new main commit, run that existing qualification workflow for the exact main
commit and inspect its result before dispatching a release.

Packaging snapshots every tracked source file, including backend code, workflows,
lockfiles, file modes and symlinks. Each native preparation step can record changes
only to its named generated project inputs or explicit version counters. All other
tracked changes, staged changes and unexpected untracked source block signing or
upload. The signed receipt binds the prepared-source snapshot digest as well as
the artifact digest; the previous unconditional dirty-tree exception is absent.

At the CocoaPods checkpoint, Farmer's tracked app privacy manifest may gain only
the exact required APIs of its proven, reviewed build profile, while
preserving existing app reasons and every collection, tracking and other field.
The source-state digest binds the resulting file. No new app privacy declaration
or store label is introduced by this build transformation.

`scripts/mobile_release/privacy-inputs.json` records package versions and lockfile
integrities plus SHA-256 hashes of the aggregation helper, contributing manifests
and their resource-bundle podspecs. The complete locked set is React Native 0.88.1,
Expo Application 58.1.2, Constants 58.0.15, FileSystem 58.0.13,
Notifications 58.1.8 and System UI 58.0.7: 23 pinned files across six packages.
That complete source inventory is retained independently of where CocoaPods
places each declaration. The current profile additionally pins the app package,
Podfile and properties, Expo's 58.0.17 selection/patching code, and both locked
FileSystem precompiled archives. Configuration or environment overrides that
select source, fallback or custom precompiled inputs require a new review.
Credential-free quality checks validate the actual installed inputs after `npm ci`;
the CocoaPods checkpoint checks them again and records the input hashes.
The selected `ExpoFileSystem` external source must be its exact `:podspec` entry,
with matching generated `Podfile.lock` and `Pods/Manifest.lock`, a current Podfile
checksum, and the expected installed XCFramework metadata and privacy resources.
Its source fallback uses `:path` and is refused. Framework files alone do not prove
selection. Every later source verification rechecks these inputs and the recorded
selection before build/sign/upload, so changed ignored Pod resources or resolved
metadata cannot retain the same valid prepared-source receipt.
The existing credential-free `iOS device archive` job also calls
`source_guard.py --prepared-manifest` immediately after its real `pod install`,
compares the output with the committed app declarations, and retains sanitized
manifest/input hashes alongside the unsigned archive. Dependency fixture tests
and Linux input checks do not establish that this macOS step has passed; inspect
the exact workflow result before claiming real CocoaPods qualification.

| Required API category | Current app aggregate | FileSystem framework bundle |
| --- | --- | --- |
| FileTimestamp | `C617.1` | `0A2A.1`, `3B52.1` |
| DiskSpace | — | `85F4.1`, `E174.1` |
| SystemBootTime | `35F9.1` | — |
| UserDefaults | `CA92.1` | — |

Both independently retained `08194e2` and `8364db0` iPhone archives contain the
three-category app aggregate above and a separate FileSystem privacy bundle
inside its precompiled framework. React Native scans resolved resource-bundle
files, not every manifest nested inside vendored frameworks. The current
precompiled FileSystem tarballs have no root manifest matching the source
podspec's resource-bundle glob. Requiring the full source-manifest union in the
app would therefore reject this legitimate output. The gate accepts only the
aggregate matching the proven current profile; it does not accept either union
based on whichever manifest happens to exist. Exact retained app and dependency
bytes are included as regression fixtures with their provenance and hashes.
Missing or extra reasons, changed input files, another dependency version,
symlinks (including parent directories), executable files and duplicate plist
keys fail closed. Dependency or app privacy changes require a reviewed contract
update; ordinary native preparation cannot rewrite data-collection declarations.

## Store identity

Use **Onesa Farmer** with Android package `onesa.farmer` and iOS bundle ID
`onesa.smartfarmer`. The release manifest stores them in `androidPackage`
and `appId` respectively. Each receipt records the target platform's ID in
`appId`. Keep the Xcode scheme `SmartFarmer` and the `smartfarmer://` callback.
Confirm the matching store records, app-specific permissions and iOS
provisioning profile before distribution. Keep earlier app records
and any installed data intact.

See `.github/mobile-release.json` for this product's package, Xcode target and app ID.
A mismatched package, version, signing certificate, Apple team or provisioning
profile stops before upload.

## Protected inputs

Missing values fail preflight with **names only**. Do not place credentials in Git,
workflow inputs, repository variables, command text, artifacts or logs. Configure
values in this repository's protected `mobile-internal` environment.

| Android secret | Purpose |
| --- | --- |
| `ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64` | Base64 bytes of the existing Google Play upload keystore |
| `ANDROID_PLAY_UPLOAD_STORE_PASSWORD` | Its keystore password |
| `ANDROID_PLAY_UPLOAD_KEY_PASSWORD` | The independently confirmed upload-key password |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Required only for the legacy `service_account_json` authentication mode |

| Android variable | Purpose |
| --- | --- |
| `ANDROID_PLAY_UPLOAD_ALIAS` | Existing upload-key alias |
| `ANDROID_PLAY_UPLOAD_CERT_SHA256` | SHA-256 fingerprint independently read from Play Console |
| `GOOGLE_PLAY_AUTH_MODE` | `workload_identity_federation` for keyless Google authentication; unset or `service_account_json` retains the legacy JSON route |
| `GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER` | Required in WIF mode: `projects/756595281178/locations/global/workloadIdentityPools/smart-farmer-github/providers/github` |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL` | Required in WIF mode: `smart-farmer-play-publisher@onesa-mobile-releases.iam.gserviceaccount.com` |

### Keyless Google Play authentication

Smart Farmer can use GitHub OIDC and Google Workload Identity Federation (WIF)
without creating a service-account JSON key. Select the explicit WIF mode and the
dedicated provider and publisher above. Preflight verifies their exact identities
and all Android signing inputs without requiring an access token before the build.
Unknown modes, mismatched identities, or WIF variables without explicit WIF mode
stop the release. A configured WIF route never falls back to a stored JSON key.
To retain the legacy route, leave the two WIF identity variables empty and supply
the existing JSON credential.

Only the Android job has `id-token: write`. After compilation and signing, the
workflow rechecks current main, the exact independent CI results and the prepared
source snapshot. The pinned `google-github-actions/auth` action then requests a
600-second service-account access token with only the
`https://www.googleapis.com/auth/androidpublisher` OAuth scope. Its condition also
requires this dispatch's Console acknowledgement and run attempt 1. The action
creates no credential file and exports no Google environment variables. Only the
following upload step receives `GOOGLE_PLAY_ACCESS_TOKEN`; the uploader repeats
the source and store gates before any Play write. A missing or malformed token
leaves the signed receipt unchanged. Build subprocesses receive neither the token
nor GitHub's OIDC request variables.

The provider trusts GitHub's `https://token.actions.githubusercontent.com` issuer
with its default canonical provider audience. Its `google.subject` mapping is
`assertion.sub`, and its attribute condition restricts all of these claims:

```text
assertion.repository_id == '1444706892' &&
assertion.repository_owner_id == '51920419' &&
assertion.repository == 'DruHustle/smart-farmer' &&
assertion.ref == 'refs/heads/main' &&
assertion.sub == 'repo:DruHustle/smart-farmer:environment:mobile-internal' &&
assertion.workflow_ref == 'DruHustle/smart-farmer/.github/workflows/mobile-internal-release.yml@refs/heads/main'
```

The matching environment subject has `roles/iam.workloadIdentityUser` on only the
dedicated publisher service account. The account still needs app-specific Play
Console access, and the required Google APIs must be enabled. WIF authenticates
the release identity; it does not grant Play app permissions or satisfy store
setup, signing, native acceptance or Console review gates. No service-account
key creation policy needs to be relaxed. These protected settings are account
configuration; the workflow does not create or alter the provider or IAM bindings.

### Android artifact identity

The key password is not assumed to equal the store password. An existing direct APK
`android-distribution` key is not automatically the Play upload key. No replacement
key, reset request, certificate or new store record is generated. The unsigned AAB
must have no signer; the signed output must match the pinned upload certificate and
pass strict signature and bundle validation. React Native ARM64 libraries must meet
16 KB load alignment. CI-only Gradle limits are 4 GiB and two workers; normal project
settings are unchanged.

For Capacitor, both the AAB and exported IPA must contain the existing app ID,
the pinned customer API origin, a nonempty bundled index and every JavaScript
entry that index references. Missing or stale assets, a different origin and a
remote WebView URL stop before upload. Expo IPA validation still requires its
nonempty standalone JavaScript bundle.

### Apple signing and TestFlight

| Apple secret | Purpose |
| --- | --- |
| `APPLE_DISTRIBUTION_P12_BASE64` | Existing Apple Distribution certificate with its private key |
| `APPLE_DISTRIBUTION_P12_PASSWORD` | Password protecting that P12 |
| `APP_STORE_CONNECT_PRIVATE_KEY` | Existing App Store Connect API private key in PEM/P8 form |

| Apple variable | Purpose |
| --- | --- |
| `APPLE_TEAM_ID` | Existing enrolled team identifier |
| `APPLE_DISTRIBUTION_CERT_SHA256` | Independently verified distribution certificate fingerprint |
| `APP_STORE_CONNECT_KEY_ID` | Existing API key identifier |
| `APP_STORE_CONNECT_ISSUER_ID` | Existing API issuer UUID |
| `APP_STORE_CONNECT_APP_ID` | Existing numeric app record ID |
| `APP_STORE_CONNECT_INTERNAL_GROUP_ID` | Existing internal TestFlight group for that app |

The protected iOS job reads profile `MVS9788835` through the existing App Store Connect key after preparation. It requires active App Store distribution and production Push Notifications. An unavailable profile blocks signing. The Apple profile must be unexpired, name the exact bundle ID, contain the pinned
certificate, forbid development debugging and have no device/ad-hoc or enterprise
scope. App ID prefixes can differ from team IDs. Manual signing applies only to the
app target; Pods retain their own build configuration. No automatic provisioning,
new certificate issuance or signing-key export occurs. An ephemeral keychain and
profile are removed in `finally`, including handled interruption, and the hosted
runner's temporary release material is removed after artifact retention.

The macOS runner requires Xcode 26+, CocoaPods and its `xcodeproj` Ruby dependency,
and an altool version supporting `--p8-file-path`; missing tooling fails closed.
Only the IPA/AAB and a sanitized source/version/hash receipt are retained for seven
days. Provisioning/keychain files, P12/P8/keystore files, passwords and provider
responses are never added to artifacts.

## Provider behavior and recovery

Google Play requires its existing app record, initial console setup, Play App
Signing/upload certificate and internal track. The helper creates one edit, checks
all tracks and verifies the new version code exceeds every code they advertise.
It uploads the hash-bound bundle, changes **only internal**, validates,
and commits with `changesInReviewBehavior=ERROR_IF_IN_REVIEW`. It does not replace
production/closed tracks, cancel an active review, retry a failed commit, or fall
back to a public track. However, Google's commit operation can also submit
unrelated Console changes that are already ready for review. The active-review
error flag does not prevent that behavior, so the fresh Console observation above
is required for every Android dispatch. Keep other Console/API writers paused
until this operation finishes; if the observation is no longer current, stop and
check again before another dispatch.

The early workflow check uses this input directly. For provider operations, the
workflow passes the nonsecret observation as `PLAY_CONSOLE_REVIEWED=true` only
to its Android upload step. The uploader independently requires that exact
value and the first run attempt before any OAuth or provider request; neither a
repository/environment variable nor a previous receipt can supply the observation
for a new dispatch.
The acknowledgement is not saved in release state. The pipeline does not add a
`changesNotSentForReview` fallback. A known precommit failure attempts to delete
only its owned edit. A commit with an unknown response stays explicitly unknown
for console inspection.

Apple requires approved API access, the existing app and an existing **internal**
TestFlight group. The helper checks the app's bundle ID and group ownership before
upload. It validates/uploads with Apple's CLI, waits up to 30 minutes for the exact
marketing/build version to process, and assigns that build to the verified internal
group and records that assignment in the signed receipt. It then reads the build's
TestFlight beta details for up to five minutes. A successful job records
`internalBuildState=IN_BETA_TESTING`. If Apple reports pending compliance,
expiry or a missing testing state, inspect the assigned build and internal group.
Verify installation with an eligible tester. It creates no groups/testers/invitations and makes no public App Review
submission. Apple export-compliance/account-policy requirements may still block
processing or assignment and must be resolved in the owner's account.

The app declares `usesNonExemptEncryption: false`: it uses only the encryption built into
iOS: HTTPS, Keychain, the system hash and random functions, and Apple's CommonCrypto,
which Expo selects for the SQLCipher farm database (`SQLCIPHER_CRYPTO_CC`). The tracked
`Info.plist` repeats that answer, because the release does not run prebuild. The helper
checks the exported app for that answer before uploading, because Apple refuses a build
without it to every tester group. Review it again when a dependency adds its own encryption.

A group with TestFlight's **automatic distribution** already receives every processed
build. The helper reads that setting, sends no assignment for such a group and records
`internal-testflight-automatic`. For other groups it sends the assignment once and
records `internal-testflight-assigned`. If Apple refuses it, the release passes only when
Apple lists the group on that exact build. Otherwise the build is already uploaded:
add it to the group in TestFlight and do not upload it again.

A duplicate version or uncertain upload is not an instruction to choose another
counter and retry blindly. Inspect the recorded artifact digest and exact build in
the provider console first. `upload-started-outcome-unknown` is a failure state, not
proof of publication. Preserve the receipt and complete observation before starting
another upload. Store-side processing, tester eligibility and installation are
separate from a successful upload/track commit.

An Apple upload CLI nonzero exit, timeout or handled interruption is explicitly an
unknown provider outcome. Its receipt remains unknown, temporary API-key files are
removed, and the helper makes no second upload attempt. Generic tool failures do
not claim that no upload occurred.

## Verification

Before web promotion, resolve `farmer.onesa.eu` to its actual Vercel deployment
and record that deployment ID, source branch and commit. Historical web releases
have included features from a release branch ahead of `main`. Confirm the
candidate includes the currently serving capabilities and the intended change.
Check the callback, privacy and community-guidelines routes and the built
assets on the prospective deployment. Keep the prior verified production
deployment available for rollback. To restore it, select that deployment in
Vercel's production rollback flow and verify the canonical host and the same
routes again. For a faulty internal native build, halt distribution to the
affected tester group or track, preserve its receipt and replace it with a
corrected build whose version counter exceeds the installed release.

Run `python3 -m unittest discover -s scripts/mobile_release -p 'test_*.py'` and
`python3 scripts/mobile_release/release.py contract` at the root. Tests use synthetic
provider fixtures, temporary signing keys and real OpenSSL signature verification;
they never contact stores or use account credentials. The workflow additionally
installs the native package's committed lockfile, runs its tests/typecheck, and
compiles the actual release for the selected platform before signature validation.

The workflow source and credential-free regressions do **not** establish a signed
or store-accepted release. A successful run must supply the signed artifact digest,
provider receipt, processed internal build/track and installed-device acceptance.
Keep payment wallets, physical controllers, carrier services and other product
capabilities under their existing commissioning gates.

References: [Apple upload guidance](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/),
[Google edits](https://developers.google.com/android-publisher/edits),
[Google bundle upload](https://developers.google.com/android-publisher/api-ref/rest/v3/edits.bundles/upload),
[Google commit review behavior](https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit),
and [Google Console/API concurrency](https://developers.google.com/android-publisher/concurrency-considerations).

Keyless authentication references: [Google WIF for deployment pipelines](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines),
[Google authentication action v3.0.0](https://github.com/google-github-actions/auth/tree/7c6bc770dae815cd3e89ee6cdf493a5fab2cc093),
and [GitHub OIDC claims](https://docs.github.com/en/actions/reference/security/oidc).
