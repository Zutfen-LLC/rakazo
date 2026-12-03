export const nativeAuthDiagnosticStages = [
  "local-session-clear-success",
  "local-session-clear-failure",
  "space-clear-success",
  "space-clear-failure",
  "saved-server-revoke-success",
  "saved-server-revoke-failure",
  "account-signout-started",
  "account-signout-resolved",
  "account-signout-rejected",
  "navigation-dispatched",
  "signin-mounted",
  "signin-focused",
  "signin-ready-no-session",
  "signin-ready-has-session",
  "signin-root-active",
  "signin-root-other",
  "signin-root-unavailable",
  "signin-locale-english",
  "signin-locale-other",
  "signin-mode-in",
  "signin-mode-up",
  "signin-mode-forgot",
  "signin-layout-nonzero",
  "signin-layout-zero",
  "app-render-boundary",
] as const;
export type NativeAuthDiagnosticStage = (typeof nativeAuthDiagnosticStages)[number];
const allowed = new Set<string>(nativeAuthDiagnosticStages);
export function isNativeAuthDiagnosticStage(value: string): value is NativeAuthDiagnosticStage {
  return allowed.has(value);
}
export function nativeAuthDiagnostic(stage: NativeAuthDiagnosticStage): void {
  if (
    process.env.EXPO_PUBLIC_NATIVE_AUTH_DIAGNOSTICS === "true" &&
    isNativeAuthDiagnosticStage(stage)
  ) {
    try {
      console.info(`[NATIVE_AUTH_DIAG] ${stage}`);
    } catch {
      // Fixture diagnostics never change authentication behavior.
    }
  }
}
