/** Compatibility export. Provider implementation and configuration stay in its adapter. */
export type {
  HermesNativeCapability,
  HermesNativeExecutorOptions,
  NativeIsolation,
  NativeOperation,
} from "../providers/external-execution/hermes/native.js";
export {
  createHermesNativeExecutor,
  createHermesNativeTarget,
  HERMES_NATIVE_CAPABILITIES,
  HERMES_NATIVE_PROTOCOL,
  HERMES_NATIVE_SOURCE,
} from "../providers/external-execution/hermes/native.js";
