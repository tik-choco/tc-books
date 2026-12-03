import type { VaultAdapter as MistVaultAdapter } from "@tik-choco/mistvault";

// Direct app callers can validate current-format payloads without a signed head.
export interface VaultAdapter<S> extends MistVaultAdapter<S> {
  parse(value: unknown, schema?: string): S;
}
