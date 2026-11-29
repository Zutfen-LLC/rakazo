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

# Make the two SDK tools use the same isolated AVD and SDK paths. Inherited runner
# defaults can differ between the Java tools and the native emulator launcher.
export ANDROID_SDK_ROOT="$sdk"
export ANDROID_AVD_HOME="$RUNNER_TEMP/rakazo-avd"
mkdir -p "$ANDROID_AVD_HOME"
image_dir="$sdk/system-images/android-34/google_apis/x86_64"
echo no | "$avdmanager" create avd --name rakazo-ci --package "$image" --device pixel_6 \
  --path "$ANDROID_AVD_HOME/rakazo-ci.avd"
if [[ ! -s "$ANDROID_AVD_HOME/rakazo-ci.avd/config.ini" || ! -s "$image_dir/system.img" ]]; then
  echo '::error::Expected Pixel 6 AVD config or API 34 system image is missing'
  exit 1
fi
if ! emulator -list-avds | grep -Fx rakazo-ci; then
  echo '::error::The emulator does not recognize the newly created Pixel 6 AVD'
  exit 1
fi
emulator -avd rakazo-ci -sysdir "$image_dir" -cores 2 -memory 4096 -no-window -gpu swiftshader_indirect \
  -noaudio -no-boot-anim -camera-back none > "$RUNNER_TEMP/android-emulator.log" 2>&1 &
emulator_pid=$!
cleanup() {
  # A failed device can leave the emulator console unresponsive after the suite exits.
  timeout --kill-after=2s 5s adb emu kill >/dev/null 2>&1 || true
  kill "$emulator_pid" 2>/dev/null || true
  for _ in {1..10}; do
    if ! kill -0 "$emulator_pid" 2>/dev/null; then
      wait "$emulator_pid" 2>/dev/null || true
      return
    fi
    sleep 0.2
  done
  kill -KILL "$emulator_pid" 2>/dev/null || true
}
trap cleanup EXIT
printf 'emulator-boot\n' > "$report/stage.txt"
# Do not upload raw emulator output. Publish only fixed diagnostic labels and numeric status.
record_boot_failure() {
  local reason="$1" rc="$2" state
  state=$(timeout 4 adb get-state 2>/dev/null || true)
  case "$state" in device|offline|unknown) ;; *) state=unavailable ;; esac
  {
    printf 'Boot failure: %s\nStatus: %s\nADB state: %s\n' "$reason" "$rc" "$state"
    if grep -Eqi 'no space left|not enough (disk )?space|insufficient (free )?disk' "$RUNNER_TEMP/android-emulator.log"; then
      printf 'Emulator reported insufficient disk space\n'
    fi
    if grep -Eqi 'KVM.*(permission|denied|not supported|failed)|hardware acceleration.*(required|not available)' "$RUNNER_TEMP/android-emulator.log"; then
      printf 'Emulator reported a KVM or acceleration failure\n'
    fi
    if grep -Eqi 'PANIC:|FATAL:|segmentation fault' "$RUNNER_TEMP/android-emulator.log"; then
      printf 'Emulator reported a fatal startup error\n'
    fi
    if grep -Eqi 'PANIC:.*(AVD|system path)|broken AVD|unknown AVD' "$RUNNER_TEMP/android-emulator.log"; then
      printf 'Emulator reported an AVD or system-image path error\n'
    fi
    if grep -Eqi 'ERROR.*(vulkan|swiftshader|graphics|libGL|EGL)|could not initialize.*(graphics|emulation)' "$RUNNER_TEMP/android-emulator.log"; then
      printf 'Emulator reported a graphics initialization error\n'
    fi
  } | tee "$report/emulator.txt"
}
booted=false
boot_deadline=$((SECONDS + 300))
while (( SECONDS < boot_deadline )); do
  if ! kill -0 "$emulator_pid" 2>/dev/null; then
    emulator_exit=0
    wait "$emulator_pid" || emulator_exit=$?
    record_boot_failure emulator-exited "$emulator_exit"
    exit 1
  fi
  if [[ "$(timeout 4 adb shell getprop sys.boot_completed 2>/dev/null || true)" == 1 ]]; then
    booted=true
    break
  fi
  sleep 2
done
if [[ "$booted" != true ]]; then
  record_boot_failure boot-timeout 124
  exit 124
fi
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
if (( status == 0 )) && [[ "${R01_NATIVE_QUALIFICATION:-false}" != true ]]; then
  find test-report/mobile-screenshots/screenshots -maxdepth 1 -type f -name '*.png' \
    -exec cp -- '{}' "$report/" \;
  if ! compgen -G "$report/*.png" >/dev/null; then
    echo '::error::Native suite succeeded without producing screenshots'
    exit 1
  fi
fi
if (( status == 0 )); then printf 'completed\n' > "$report/stage.txt"; fi
exit "$status"
