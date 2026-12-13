#!/usr/bin/env bash
set -euo pipefail
NATIVE_DIR="$PWD/smart-farmer-frontend/mobile"
flows=$(python3 "$NATIVE_DIR/acceptance/android-flows.py")
trap 'rm -rf "$flows"' EXIT
EVIDENCE="$RUNNER_TEMP/native-evidence"
adb reverse tcp:8081 tcp:8081
adb reverse tcp:3001 tcp:3001
adb install -r "$NATIVE_DIR/android/app/build/outputs/apk/debug/app-debug.apk"
# Set the supported Expo preference before any process, session or form input.
python3 -B "$NATIVE_DIR/acceptance/android-expo-key-commands.py"
adb shell am start -n onesa.farmer/.MainActivity
maestro test --format junit --output "$EVIDENCE/android-login.xml" --test-output-dir "$EVIDENCE/android-login" "$flows/login.yaml"
touch "$NATIVE_OFFLINE_FLAG"
maestro test --format junit --output "$EVIDENCE/android-offline.xml" --test-output-dir "$EVIDENCE/android-offline" "$flows/offline.yaml"
mkdir -p "$RUNNER_TEMP/native-encryption"
adb exec-out run-as onesa.farmer tar -cf - files > "$RUNNER_TEMP/native-encryption/cache.tar"
tar -xf "$RUNNER_TEMP/native-encryption/cache.tar" -C "$RUNNER_TEMP/native-encryption"
python3 "$NATIVE_DIR/acceptance/assert-encrypted.py" "$RUNNER_TEMP/native-encryption" > "$EVIDENCE/android-encryption.txt"
rm "$NATIVE_OFFLINE_FLAG"
maestro test --format junit --output "$EVIDENCE/android-reconcile.xml" --test-output-dir "$EVIDENCE/android-reconcile" "$flows/reconcile.yaml"
if node "$NATIVE_DIR/acceptance/fixture.mjs" verify > "$EVIDENCE/android-exactly-once.txt"; then
  :
else
  native_receipt_status=$?
  # Observe only after the original receipt failed; never retry or delay it.
  maestro hierarchy --no-reinstall-driver > "$EVIDENCE/android-receipt-failure-current.json" 2> "$EVIDENCE/android-receipt-failure-current.log" || true
  maestro test --no-reinstall-driver --format junit --output "$EVIDENCE/android-receipt-diagnostic.xml" --test-output-dir "$EVIDENCE/android-receipt-diagnostic" "$flows/receipt-diagnostic.yaml" > "$EVIDENCE/android-receipt-diagnostic.log" 2>&1 || true
  maestro hierarchy --no-reinstall-driver > "$EVIDENCE/android-receipt-failure-queue.json" 2> "$EVIDENCE/android-receipt-failure-queue.log" || true
  exit "$native_receipt_status"
fi
bash "$NATIVE_DIR/acceptance/product-smoke.sh" android
bash "$NATIVE_DIR/acceptance/accounting-intake.sh" android
# Never upload raw databases, session credentials, or key material as evidence.
rm -rf "$RUNNER_TEMP/native-encryption"
