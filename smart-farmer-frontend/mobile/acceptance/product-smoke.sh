#!/usr/bin/env bash
set -euo pipefail
NATIVE_DIR="$PWD/smart-farmer-frontend/mobile"
EVIDENCE="$RUNNER_TEMP/native-evidence"
NATIVE_PLATFORM="${1:?Native platform is required}"
case "$NATIVE_PLATFORM" in android|ios) ;; *) exit 2 ;; esac
flows="$NATIVE_DIR/acceptance"
if [[ "$NATIVE_PLATFORM" == android ]]; then
  flows=$(python3 "$NATIVE_DIR/acceptance/android-flows.py")
  trap 'rm -rf "$flows"' EXIT
fi
NATIVE_DEVICE_ARGS=()
if [[ -n "${2:-}" ]]; then NATIVE_DEVICE_ARGS=(--device "$2"); fi
read -r NATIVE_PROJECT NATIVE_PLAN NATIVE_ASSET NATIVE_CAMERA NATIVE_EVENT NATIVE_LISTING NATIVE_SERVICE NATIVE_PURCHASE < <(node "$NATIVE_DIR/acceptance/fixture.mjs" ids)
run_product_flow() {
  local flow="$1" output="$EVIDENCE/$NATIVE_PLATFORM-$1"
  maestro "${NATIVE_DEVICE_ARGS[@]}" test \
    -e PROJECT_ID="$NATIVE_PROJECT" -e PLAN_ID="$NATIVE_PLAN" \
    -e ASSET_ID="$NATIVE_ASSET" -e CAMERA_ID="$NATIVE_CAMERA" \
    -e CAMERA_EVENT_ID="$NATIVE_EVENT" -e LISTING_ID="$NATIVE_LISTING" -e SERVICE_ID="$NATIVE_SERVICE" -e PURCHASE_INVOICE_ID="$NATIVE_PURCHASE" \
    --format junit --output "$output.xml" \
    --debug-output "$output" --test-output-dir "$output" "$flows/$flow.yaml"
}

if [[ "$NATIVE_PLATFORM" == ios ]]; then
  # XCTest can lose the remote accessibility window during a long sequence.
  # Start a fresh driver at each completed group while retaining the app and
  # fixture state. A failed group still stops the run without replaying writes.
  run_product_flow products-planning
  run_product_flow products-accounting
  run_product_flow products-operations
  # Run 46811171609 failed in Maestro's system status-bar AX snapshot after
  # a moderation submit. Use short groups and an app-scoped native driver
  # for the two single writes, with exact server readback between them.
  test -n "${2:-}" || { echo 'iOS simulator UDID required' >&2; exit 2; }
  # The seeded pump observation goes stale after 3600 s; renew it just before
  # the equipment command so a slow simulator boot cannot make the server
  # refuse the one real command press as telemetry_stale (run 49190582387).
  node "$NATIVE_DIR/acceptance/fixture.mjs" simulate > "$EVIDENCE/ios-simulator-refresh.txt"
  run_product_flow products-workspace-basics
  run_product_flow products-workspace-forum-report
  bash "$NATIVE_DIR/acceptance/onesa/ios-xctest/browser.sh" prepare "$2"
  run_product_flow products-workspace-forum-hide
  bash "$NATIVE_DIR/acceptance/submit-ios-forum-moderation.sh" "$2" hide
  node "$NATIVE_DIR/acceptance/fixture.mjs" verify-forum-moderation hide > "$EVIDENCE/ios-forum-hide-state.txt"
  run_product_flow products-workspace-forum-restore
  bash "$NATIVE_DIR/acceptance/submit-ios-forum-moderation.sh" "$2" restore
  node "$NATIVE_DIR/acceptance/fixture.mjs" verify-forum-moderation restore > "$EVIDENCE/ios-forum-restore-state.txt"
  run_product_flow products-workspace-forum-author
else
  node "$NATIVE_DIR/acceptance/fixture.mjs" simulate > "$EVIDENCE/android-simulator-refresh.txt"
  run_product_flow products
fi
node "$NATIVE_DIR/acceptance/fixture.mjs" verify-products > "$EVIDENCE/$NATIVE_PLATFORM-product-records.txt"
