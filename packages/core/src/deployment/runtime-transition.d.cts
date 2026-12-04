export type AuthorityState = "designated" | "legacy" | "unknown";
export function activationVerdict(text: string): AuthorityState;
export function authorityConfig(text: string): {
  state: AuthorityState;
  probe: [] | [string, string];
};
export function compatibleImage(text: string): boolean;
export function databaseConnectionCredentials(value: string | undefined): {
  user: string;
  password: string;
};
export const imageFormat: string;
export function probeArgs(owner: string, database: string): string[];
export function runtimeImages(text: string): string[];
