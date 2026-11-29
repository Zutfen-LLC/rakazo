#!/usr/bin/env bash
set -euo pipefail

report_dir="test-report/mobile-screenshots"
run_log="${RUNNER_TEMP:?}/rakazo-mobile-screenshots.log"
android_log="${RUNNER_TEMP:?}/rakazo-mobile-android.log"
android_log_pid=""

mkdir -p "$report_dir"
if [[ "${R01_NATIVE_QUALIFICATION:-}" == true ]]; then
  evidence=test-report/r01-native-evidence
  apk=apps/mobile/android/app/build/outputs/apk/release/app-release.apk
  mkdir -p "$evidence"
  status=0
  # Keep Maestro output (including inputText/debug arguments) out of both the Actions log
  # and the artifact. Only fixed stage labels, numeric status, and curated receipts leave this branch.
  {
    printf 'install-apk\n' > "$evidence/stage.txt" &&
      sha256sum "$apk" > "$evidence/apk.sha256" &&
      adb install -r "$apk" &&
      printf 'verify-emulator\n' > "$evidence/stage.txt" &&
      sdk=$(adb shell getprop ro.build.version.sdk) &&
      [[ "$sdk" == 34 ]] &&
      printf 'APK installed\nAndroid API: %s\n' "$sdk" > "$evidence/emulator.txt" &&
      printf 'native-flows\n' > "$evidence/stage.txt" &&
      timeout --signal=INT --kill-after=30s 30m pnpm test:mobile-screenshots &&
      printf 'completed\n' > "$evidence/stage.txt"
  } > "$run_log" 2>&1 || status=$?
  printf 'Native execution exit: %s\n' "$status" | tee "$evidence/exit.txt"
  exit "$status"
fi

exec > >(tee "$run_log") 2>&1

cleanup() {
  if [[ -n "$android_log_pid" ]]; then
    kill "$android_log_pid" 2>/dev/null || true
  fi
  cp "$android_log" "$report_dir/android.log" 2>/dev/null || true
  cp "$run_log" "$report_dir/run.log" 2>/dev/null || true
}
trap cleanup EXIT

export MOBILE_ANDROID_PROGRESS="$PWD/test-report/mobile-android-ci/interaction.txt"
mkdir -p "$(dirname "$MOBILE_ANDROID_PROGRESS")"
printf 'install-apk\n' > "$MOBILE_ANDROID_PROGRESS"
adb install -r apps/mobile/android/app/build/outputs/apk/release/app-release.apk
printf 'device-log-setup\n' > "$MOBILE_ANDROID_PROGRESS"
adb logcat -c
adb logcat > "$android_log" &
android_log_pid=$!

printf 'generate-and-start-fixture\n' > "$MOBILE_ANDROID_PROGRESS"
timeout --signal=INT --kill-after=30s 30m pnpm test:mobile-screenshots
