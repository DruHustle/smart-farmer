#!/usr/bin/env bash
set -euo pipefail
NATIVE_DIR="$PWD/smart-farmer-frontend/mobile"
EVIDENCE="$RUNNER_TEMP/native-evidence"
NATIVE_APP="$RUNNER_TEMP/native-ios/Build/Products/Debug-iphonesimulator/SmartFarmer.app"
NATIVE_SUITE="${1:-farm}"
case "$NATIVE_SUITE" in farm|invoice|tablet) ;; *) exit 2 ;; esac
NATIVE_LOG_PID=''
NATIVE_THREAD_WATCH_PID=''
NATIVE_THREAD_STOP_FILE=''
NATIVE_APP_STALL_WATCH_PID=''
NATIVE_APP_STALL_CONTROL_OPEN=false
stop_native_log() {
  if [[ -n "$NATIVE_APP_STALL_WATCH_PID" ]]; then
    : 2>/dev/null > "$RUNNER_TEMP/farmer-darwin-thread/stop-ios-app-products" || true
    if [[ "$NATIVE_APP_STALL_CONTROL_OPEN" == true ]]; then
      # An observer that already exited leaves a closed pipe. Confine SIGPIPE
      # to this tiny subshell so the original journey's result is preserved.
      (printf '%s\n' stop >&9) 2>/dev/null || true
      exec 9>&-
      NATIVE_APP_STALL_CONTROL_OPEN=false
    fi
    wait "$NATIVE_APP_STALL_WATCH_PID" 2>/dev/null || true
    NATIVE_APP_STALL_WATCH_PID=''
  fi
  if [[ -n "$NATIVE_THREAD_WATCH_PID" ]]; then
    : > "$NATIVE_THREAD_STOP_FILE" 2>/dev/null || true
    wait "$NATIVE_THREAD_WATCH_PID" 2>/dev/null || true
    NATIVE_THREAD_WATCH_PID=''
    NATIVE_THREAD_STOP_FILE=''
  fi
  if [[ -n "$NATIVE_LOG_PID" ]]; then
    kill "$NATIVE_LOG_PID" 2>/dev/null || true
    wait "$NATIVE_LOG_PID" 2>/dev/null || true
    NATIVE_LOG_PID=''
  fi
}
finish_native_run() {
  local result=$?
  stop_native_log
  if (( result != 0 )); then
    # Only enumerated markers, without preceding or following OS/JS log data.
    node "$NATIVE_DIR/acceptance/onesa/signout-phases.mjs" "$EVIDENCE/ios-phone-startup.log" "$EVIDENCE/metro.log"
  fi
  return "$result"
}
trap finish_native_run EXIT
start_native_log() {
  local native_device="$1" native_label="$2" native_thread_output native_log
  case "$native_label" in
    ios-phone) native_thread_output="$EVIDENCE/ios-thread-observation.json" ;;
    ios-tablet) native_thread_output="$EVIDENCE/ios-tablet-thread-observation.json" ;;
    *) return 2 ;;
  esac
  native_log="$EVIDENCE/$native_label-startup.log"
  # Create the fresh file before either background process can be scheduled.
  (
    umask 077
    set -o noclobber
    : > "$native_log"
  )
  # Retain app logs before Maestro initializes its driver and launches the app.
  printf 'Native log capture requested at %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" > "$EVIDENCE/$native_label-log-capture.txt"
  xcrun simctl spawn "$native_device" log stream --style syslog --level debug --predicate 'process == "SmartFarmer"' >> "$native_log" 2>&1 &
  NATIVE_LOG_PID=$!
  NATIVE_THREAD_STOP_FILE="$RUNNER_TEMP/farmer-darwin-thread/stop-$native_label"
  node "$NATIVE_DIR/acceptance/darwin-thread-watch.cjs" "$native_label" > "$native_thread_output" 2>/dev/null &
  NATIVE_THREAD_WATCH_PID=$!
}
run_native_login() {
  local device="$1" layout="$2" label="$3" flow="${4:-login}"
  local report="$EVIDENCE/$label.xml" prompt_image="$RUNNER_TEMP/$layout-current-password-sheet.png" prompt_point
  if maestro --device "$device" test --format junit --output "$report" --debug-output "$EVIDENCE/$label" --flatten-debug-output --test-output-dir "$EVIDENCE/$label" "$NATIVE_DIR/acceptance/$flow.yaml"; then
    return 0
  fi
  # Observed iPhone initial sign-in, iPhone reconciliation and clean iPad
  # initial sign-in can lose the same username character before password entry.
  # Require the exact original UI receipt; never replay an auth submission.
  if { [[ "$layout" == iphone && "$label" == ios-login && "$flow" == login ]] ||
       [[ "$layout" == iphone && "$label" == ios-reconcile-login && "$flow" == reconcile-signin ]] ||
       [[ "$layout" == ipad && "$label" == ipad-large-font && "$flow" == login ]]; } &&
     python3 "$NATIVE_DIR/acceptance/ios-reconcile-username.py" "$report" \
       "$EVIDENCE/$label/$flow/commands.json" "$EVIDENCE/$label/$flow/screen-hierarchy"; then
    mv "$report" "$EVIDENCE/$label-before-username-retry.xml" || return 1
    maestro --device "$device" test --no-reinstall-driver --format junit \
      --output "$EVIDENCE/$label-username-retry.xml" \
      --test-output-dir "$EVIDENCE/$label-username-retry" \
      "$NATIVE_DIR/acceptance/credentials.yaml" || return 1
    maestro --device "$device" test --no-reinstall-driver --format junit \
      --output "$report" --test-output-dir "$EVIDENCE/$label-recovered-session" \
      "$NATIVE_DIR/acceptance/record-after-login.yaml"
    return $?
  fi
  if [[ "$flow" == login ]] &&
     python3 "$NATIVE_DIR/acceptance/ios-driver-startup.py" "$EVIDENCE" "$label" "$device"; then
    # Before credentials, retry the complete startup once with its original evidence.
    mv "$EVIDENCE/$label" "$EVIDENCE/$label-driver-startup"
    if [[ -f "$report" ]]; then mv "$report" "$EVIDENCE/$label-driver-startup.xml"; fi
    if [[ "$label" == ipad-large-font || "$label" == ios-login ]]; then
      # Re-register the same installed simulator with CoreSimulator and Xcode.
      # Reinstall to reset partially dismissed Expo first-launch prompts.
      xcrun simctl shutdown "$device" || return 1
      xcrun simctl boot "$device" || return 1
      xcrun simctl bootstatus "$device" -b || return 1
      xcrun simctl uninstall "$device" eu.onesa.smartfarmer || return 1
      xcrun simctl install "$device" "$NATIVE_APP" || return 1
      if [[ "$label" == ipad-large-font ]]; then
        xcrun simctl ui "$device" content_size accessibility-extra-large || return 1
      fi
    fi
    echo 'Retrying the initial XCTest driver on the same simulator.'
    if maestro --device "$device" test --format junit --output "$report" --debug-output "$EVIDENCE/$label" --flatten-debug-output --test-output-dir "$EVIDENCE/$label" "$NATIVE_DIR/acceptance/$flow.yaml"; then
      return 0
    fi
  fi
  # One user retry is allowed only in the isolated invoice fixture, on the
  # initial sign-in screen. No account proof, financial action or record is replayed.
  if [[ "$NATIVE_SUITE" == invoice && "$flow" == login && "$label" == ios-login ]]; then
    local login_case
    for login_case in closed-response client-validation; do
      if python3 "$NATIVE_DIR/acceptance/ios-login-delivery.py" "$EVIDENCE" "$login_case"; then
        mv "$report" "$EVIDENCE/$label-before-$login_case.xml"
        printf '%s\n' "$login_case" > "$EVIDENCE/$label-recovery.txt"
        maestro --device "$device" test --no-reinstall-driver -e LOGIN_CASE="$login_case" --format junit --output "$report" \
          --test-output-dir "$EVIDENCE/$label-after-$login_case" "$NATIVE_DIR/acceptance/ios-retry-invoice-login.yaml"
        return $?
      fi
    done
  fi
  local check="$NATIVE_DIR/acceptance/ios-password-sheet.py" checkpoint
  local resume="$NATIVE_DIR/acceptance/ios-resume-after-password-sheet.yaml"
  set -- "$report" "$EVIDENCE/$label/$flow/commands.json"
  if [[ "$label" == ipad-large-font && "$flow" == login ]]; then set -- "$@" "$EVIDENCE/proxy.log"; fi
  checkpoint=$(python3 "$check" checkpoint "$@") || return 1
  if [[ "$checkpoint" == password-sheet-visible ]]; then
    local sheet_frames=("$EVIDENCE/$label/$flow/screenshots"/step-*-assertCondition-^Save_Password_\$.png)
    if [[ ${#sheet_frames[@]} != 1 || ! -f "${sheet_frames[0]}" ]] ||
       ! python3 "$check" locate "${sheet_frames[0]}" "$layout" > /dev/null; then
      return 1
    fi
  fi
  if [[ "$checkpoint" == record-tap ]]; then
    # The Record control was visible before its tap failed. Only Apple's exact
    # password sheet in that failed display permits the post-login recovery.
    local tap_frames=("$EVIDENCE/$label/$flow/screenshots"/step-*-tapOnElement-tab-record.png)
    if [[ ${#tap_frames[@]} != 1 || ! -f "${tap_frames[0]}" ]] ||
       ! python3 "$check" locate "${tap_frames[0]}" "$layout" > /dev/null; then
      return 1
    fi
  fi
  if [[ "$layout" == iphone && "$checkpoint" == record-tap ]]; then
    # The verified failure frame above contains Apple's sheet, while simctl
    # can omit that overlay even when it still blocks Farmer. Native XCTest
    # checks the live Apple control and the authenticated Record tab itself.
    # No credentials are replayed; the existing session is the one under test.
    bash "$NATIVE_DIR/acceptance/ios-dismiss-native-password-sheet.sh" \
      "$device" "$layout" "$label-recovery" || return 1
    mv "$report" "$EVIDENCE/$label-before-password-sheet.xml"
    maestro --device "$device" test --no-reinstall-driver \
      --format junit --output "$report" --test-output-dir "$EVIDENCE/$label-after-password-sheet" \
      "$NATIVE_DIR/acceptance/record-after-login.yaml"
    return $?
  fi
  xcrun simctl io "$device" screenshot "$prompt_image" || return 1
  if ! prompt_point=$(python3 "$check" locate "$prompt_image" "$layout"); then
    if [[ "$checkpoint" == record-assertion ]]; then
      # On a failed Record assertion, require the exact sheet in the failure frame.
      local failed_frames=("$EVIDENCE/$label/$flow/screenshots"/step-*-assertCondition-tab-record.png)
      if [[ ${#failed_frames[@]} != 1 || ! -f "${failed_frames[0]}" ]] ||
         ! python3 "$check" locate "${failed_frames[0]}" "$layout" > /dev/null; then
        rm -f "$prompt_image"
        return 1
      fi
    fi
    # The submitted-login trace can end inside Apple's decline handler when
    # XCTest disconnects. Restore focus without resubmitting the login.
    xcrun simctl launch "$device" eu.onesa.smartfarmer > /dev/null || return 1
    xcrun simctl io "$device" screenshot "$prompt_image" || return 1
    if ! prompt_point=$(python3 "$check" locate "$prompt_image" "$layout"); then
      # A native screenshot can omit the AutoFill overlay. The
      # XCTest display capture includes it. Classify a fresh frame from this
      # same simulator, never a coordinate calculated from the failed step.
      if [[ "$checkpoint" == password-sheet-visible ||
            ( "$layout" == ipad && ( "$checkpoint" == record-assertion || "$checkpoint" == record-tap || "$checkpoint" == submitted-session-confirmed ) ) ]]; then
        local display="$EVIDENCE/$label-current-display"
        maestro --device "$device" test --no-reinstall-driver --flatten-debug-output \
          --test-output-dir "$display" --debug-output "$display" \
          "$NATIVE_DIR/acceptance/ios-current-display.yaml" || return 1
        local live="$display/ios-current-display/takeScreenshot/current-system-view.png"
        [[ -f "$live" ]] || return 1
        if prompt_point=$(python3 "$check" locate "$live" "$layout"); then
          cp "$live" "$prompt_image" || return 1
        fi
      fi
      if [[ -z "$prompt_point" ]]; then
        resume="$NATIVE_DIR/acceptance/record-after-login.yaml"
      fi
    fi
  fi
  set --
  if [[ -n "$prompt_point" ]]; then
    mv "$prompt_image" "$EVIDENCE/$layout-confirmed-system-password-sheet.png"
    if [[ "$layout" == ipad ]]; then
      # The iPad's Apple-owned AutoFill sheet is absent from Maestro's
      # Farmer accessibility tree. A coordinate tap to Farmer cannot close it.
      # Require a real native XCTest dismissal and visible authenticated tab.
      bash "$NATIVE_DIR/acceptance/ios-dismiss-native-password-sheet.sh" "$device" || return 1
      resume="$NATIVE_DIR/acceptance/record-after-login.yaml"
    else
      set -- -e NOT_NOW_POINT="$prompt_point"
    fi
  else
    rm -f "$prompt_image"
  fi
  mv "$report" "$EVIDENCE/$label-before-password-sheet.xml"
  local driver=(maestro --device "$device" test)
  if [[ "$checkpoint" != submitted-driver-lost ]]; then driver+=(--no-reinstall-driver); fi
  "${driver[@]}" "$@" \
    --format junit --output "$report" --test-output-dir "$EVIDENCE/$label-after-password-sheet" \
    "$resume"
}
run_tablet() {
  NATIVE_TABLET=$(xcrun simctl list devices available -j | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{let a=Object.values(JSON.parse(s).devices).flat();let d=a.find(x=>x.isAvailable&&x.name.startsWith("iPad"));if(!d)throw Error("iPad simulator unavailable");process.stdout.write(d.udid);});')
  xcrun simctl boot "$NATIVE_TABLET"
  xcrun simctl bootstatus "$NATIVE_TABLET" -b
  xcrun simctl ui "$NATIVE_TABLET" content_size accessibility-extra-large
  xcrun simctl install "$NATIVE_TABLET" "$NATIVE_APP"
  start_native_log "$NATIVE_TABLET" ios-tablet
  run_native_login "$NATIVE_TABLET" ipad ipad-large-font
  read -r NATIVE_PROJECT NATIVE_REMAINING_IDS < <(node "$NATIVE_DIR/acceptance/fixture.mjs" ids)
  local flow="$NATIVE_DIR/acceptance/tablet.yaml" report="$EVIDENCE/ipad-products.xml"
  local out="$EVIDENCE/ipad-products" display="$EVIDENCE/ipad-products-current-display"
  local check="$NATIVE_DIR/acceptance/ios-password-sheet.py" phase decline
  local driver=(maestro --device "$NATIVE_TABLET" test --no-reinstall-driver)
  if "${driver[@]}" -e PROJECT_ID="$NATIVE_PROJECT" --format junit --output "$report" \
      --flatten-debug-output --test-output-dir "$out" --debug-output "$out" "$flow"; then
    return 0
  fi
  phase=$(python3 "$check" checkpoint "$report" "$out/tablet/commands.json") || return 1
  [[ "$phase" == tablet-first-farm-tap ]] || return 1
  local failed_frame=("$out/tablet/screenshots"/step-*-tapOnElement-tab-farm.png)
  [[ ${#failed_frame[@]} == 1 && -f "${failed_frame[0]}" ]] || return 1
  python3 "$check" locate "${failed_frame[0]}" ipad >/dev/null || return 1
  # Apple's sheet can appear after login has already shown the Record screen.
  # Calculate the decline point on the live display before issuing any tap.
  "${driver[@]}" --flatten-debug-output --test-output-dir "$display" --debug-output "$display" \
      "$NATIVE_DIR/acceptance/ios-current-display.yaml" || return 1
  decline=$(python3 "$check" locate "$display/ios-current-display/takeScreenshot/current-system-view.png" ipad) || return 1
  "${driver[@]}" -e NOT_NOW_POINT="$decline" --test-output-dir "$EVIDENCE/ipad-products-dismiss" \
      "$NATIVE_DIR/acceptance/accounting-intake-dismiss-system-sheet.yaml" || return 1
  mv "$report" "$EVIDENCE/ipad-products-before-password-sheet.xml"
  "${driver[@]}" -e PROJECT_ID="$NATIVE_PROJECT" --format junit --output "$report" \
      --test-output-dir "$EVIDENCE/ipad-products-after-password-sheet" "$flow"
}

run_offline_restart() {
  local report="$EVIDENCE/ios-offline-restart.xml"
  local out="$EVIDENCE/ios-offline-restart"
  local flow="$NATIVE_DIR/acceptance/offline-restart.yaml"
  local driver=(maestro --device "$NATIVE_PHONE" test --format junit --output "$report")
  if "${driver[@]}" --no-reinstall-driver --test-output-dir "$out" "$flow"; then
    return 0
  fi
  if ! grep -Fq 'maestro.DeviceUnreachableException: Device became unreachable during deviceInfo' "$report"; then
    return 1
  fi
  # Only restart and verify the locked workspace again. The completed save
  # and the offline flag are untouched, so a driver recovery cannot replay a write.
  mv "$report" "$EVIDENCE/ios-offline-restart-interrupted.xml"
  echo 'Retrying the offline restart with a fresh XCTest driver.'
  "${driver[@]}" --test-output-dir "$EVIDENCE/ios-offline-restart-retry" "$flow"
}

# The iPad uses its own clean install, accessible text size and the preseeded
# project/forum records. Its UI verification does not consume iPhone mutations.
if [[ "$NATIVE_SUITE" == tablet ]]; then
  run_tablet
  exit 0
fi

NATIVE_PHONE=$(xcrun simctl list devices available -j | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{let a=Object.values(JSON.parse(s).devices).flat();let d=a.find(x=>x.isAvailable&&x.name.startsWith("iPhone"));if(!d)throw Error("iPhone simulator unavailable");process.stdout.write(d.udid);});')
xcrun simctl boot "$NATIVE_PHONE"
xcrun simctl bootstatus "$NATIVE_PHONE" -b
# A customer already has the source photo before signing in. Seed the real
# OS library before opening Farmer; opening Photos later would lock the app.
NATIVE_INVOICE_IMAGE="$NATIVE_DIR/acceptance/assets/native-supplier-invoice.png"
node "$NATIVE_DIR/acceptance/accounting-intake-fixture.mjs" image "$NATIVE_INVOICE_IMAGE" > "$EVIDENCE/ios-intake-source.txt"
xcrun simctl launch "$NATIVE_PHONE" com.apple.mobileslideshow > /dev/null
xcrun simctl addmedia "$NATIVE_PHONE" "$NATIVE_INVOICE_IMAGE"
printf '%s\n' 'Apple Simulator imported the synthetic invoice into Photos before sign-in.' >> "$EVIDENCE/ios-intake-source.txt"
xcrun simctl install "$NATIVE_PHONE" "$NATIVE_APP"
start_native_log "$NATIVE_PHONE" ios-phone
run_native_login "$NATIVE_PHONE" iphone ios-login
if [[ "$NATIVE_SUITE" == farm ]]; then
  # CI run 44905808303 demonstrated a native Apple Save Password? sheet
  # covering the Forum tab after login. Maestro could not see the overlay.
  # XCTest dismisses ONLY the exact Apple sheet, then verifies the existing
  # authenticated tab-record before any offline/private mutation occurs.
  bash "$NATIVE_DIR/acceptance/ios-dismiss-native-password-sheet.sh" "$NATIVE_PHONE" iphone
fi
if [[ "$NATIVE_SUITE" == invoice ]]; then
  # Independent clean install and seeded API. The full farm suite below keeps
  # its original order, including all product and accounting assertions.
  bash "$NATIVE_DIR/acceptance/accounting-intake.sh" ios "$NATIVE_PHONE"
  stop_native_log
  xcrun simctl shutdown "$NATIVE_PHONE"
  exit 0
fi
touch "$NATIVE_OFFLINE_FLAG"
maestro --device "$NATIVE_PHONE" test --format junit --output "$EVIDENCE/ios-offline-save.xml" \
  --test-output-dir "$EVIDENCE/ios-offline-save" "$NATIVE_DIR/acceptance/offline-save.yaml"
run_offline_restart
NATIVE_CONTAINER=$(xcrun simctl get_app_container "$NATIVE_PHONE" eu.onesa.smartfarmer data)
python3 "$NATIVE_DIR/acceptance/assert-encrypted.py" "$NATIVE_CONTAINER" > "$EVIDENCE/ios-encryption.txt"
rm "$NATIVE_OFFLINE_FLAG"
# AutoFill can offer to save the password again when the offline workspace is
# unlocked. Recover only at the post-sign-in checkpoint, before any record work.
run_native_login "$NATIVE_PHONE" iphone ios-reconcile-login reconcile-signin
maestro --device "$NATIVE_PHONE" test --format junit --output "$EVIDENCE/ios-reconcile.xml" --test-output-dir "$EVIDENCE/ios-reconcile" "$NATIVE_DIR/acceptance/reconcile-records.yaml"
node "$NATIVE_DIR/acceptance/fixture.mjs" verify > "$EVIDENCE/ios-exactly-once.txt"
# Observe only new product-flow events, even if the helper is scheduled late.
# This separate observer never changes a Maestro command or its result.
NATIVE_APP_LOG_OFFSET=$(stat -f %z "$EVIDENCE/ios-phone-startup.log" 2>/dev/null) || NATIVE_APP_LOG_OFFSET=invalid
# FD 9 belongs only to this optional observer's control pipe. A fixed, tiny
# stop message also works when another acceptance child inherited the writer.
if exec 9> >(NATIVE_SUITE=farm exec node "$NATIVE_DIR/acceptance/ios-app-stall-watch.cjs" "$NATIVE_PHONE" "$NATIVE_APP_LOG_OFFSET" \
  > "$EVIDENCE/ios-app-stall-observation.json" 2>/dev/null); then
  NATIVE_APP_STALL_WATCH_PID=$!
  NATIVE_APP_STALL_CONTROL_OPEN=true
fi
bash "$NATIVE_DIR/acceptance/product-smoke.sh" ios "$NATIVE_PHONE"
bash "$NATIVE_DIR/acceptance/accounting-intake.sh" ios "$NATIVE_PHONE"
stop_native_log
xcrun simctl shutdown "$NATIVE_PHONE"
# On a direct farm run keep the complete historical handset/tablet journey.
# CI schedules the same full tablet sequence in its own macOS job.
if [[ "${NATIVE_TABLET_SEPARATE:-0}" != 1 ]]; then
  run_tablet
fi
