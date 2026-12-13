#!/usr/bin/env bash
set -euo pipefail
platform="${1:?ios or android}"
dir="$PWD/smart-farmer-frontend/mobile/acceptance/onesa"
fixture="$RUNNER_TEMP/onesa-device/ready.json"
evidence="$RUNNER_TEMP/onesa-evidence"
mkdir -p "$evidence"
grant_android_debug_network() {
  # API 37 gates Expo's localhost bundle behind this runtime grant.
  # Clearing the disposable debug app removes it; older images lack the permission.
  if [[ "$(adb shell getprop ro.build.version.sdk | tr -d '\r')" -ge 37 ]]; then
    adb shell pm grant onesa.farmer android.permission.ACCESS_LOCAL_NETWORK
  fi
}
case "$platform" in
  ios)
    device=$(xcrun simctl list devices available -j | node -e "let t='';process.stdin.on('data',s=>t+=s).on('end',()=>console.log(Object.values(JSON.parse(t).devices).flat().find(d=>d.isAvailable&&d.name.startsWith('iPhone')).udid))")
    bash "$dir/ios-xctest/browser.sh" prepare "$device" || exit 1
    ;;
  android)
    flows=$(python3 "$dir/../android-flows.py")
    trap 'rm -rf "$flows"' EXIT
    # Exercise the dedicated Portal run at a 360x640dp compact phone viewport.
    # Both commands operate on this fresh CI emulator. Record what it applied.
    adb shell wm size 720x1280
    adb shell wm density 320
    { adb shell wm size; adb shell wm density; } | tee "$evidence/android-display.txt"
    for port in 8081 46501 46502 46504; do adb reverse tcp:"$port" tcp:"$port"; done
    user_id=$(adb shell am get-current-user | tr -d '\r')
    for attempt in {1..45}; do
      if adb shell am get-started-user-state "$user_id" | grep -q RUNNING_UNLOCKED; then break; fi
      sleep 1
    done
    adb install -r smart-farmer-frontend/mobile/android/app/build/outputs/apk/debug/app-debug.apk
    device=$(adb get-serialno)
    grant_android_debug_network
    # Reading the actual app's sign-in config needs only the local debug API;
    # its signed-out screenshot can survive a separate OS trust failure.
    private="$RUNNER_TEMP/onesa-device/before-trust"
    mkdir -p "$private"
    adb shell am start -n onesa.farmer/.MainActivity
    if maestro --device "$device" test --test-output-dir "$private" --debug-output "$private" "$flows/onesa/entry.yaml" > "$private/run.log" 2>&1; then
      screenshot=$(find "$private" -type f -iname '*signed-out-smart-farmer*.png' -print -quit)
      if [[ -n "$screenshot" ]]; then cp "$screenshot" "$evidence/android-signed-out.png"; fi
      echo 'Native sign-in entry shown before credential input' | tee "$evidence/android-entry.txt"
    else
      node "$dir/redact.mjs" "$private" | tee "$evidence/android-entry.txt"
    fi
    ca_private="$RUNNER_TEMP/onesa-device/ca-install"
    mkdir -p "$ca_private"
    if ! bash "$dir/android-trust/install.sh" "$RUNNER_TEMP/onesa-device/ca.crt" > "$ca_private/run.log" 2>&1; then
      echo 'FAIL Android user CA installation in Settings. Portal sign-in scenarios UNTESTED.' > "$evidence/android-results.txt"
      maestro --device "$device" hierarchy > "$ca_private/hierarchy.json" 2>/dev/null || true
      node "$dir/redact.mjs" "$ca_private" > "$evidence/android-ca-landmarks.txt"
      exit 1
    fi
    ;;
  *) exit 2;;
