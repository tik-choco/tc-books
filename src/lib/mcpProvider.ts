import type { Provider, Risk } from "@tik-choco/mistlib-mcp";
import { canonicalBytes } from "@tik-choco/mistlib-mcp/wire";
import type { Book } from "../types";
import { BOOKS_MCP_NAMESPACE, confirmMcpBookCall, createMcpPairingStorage, loadMcpEnabled, MCP_ENABLED_KEY, mcpCatalogApproved, mcpScopeAllows, saveMcpEnabled, type McpScopes } from "./mcpAccess";
import { createMcpTransport } from "./mcpTransport";
import { loadBooks } from "./store";

let provider: Provider | undefined;
// SHA-256 of the tools offered by the current provider, once computed.
let catalogDigest: string | undefined;
let pairingScopes: McpScopes | undefined;
// Cleared by a disable that arrives while the SDK is still loading.
let wanted = false;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function setProvider(next: Provider | undefined) {
  provider = next;
  notify();
}

export function currentBooksMcp() {
  return provider;
}

/** Whether mistl still has to approve the tool list. A connection alone does not publish any tool. */
export function booksMcpNeedsApproval(): boolean {
  return catalogDigest !== undefined && !mcpCatalogApproved(catalogDigest);
}

/** Calls back when MCP starts or stops on this page, including without a user action here, or its approval may have changed. */
export function subscribeBooksMcp(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function startProvider(): Promise<Provider> {
  wanted = true;
  if (provider) return provider;
  const [{ createProvider }, { registerBooksTools }] = await Promise.all([
    import("@tik-choco/mistlib-mcp"),
    import("./mcpTools"),
  ]);
  if (!wanted) throw new Error("MCP was disabled while starting");
  if (provider) return provider;
  const allows = (book: Book, risk: Risk) => mcpScopeAllows(book, risk, catalogDigest);
  const instance = createProvider({
    namespace: BOOKS_MCP_NAMESPACE,
    title: "tc-books",
    transport: createMcpTransport(),
    storage: createMcpPairingStorage(() => pairingScopes, notify),
    confirm: request => provider === instance && confirmMcpBookCall(request, loadBooks, allows),
  });
  try {
    const catalog = registerBooksTools(instance, () => provider === instance, allows);
    void crypto.subtle.digest("SHA-256", Uint8Array.from(canonicalBytes(catalog))).then(digest => {
      catalogDigest = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      notify();
    }).catch(() => { /* No grant is usable without its catalog digest. */ });
    setProvider(instance);
    return instance;
  } catch (error) {
    await instance.dispose().catch(() => {});
    throw error;
  }
}

async function stopProvider(): Promise<void> {
  wanted = false;
  const instance = provider;
  if (!instance) return;
  setProvider(undefined);
  await instance.dispose();
}

/**
 * Restores the user's last choice when the page loads; the SDK then reconnects a
 * saved pairing. Follows the choice made in other tabs too: otherwise another
 * tab would take over the connection as soon as this one is disabled.
 */
export function startBooksMcp(): () => void {
  function follow() {
    if (loadMcpEnabled()) {
      startProvider().catch(error => {
        if (wanted) console.warn("tc-books: failed to start MCP", error);
      });
    } else {
      stopProvider().catch(error => console.warn("tc-books: failed to stop MCP", error));
    }
  }
  function onStorage(event: StorageEvent) {
    if (event.key === MCP_ENABLED_KEY) follow();
  }
  window.addEventListener("storage", onStorage);
  follow();
  return () => window.removeEventListener("storage", onStorage);
}

export async function enableBooksMcp(): Promise<Provider> {
  const instance = await startProvider();
  try { saveMcpEnabled(true); } catch { /* MCP still works until the page closes. */ }
  return instance;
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

export async function disableBooksMcp(): Promise<void> {
  try {
    saveMcpEnabled(false);
  } finally {
    await stopProvider();
  }
}
