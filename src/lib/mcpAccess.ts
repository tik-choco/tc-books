import type { ConfirmRequest, PairingStorage, Risk } from "@tik-choco/mistlib-mcp";
import { isNamespaceGrant, isProviderTicket } from "@tik-choco/mistlib-mcp/wire";
import type { Book } from "../types";
import { scopeAllows } from "./mcpCore";

export const BOOKS_MCP_NAMESPACE = "tc-books";

// The pinned SDK exposes credentials through PairingStorage. Keep its v0.2
// storage format here so the provider still owns pairing and reconnection.
const PAIRING_KEY = "mist-mcp:v1:pairing";
const GRANT_KEY = `${PAIRING_KEY}:grant:${BOOKS_MCP_NAMESPACE}`;
const ACCESS_PREFIX = "tc-books:mcp-access-v1:";
/** "1" once the user enables MCP, "0" after they disable it. */
export const MCP_ENABLED_KEY = "tc-books:mcp-enabled-v1";
export const MCP_SCOPES = ["none", "read", "gateway", "write", "destructive"] as const;
export type McpScope = typeof MCP_SCOPES[number];
export type McpScopes = Readonly<Record<string, McpScope>>;

export function mcpBookKey(book: Book): string {
  return JSON.stringify([book.id, book.roomId, book.createdAt]);
}

function pairingTicket(raw: string | null) {
  if (raw === null) return undefined;
  const record = JSON.parse(raw);
  const ticket: unknown = record?.ticket;
  if (record?.v === 1 && isProviderTicket(ticket) && ticket.iss === record.gatewayDid &&
      ticket.instance === record.instance && ticket.origin === location.origin) return ticket;
}

// The SDK receives this record over the authenticated channel. mistl
// enforces its live policy and revocations. Here the grant can only narrow
// the local book permissions, and writes require a current matching grant.
function currentGrant(raw: string, ticket: NonNullable<ReturnType<typeof pairingTicket>>, catalogDigest: string | undefined) {
  const grant: unknown = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);
  if (isNamespaceGrant(grant) && grant.namespace === BOOKS_MCP_NAMESPACE && grant.ticketId === ticket.id &&
      grant.aud === ticket.aud && grant.iss === ticket.iss && grant.origin === ticket.origin &&
      grant.instance === ticket.instance && grant.epoch === ticket.epoch &&
      grant.nbf <= now && now < grant.exp && grant.catalogDigest === catalogDigest) return grant;
}

function scopesKey(ticket: { iss: string; id: string }) {
  return ACCESS_PREFIX + JSON.stringify([ticket.iss, ticket.id]) + ":";
}

function readScope(key: string): McpScope {
  const value = localStorage.getItem(key);
  return MCP_SCOPES.find(scope => scope === value) ?? "none";
}

export function loadMcpPermissions(books: Book[]): { key: string; scopes: McpScopes } | undefined {
  try {
    const ticket = pairingTicket(localStorage.getItem(PAIRING_KEY));
    if (ticket) {
      const key = scopesKey(ticket);
      return { key, scopes: Object.fromEntries(books.map(book => {
        const bookKey = mcpBookKey(book);
        return [bookKey, readScope(key + bookKey)];
      })) };
    }
  } catch { /* Unavailable or invalid permissions grant no access. */ }
}

export function saveMcpScope(pairingKey: string, book: Book, scope: McpScope): void {
  const ticket = pairingTicket(localStorage.getItem(PAIRING_KEY));
  if (!ticket || scopesKey(ticket) !== pairingKey) throw new Error("Pairing changed");
  localStorage.setItem(pairingKey + mcpBookKey(book), scope);
}

export function saveMcpEnabled(enabled: boolean): void {
  localStorage.setItem(MCP_ENABLED_KEY, enabled ? "1" : "0");
}

export function loadMcpEnabled(): boolean {
  try {
    const saved = localStorage.getItem(MCP_ENABLED_KEY);
    if (saved !== null) return saved === "1";
    // Before this setting existed, sharing a book with the current pairing was
    // the only lasting sign of use. The pairing alone is not one: every app on
    // this origin shares it.
    const ticket = pairingTicket(localStorage.getItem(PAIRING_KEY));
    if (!ticket) return false;
    const prefix = scopesKey(ticket);
    return Object.keys(localStorage).some(key => key.startsWith(prefix) && readScope(key) !== "none");
  } catch {
    return false;
  }
}

export function isMcpAccessStorageKey(key: string | null): boolean {
  return key === null || key === PAIRING_KEY || key === GRANT_KEY || key.startsWith(ACCESS_PREFIX);
}

export function createMcpPairingStorage(pendingScopes: () => McpScopes | undefined, onGrant?: () => void): PairingStorage {
  return {
    getItem: key => localStorage.getItem(key),
    setItem(key, value) {
      const ticket = key === PAIRING_KEY ? pairingTicket(value) : undefined;
      const scopes = ticket && pendingScopes();
      // Attach the choice to the ticket issued by this pairing operation,
      // before the SDK can start a session with it.
      if (ticket && scopes) {
        const prefix = scopesKey(ticket);
        for (const [bookKey, scope] of Object.entries(scopes)) localStorage.setItem(prefix + bookKey, scope);
      }
      localStorage.setItem(key, value);
      if (key === GRANT_KEY) onGrant?.();
    },
    removeItem(key) {
      let ticket;
      try {
        if (key === PAIRING_KEY) ticket = pairingTicket(localStorage.getItem(key));
      } catch { /* A damaged record must still be removable. */ }
      localStorage.removeItem(key);
      try {
        if (ticket) {
          const prefix = scopesKey(ticket);
          for (let i = localStorage.length - 1; i >= 0; i--) {
            const storedKey = localStorage.key(i);
            if (storedKey?.startsWith(prefix)) localStorage.removeItem(storedKey);
          }
        }
      } catch { /* A removed pairing cannot use these permissions. */ }
    },
  };
}

export function mcpScopeAllows(book: Book, risk: Risk, catalogDigest: string | undefined): boolean {
  try {
    const ticket = pairingTicket(localStorage.getItem(PAIRING_KEY));
    const now = Math.floor(Date.now() / 1000);
    if (!ticket || now < ticket.nbf || now >= ticket.exp) return false;
    const scope = readScope(scopesKey(ticket) + mcpBookKey(book));
    if (!scopeAllows(scope, risk)) return false;

    const raw = localStorage.getItem(GRANT_KEY);
    if (raw === null) return risk === "read";
    return !!currentGrant(raw, ticket, catalogDigest)?.actions.includes(risk);
  } catch {
    return false;
  }
}

/** Whether mistl has approved this tool catalog for the current pairing. Until then it publishes no tools. */
export function mcpCatalogApproved(catalogDigest: string): boolean {
  try {
    const ticket = pairingTicket(localStorage.getItem(PAIRING_KEY));
    const raw = localStorage.getItem(GRANT_KEY);
    return !!ticket && raw !== null && !!currentGrant(raw, ticket, catalogDigest);
  } catch {
    return false;
  }
}

export function confirmMcpBookCall(
  request: ConfirmRequest,
  books: () => Book[],
  allows: (book: Book, risk: Risk) => boolean,
): boolean {
  if (request.signal.aborted) return false;
  const book = books().find(item => item.id === request.arguments.bookId);
  return !!book && allows(book, request.risk);
}