esac
# Each role starts with a freshly cleared browser and Farmer data. Keep every
# resulting credential, cookie and raw Maestro diagnostic on the runner only.
read_fixture() { node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1]))[process.argv[2]])' "$fixture" "$1"; }
ios_probe_services() {
  local endpoint family
  local families
  # A clean boot or runner handoff can temporarily starve either local API.
  # Check each database-backed readiness route as well as the public config.
  # That establishes real SQL readiness after simulator boot before the
  # first issuer request writes to the database. Arguments are curl options.
  local portal="${PORTAL_TEST_ORIGIN:-https://localhost:46501}"
  local farmer="${FARMER_TEST_ORIGIN:-https://127.0.0.1:46502}"
  for endpoint in "$portal/api/v1/ready" "$portal/api/v1/account/config" \
                  "$farmer/ready" "$farmer/v1/onesa/config"; do
    families=(--ipv4)
    if [[ "$endpoint" == https://localhost:* ]]; then families+=(--ipv6); fi
    for family in "${families[@]}"; do
      curl "$family" --cacert "$RUNNER_TEMP/onesa-device/ca.crt" --noproxy '*' \
        --fail --silent --max-time 5 "$@" "$endpoint" --output /dev/null || return 1
    done
  done
}
ios_services_ready() {
  ios_probe_services --show-error --retry 8 --retry-all-errors --retry-max-time 60
}
# Hosted Macs can stall the local fixture for over a minute after a fresh
# simulator boot, even once one probe has passed. Before launching a role, wait
# up to two minutes for two consecutive passes where every read-only probe
# answers within 5 seconds without a retry. Only the readiness check fails a role.
ios_services_settled() {
  local round clean=0
  for round in $(seq 1 24); do
    if ios_probe_services 2>/dev/null; then clean=$((clean + 1)); else clean=0; fi
    if (( clean >= 2 )); then
      printf 'ONESA_DEVICE_SETTLED round %s\n' "$round"
      return 0
    fi
    sleep 5
  done
  printf 'ONESA_DEVICE_SETTLED unsettled\n'
}
ios_maestro() {
  local seconds=$1
  shift
  python3 "$dir/run-bounded.py" "$seconds" maestro --device "$device" "$@"
}
run_identity_flow() {
  local phase_state="$1" phase_role="$2" phase_dir="$3"
  shift 3
  if [[ "$platform" == android ]]; then
    # One UI driver at a time. Chrome DOM interaction uses the already-open OS
    # browser and its real cookies; it never extracts or injects a callback.
    mkdir -p "$phase_dir/entry" "$phase_dir/complete"
    maestro --device "$device" test "$@" -e FLOW_STATE="$phase_state" --test-output-dir "$phase_dir/entry" --debug-output "$phase_dir/entry" "$flows/onesa/android-entry.yaml" > "$phase_dir/entry.log" 2>&1 &&
      node "$dir/chrome-browser.mjs" "$phase_role" "$phase_state" "$fixture" "$device" "$phase_dir/browser-target.json" > "$phase_dir/browser.log" 2>&1 &&
      maestro --device "$device" test "$@" -e FLOW_STATE="$phase_state" --test-output-dir "$phase_dir/complete" --debug-output "$phase_dir/complete" "$flows/onesa/android-complete.yaml" > "$phase_dir/complete.log" 2>&1
  else
    # Keep the installed app and its hosted Safari sheet under one UI driver
    # for cold, remembered-account and denial flows. Preserve the device and
    # the real issuer cookies between a role's cold and active phases.
    local identity_status=0 join_observer_pid=''
    if [[ "${EXPO_PUBLIC_NATIVE_SESSION_TRACE:-0}" == 1 ]]; then
      # FD 9 is owned by this optional per-case observer. Only parsed fixed
      # records leave its log reader; the native command inherits no writer.
      if exec 9> >(exec node "$dir/join-trace-observer.cjs" "$device" \
        > "$evidence/ios-$phase_role-$phase_state-join-trace.txt" 2>/dev/null); then
        join_observer_pid=$!
      fi
    fi
    bash "$dir/ios-xctest/browser.sh" test "$device" "$phase_role" "$phase_state" 9>&- || identity_status=$?
    if [[ -n "$join_observer_pid" ]]; then
      # An observer that already exited can close its pipe. Keep any SIGPIPE
      # inside this subshell and preserve the original native exit status.
      (printf '%s\n' stop >&9) 2>/dev/null || true
      exec 9>&-
      wait "$join_observer_pid" 2>/dev/null || true
    fi
    return "$identity_status"
  fi
}
status=0
for role in cancel member admin; do
  if [[ "$platform" == ios ]]; then
    xcrun simctl erase "$device"
    xcrun simctl boot "$device"
    xcrun simctl bootstatus "$device" -b
    xcrun simctl keychain "$device" add-root-cert "$RUNNER_TEMP/onesa-device/ca.crt"
    xcrun simctl install "$device" "$RUNNER_TEMP/native-ios/Build/Products/Release-iphonesimulator/SmartFarmer.app"
    # XCTest launches the installed app and its embedded bundle on this clean device.
  else
    # The disposable Android emulator occasionally drops its shell transport
    # between finished member and fresh admin journeys (adb exit 255). Retry
    # only the pre-input reset; never replay a credential or product action.
    reset_ok=false
    for reset_attempt in 1 2 3; do
      if adb get-state >/dev/null 2>&1 &&
         adb shell pm clear com.android.chrome &&
         adb shell pm clear onesa.farmer &&
         grant_android_debug_network &&
         adb shell am start -n onesa.farmer/.MainActivity; then
        reset_ok=true
        break
      fi
      sleep 5
    done
    if [[ "$reset_ok" != true ]]; then
      printf 'FAIL Android fresh role reset before %s: emulator transport unavailable\n' "$role" | tee -a "$evidence/android-results.txt"
      exit 1
    fi
  fi
  states=(cancel)
  opts=()
  if [[ "$role" != cancel ]]; then
    states=(cold active)
    if [[ "$platform" == android ]]; then
      prefix=$(echo "$role" | tr '[:lower:]' '[:upper:]')
      opts=(-e ROLE="$role" -e EMAIL="$(read_fixture "${prefix}_EMAIL")" -e PASSWORD="$(read_fixture PASSWORD)" -e MFA="$(read_fixture ADMIN_MFA)" -e INVITE="$(read_fixture "${prefix}_INVITE")" -e FARM_NAME="$(read_fixture FARM_NAME)" -e FORUM_TITLE="$(read_fixture FORUM_TITLE)" -e FORUM_DISCUSSION_ID="$(read_fixture FORUM_DISCUSSION_ID)")
    fi
  fi
  reference=''
  for state in "${states[@]}"; do
    private="$RUNNER_TEMP/onesa-device/$role-$state"
    mkdir -p "$private"
    # Add arguments through positional parameters, including the empty cancel set
    # on the older Bash shipped by macOS runners.
    set -- ${opts[@]+"${opts[@]}"}
    # Bind allowlisted issuer responses to the appropriate planned role/phase.
    if [[ "$platform" == ios ]]; then
      if ! ios_services_ready; then
        printf 'FAIL iOS fixture readiness before %s %s\n' "$role" "$state" | tee -a "$evidence/ios-results.txt"
        status=1
        break
      fi
      ios_services_settled | tee -a "$evidence/ios-results.txt"
      printf 'START %s %s %s\n' "$role" "$state" "$(date -u +%FT%TZ)" | tee -a "$evidence/ios-results.txt"
      portal_log_start=$(wc -l < "$RUNNER_TEMP/onesa-device/fixture.log")
    fi
    if run_identity_flow "$state" "$role" "$private" "$@" &&
       { [[ "$platform" != ios ]] || awk -v from="$portal_log_start" -v role="$role" -v phase="$state" \
           -f "$dir/verify-ios-receipts.awk" "$RUNNER_TEMP/onesa-device/fixture.log"; } &&
       { [[ "$state" == cancel ]] || { mapped=$(node "$dir/verify.mjs" "$role" "$fixture") && [[ "$state" == cold || "$mapped" == "$reference" ]]; }; } &&
       { [[ "$platform" != android ]] || node "$dir/chrome-complete.mjs" "$device" "$private/browser-target.json" > "$private/browser-cleanup.log" 2>&1; }; then
      reference="${mapped:-}"
      echo "$role $state PASS" | tee -a "$evidence/$platform-results.txt"
      passed=true
    else
      status=1
      echo "$role $state FAIL" | tee -a "$evidence/$platform-results.txt"
      if [[ "$platform" == ios && "$state" == cold ]]; then
        # Observe the server after failure without replaying an invitation or
        # converting a failed UI journey into a pass. Private errors stay local.
        membership_receipt='ONESA_DEVICE_MEMBERSHIP probe-unavailable'
        if receipt=$(python3 "$dir/run-bounded.py" 12 node "$dir/verify.mjs" "$role" "$fixture" --presence 2> "$private/membership-presence.log"); then
          case "$receipt" in
            'ONESA_DEVICE_MEMBERSHIP expected true'|'ONESA_DEVICE_MEMBERSHIP expected false') membership_receipt="$receipt" ;;
          esac
        fi
        printf '%s\n' "$membership_receipt" | tee -a "$evidence/ios-results.txt"
      fi
      # List the matching visible controls (never screen text, tokens or input).
      if [[ "$platform" == ios && "$state" != active ]]; then
        ios_maestro 30 hierarchy --no-reinstall-driver > "$private/hierarchy.json" 2>/dev/null || true
      elif [[ "$platform" == android ]]; then
        maestro --device "$device" hierarchy > "$private/hierarchy.json" 2>/dev/null || true
      fi
      # Run 49116031748: say whether the seeded discussion entry was in the
      # failure hierarchy. The redactor prints a fixed word, never the id.
      seeded_discussion=''
      if [[ "$platform" == android && "$role" != cancel ]]; then seeded_discussion=$(read_fixture FORUM_DISCUSSION_ID); fi
      FORUM_DISCUSSION_ID="$seeded_discussion" node "$dir/redact.mjs" "$private" | tee -a "$evidence/$platform-results.txt"
      if [[ "$state" == cold ]]; then echo "$role active UNTESTED (cold did not complete)" | tee -a "$evidence/$platform-results.txt"; fi
      passed=false
    fi
    if [[ "$platform" == ios ]]; then
      # Raw logs, data, credentials and callbacks stay private to the runner.
      awk -v from="$portal_log_start" 'NR>from && NF==4 && $1=="ONESA_DEVICE_HTTP" && $2~/^(config|authorize|callback-page|session)$/ && $3~/^[1-5][0-9][0-9]$/ && $4~/^[0-9]+$/ && length($4)==13 { print }' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/$platform-results.txt"
      # Fixed phase/status/duration, TLS categories with handshake duration and
      # time only. No path, query,
      # record, response body, socket address or arbitrary error leaves the runner.
      awk -v from="$portal_log_start" 'NR>from && count<128 && ((NF==5 && $1=="ONESA_DEVICE_NETWORK" && $2~/^(config|forum-feed|session|token|identity-session)$/ && $3~/^(start|finish|close)$/ && $4~/^(0|[1-5][0-9][0-9])$/ && $5~/^(0|[1-9][0-9]*)$/ && length($5)<=7 && $5<=3600000) || (NF==5 && $1=="ONESA_DEVICE_TLS" && $2~/^(farmer|portal)$/ && $3~/^(certificate|reset|timeout|handshake)$/ && $4~/^(0|[1-9][0-9]*)$/ && length($4)<=7 && $4<=3600000 && $5~/^[0-9]+$/ && length($5)==13)) { print; count++ }' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/$platform-results.txt"
      awk -v from="$portal_log_start" 'NR>from && count<32 && /^ONESA_DEVICE_ACCOUNT (config|interaction) ([45][0-9][0-9]|upstream-error)$/ {print; count++}' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/$platform-results.txt"
      awk -v from="$portal_log_start" 'NR>from && /^ONESA_DEVICE_AUTHORIZE_ERROR (connection-reset|connection-refused|connection-timeout|database-capacity|database-statement-cancelled|database-shutdown|database-connect-timeout|database-connection-terminated|unexpected)$/ {print}' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/$platform-results.txt"
      awk -v from="$portal_log_start" 'NR>from && /^ONESA_DEVICE_ACCOUNT_ERROR (connection-reset|connection-refused|connection-timeout|database-capacity|database-statement-cancelled|database-shutdown|database-connect-timeout|database-connection-terminated|unexpected)$/ {print}' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/$platform-results.txt"
      awk -v from="$portal_log_start" 'NR>from && /^ONESA_DEVICE_PORTAL (login|continue|cancel) [1-5][0-9][0-9]$/ {print; seen=1} END {if (!seen) print "No Portal interaction submission response observed for this attempt."}' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/$platform-results.txt"
      if [[ "$state" == cold ]]; then
        awk -v from="$portal_log_start" 'NR>from && /^ONESA_DEVICE_JOIN (request|input (member|admin) (true|false)|input-unavailable|response [1-5][0-9][0-9])$/ {if ($2=="request") seen=1; if (count++<64) print; else if (count==65) print "ONESA_DEVICE_JOIN receipt-limit-reached"} END {print "ONESA_DEVICE_JOIN request-observed " (seen ? "true" : "false")}' "$RUNNER_TEMP/onesa-device/fixture.log" | tee -a "$evidence/ios-results.txt"
      fi
    fi
    if [[ "$passed" == false ]]; then break; fi
  done
  # Only the intentionally named, confirmed signed-out frame is shareable.
  signed_out=$(find "$RUNNER_TEMP/onesa-device/$role-${states[0]}" -type f -iname '*signed-out-smart-farmer*.png' -print -quit)
  if [[ -n "$signed_out" ]]; then cp "$signed_out" "$evidence/$platform-$role-signed-out.png"; fi
  if [[ "$platform" == ios ]]; then xcrun simctl shutdown "$device"; fi
done
exit "$status"
