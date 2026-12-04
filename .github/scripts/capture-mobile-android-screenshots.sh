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

(umask 077; : > "$run_log"; : > "$android_log")
exec > "$run_log" 2>&1

record_keyboard_state() {
  local window_dump ime_dump focus=unavailable ime=unavailable
  window_dump=$(timeout 4 adb shell dumpsys window 2>/dev/null || true)
  ime_dump=$(timeout 4 adb shell dumpsys input_method 2>/dev/null || true)
  if grep -Eq '^[[:space:]]*mCurrentFocus=Window\{[^}]*[[:space:]]com\.rakazo\.app/' <<< "$window_dump"; then
    focus=rakazo
  elif grep -Eq '^[[:space:]]*mCurrentFocus=' <<< "$window_dump"; then
    focus=other-or-none
  fi
  if grep -Eq '^[[:space:]]*mInputShown=true([[:space:]]|$)' <<< "$ime_dump"; then
    ime=shown
  elif grep -Eq '^[[:space:]]*mInputShown=false([[:space:]]|$)' <<< "$ime_dump"; then
    ime=hidden
  fi
  printf 'Window focus: %s\nIME service state: %s\n' "$focus" "$ime"
}

# This frame can contain synthetic fixture UI, unlike the content-free receipts.
# Never capture an arbitrary endpoint, a login form before clearing, or an old sign-in mount.
capture_post_signout_frame() {
  local stages=$1 frame=$2 marker
  if [[ "${CI:-}" != 1 || "${EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS:-}" != true ||
        "${EXPO_PUBLIC_API_URL:-}" != http://10.0.2.2:3110 ]]; then return 0; fi
  for marker in local-session-clear-success account-signout-started account-signout-resolved signin-mounted signin-ready-no-session; do
    if ! grep -Fxq "$marker: observed" "$stages"; then return 0; fi
  done
  if timeout 4 adb exec-out screencap -p > "$frame.partial" 2>/dev/null && [[ -s "$frame.partial" ]]; then
    mv "$frame.partial" "$frame"
  else
    rm -f "$frame.partial"
  fi
}

cleanup() {
  local status=$? state api
  if [[ -n "$android_log_pid" ]]; then
    kill "$android_log_pid" 2>/dev/null || true
  fi
  if (( status != 0 )); then
    state=$(timeout 4 adb get-state 2>/dev/null || true)
    case "$state" in device|offline|unknown) ;; *) state=unavailable ;; esac
    api=$(timeout 4 adb shell getprop ro.build.version.sdk 2>/dev/null || true)
    if [[ "$api" == 34 ]]; then api=yes; else api=no; fi
    {
      printf 'ADB state: %s\nAndroid API 34: %s\n' "$state" "$api"
      if [[ -n "${MOBILE_ANDROID_PROGRESS:-}" ]] &&
        grep -Fxq 'maestro:keyboard-lifecycle' "$MOBILE_ANDROID_PROGRESS"; then
        record_keyboard_state
      fi
    } > "$PWD/test-report/mobile-android-ci/device.txt" || true
    timeout 4 adb logcat -d -t 500 >> "$android_log" 2>/dev/null || true
    python3 .github/scripts/summarize-native-auth-log.py "$android_log" \
      > "$PWD/test-report/mobile-android-ci/native-auth-stages.txt" || true
    # The disposable emulator's hierarchy stays private; only fixed auth-label booleans leave it.
    {
      if timeout 5 adb shell uiautomator dump /sdcard/rakazo-ci-auth.xml >/dev/null 2>&1; then
        timeout 4 adb exec-out cat /sdcard/rakazo-ci-auth.xml 2>/dev/null | \
          python3 .github/scripts/summarize-native-auth-ui.py
      else
        printf 'UI hierarchy available: no\n'
      fi
    } > "$PWD/test-report/mobile-android-ci/native-auth-ui.txt" || true
    timeout 4 adb shell rm -f /sdcard/rakazo-ci-auth.xml >/dev/null 2>&1 || true
    capture_post_signout_frame "$PWD/test-report/mobile-android-ci/native-auth-stages.txt" \
      "$PWD/test-report/mobile-android-ci/post-signout-fixture.png" || true
  fi
  exit "$status"
}
trap cleanup EXIT

export MOBILE_ANDROID_PROGRESS="$PWD/test-report/mobile-android-ci/interaction.txt"
export MOBILE_ANDROID_AUTH_TRACE="$PWD/test-report/mobile-android-ci/auth-trace.txt"
mkdir -p "$(dirname "$MOBILE_ANDROID_PROGRESS")"
(umask 077; printf '%s\n' \
  'Account screen: not-observed' \
  'Sign-out button: not-observed' \
  'Sign-out tap: not-observed' \
  'Confirmation dialog: not-observed' \
  'Sign-out POST: not-observed' \
  'Sign-out response: not-observed' \
  'Sign-in screen: not-observed' > "$MOBILE_ANDROID_AUTH_TRACE")
printf 'install-apk\n' > "$MOBILE_ANDROID_PROGRESS"
adb install -r apps/mobile/android/app/build/outputs/apk/release/app-release.apk
printf 'device-log-setup\n' > "$MOBILE_ANDROID_PROGRESS"
adb logcat -c
adb logcat > "$android_log" &
android_log_pid=$!

printf 'generate-and-start-fixture\n' > "$MOBILE_ANDROID_PROGRESS"
timeout --signal=INT --kill-after=30s 30m pnpm test:mobile-screenshots
