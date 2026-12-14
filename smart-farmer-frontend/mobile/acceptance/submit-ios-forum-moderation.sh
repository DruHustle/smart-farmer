#!/usr/bin/env bash
# App-only XCTest after Maestro has read back the prepared moderation form.
# Never re-open, resubmit or mutate the fixture when a result is uncertain.
set -euo pipefail
device=${1:?simulator UDID required}
phase=${2:?hide or restore}
case "$phase" in hide) test_name=testSubmitForumHide ;; restore) test_name=testSubmitForumRestore ;; *) exit 2 ;; esac
work="$RUNNER_TEMP/onesa-device/native-browser-driver"
evidence="$RUNNER_TEMP/native-evidence"
shopt -s nullglob
runs=("$work"/build/Build/Products/*.xctestrun)
[[ ${#runs[@]} == 1 && -f "${runs[0]}" ]] || { echo 'Missing prepared native moderation runner' >&2; exit 1; }
result="$RUNNER_TEMP/ios-forum-$phase.xcresult"
log="$RUNNER_TEMP/ios-forum-$phase-xcode.log"
[[ ! -e "$result" && ! -e "$log" ]] || { echo 'Moderation runner already invoked; do not replay' >&2; exit 1; }
status=0
xcodebuild test-without-building -xctestrun "${runs[0]}" \
  -destination "platform=iOS Simulator,id=$device" \
  -parallel-testing-enabled NO -test-timeouts-enabled YES \
  -maximum-test-execution-time-allowance 120 \
  -resultBundlePath "$result" \
  -only-testing:FarmerBrowserTests/PortalColdTests/"$test_name" > "$log" 2>&1 || status=$?
awk '/^FARMER_FORUM_MODERATION (prepared|tapped|retried|closed)$/ {print}' "$log" > "$evidence/ios-forum-$phase-native.txt"
if (( status != 0 )); then echo 'Native moderation did not qualify; do not replay a write' >&2; exit "$status"; fi
xcrun xcresulttool get test-results summary --path "$result" | node -e '
let raw="";
process.stdin.on("data", x => raw+=x);
process.stdin.on("end", () => {
  const s=JSON.parse(raw);
  if (s.passedTests !== 1 || s.failedTests !== 0 || s.skippedTests !== 0) process.exit(1);
});'
