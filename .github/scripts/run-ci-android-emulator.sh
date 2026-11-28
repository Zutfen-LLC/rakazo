#!/usr/bin/env bash
# Boot the inherited API 34 Google APIs x86_64 Pixel 6 fixture without accepting SDK licenses.
set -euo pipefail

sdk="${ANDROID_HOME:?Android SDK not provisioned}"
image='system-images;android-34;google_apis;x86_64'
sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"
avdmanager="$sdk/cmdline-tools/latest/bin/avdmanager"
export PATH="$sdk/platform-tools:$sdk/emulator:$PATH"
report=test-report/mobile-android-ci
mkdir -p "$report"

printf 'sdk-preflight\n' > "$report/stage.txt"
test -c /dev/kvm
if [[ ! -f "$sdk/system-images/android-34/google_apis/x86_64/package.xml" ]]; then
  # A runner with preaccepted terms can install the image without a prompt. EOF is
  # not assent. If the package would require assent, stop without interacting.
  "$sdkmanager" --install "$image" </dev/null > "$RUNNER_TEMP/android-sdk.log" 2>&1 || true
fi
if [[ ! -f "$sdk/system-images/android-34/google_apis/x86_64/package.xml" ]]; then
  echo '::error::API 34 Google APIs image not available without interactive license acceptance'
  exit 1
fi

echo no | "$avdmanager" create avd --name rakazo-ci --package "$image" --device pixel_6
emulator -avd rakazo-ci -cores 2 -memory 4096 -no-window -gpu swiftshader_indirect \
  -noaudio -no-boot-anim -camera-back none > "$RUNNER_TEMP/android-emulator.log" 2>&1 &
emulator_pid=$!
cleanup() {
  adb emu kill >/dev/null 2>&1 || true
  kill "$emulator_pid" 2>/dev/null || true
  wait "$emulator_pid" 2>/dev/null || true
}
trap cleanup EXIT
printf 'emulator-boot\n' > "$report/stage.txt"
timeout 300 bash -c 'adb wait-for-device; until [[ "$(adb shell getprop sys.boot_completed)" == 1 ]]; do sleep 2; done'
[[ "$(adb shell getprop ro.build.version.sdk)" == 34 ]]
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell settings put global "$scale" 0
done
adb shell input keyevent 82

printf 'native-interaction\n' > "$report/stage.txt"
status=0
bash .github/scripts/capture-mobile-android-screenshots.sh > "$RUNNER_TEMP/android-native.log" 2>&1 || status=$?
printf 'Native suite exit: %s\n' "$status" | tee "$report/native-exit.txt"
# The generic screenshot suite uses synthetic accounts, notifications and images.
# Do not export its HTML, Maestro debug trees, raw app logs or device logcat.
if [[ "${R01_NATIVE_QUALIFICATION:-false}" != true ]]; then
  find test-report/mobile-screenshots -maxdepth 1 -type f -name '*.png' \
    -exec cp -- '{}' "$report/" \;
  if (( status == 0 )) && ! compgen -G "$report/*.png" >/dev/null; then
    echo '::error::Native suite succeeded without producing screenshots'
    exit 1
  fi
fi
if (( status == 0 )); then printf 'completed\n' > "$report/stage.txt"; fi
exit "$status"
