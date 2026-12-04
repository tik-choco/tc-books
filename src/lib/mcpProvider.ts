import type { Provider, Risk } from "@tik-choco/mistlib-mcp";
import { canonicalBytes } from "@tik-choco/mistlib-mcp/wire";
import type { Book } from "../types";
import { BOOKS_MCP_NAMESPACE, confirmMcpBookCall, createMcpPairingStorage, mcpScopeAllows, type McpScopes } from "./mcpAccess";
import { createMcpTransport } from "./mcpTransport";
import { loadBooks } from "./store";

let provider: Provider | undefined;
let pairingScopes: McpScopes | undefined;

export function currentBooksMcp() {
  return provider;
}

export async function enableBooksMcp(): Promise<Provider> {
  if (provider) return provider;
  const [{ createProvider }, { registerBooksTools }] = await Promise.all([
    import("@tik-choco/mistlib-mcp"),
    import("./mcpTools"),
  ]);
  if (provider) return provider;
  let catalogDigest: string | undefined;
  const allows = (book: Book, risk: Risk) => mcpScopeAllows(book, risk, catalogDigest);
  const instance = createProvider({
    namespace: BOOKS_MCP_NAMESPACE,
    title: "tc-books",
    transport: createMcpTransport(),
    storage: createMcpPairingStorage(() => pairingScopes),
    confirm: request => provider === instance && confirmMcpBookCall(request, loadBooks, allows),
  });
  try {
    const catalog = registerBooksTools(instance, () => provider === instance, allows);
    void crypto.subtle.digest("SHA-256", Uint8Array.from(canonicalBytes(catalog))).then(digest => {
      catalogDigest = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    }).catch(() => { /* No grant is usable without its catalog digest. */ });
    provider = instance;
    return instance;
  } catch (error) {
    await instance.dispose().catch(() => {});
    throw error;
  }
}

export async function pairBooksMcp(code: string, scopes: McpScopes): Promise<void> {
  if (!provider || pairingScopes) throw new Error("MCP pairing is unavailable");
  pairingScopes = scopes;
  try {
    await provider.pair(code);
  } finally {
    pairingScopes = undefined;
  }
}

export async function disableBooksMcp() {
  const instance = provider;
  provider = undefined;
  await instance?.dispose();
}
