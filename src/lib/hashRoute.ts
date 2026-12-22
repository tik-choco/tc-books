// URL hash routing: deep links into a tab. Kept as a small set of
// pure/DOM-adjacent functions (no framework state) so app.tsx can wire it
// into useState / useEffect however it likes. Same pattern as tc-news.
//
// Recognized shapes:
//   #/home  #/journal  #/ledger  #/reports  #/receipts  #/settings
//   #/verify/<code>  (the QR code on a receipt)
//   #book=<roomId>
import type { MainTab } from "../types";
import { validBookRoom } from "./bookRoom";
import { parseScopeInviteParam, scopeInviteParam, type ScopeConfig } from "@tik-choco/mistvault";

type ScopeSetting = Pick<ScopeConfig, "mode" | "room">;

export interface HashState {
  tab: MainTab | null;
  book?: string;
  /** Verification code of a receipt */
  verify?: string;
  vaultSetting?: ScopeSetting;
}

const EMPTY_STATE: HashState = { tab: null };

function isMainTab(value: string): value is MainTab {
  return (
    value === "home" ||
    value === "journal" ||
    value === "ledger" ||
    value === "reports" ||
    value === "receipts" ||
    value === "settings"
  );
}

/** Parses a location.hash-shaped string ("#..." or ""). Pure function. */
export function parseHash(hash: string): HashState {
  if (!hash || hash === "#") return EMPTY_STATE;
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!body.startsWith("/")) {
    const params = new URLSearchParams(body);
    const roomId = params.get("book");
    if (!validBookRoom(roomId)) return EMPTY_STATE;
    const vaultSetting = parseScopeInviteParam(params.get("mistl"));
    return { tab: null, book: roomId, ...(vaultSetting && vaultSetting.room !== roomId ? { vaultSetting } : {}) };
  }
  const parts = body.slice(1).split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return EMPTY_STATE;
  const [tabPart] = parts;
  if (tabPart === "verify") return { tab: "receipts", verify: parts.slice(1).join("/") };
  return isMainTab(tabPart) ? { tab: tabPart } : EMPTY_STATE;
}

export function readHash(): HashState {
  return parseHash(location.hash);
}

export function bookInviteUrl(roomId: string, setting?: ScopeSetting): string {
  const url = new URL(location.href);
  const params = new URLSearchParams({ book: roomId });
  params.set("mistl", scopeInviteParam(setting ?? { mode: "auto", room: "" }));
  url.hash = params.toString();
  return url.href;
}

/** Updates the URL hash without pushing a history entry. */
export function writeHash(tab: MainTab): void {
  const url = `${location.pathname}${location.search}#/${tab}`;
  history.replaceState(null, "", url);
}

/** Subscribes to hashchange (e.g. back/forward navigation). Returns an
 * unsubscribe function. */
export function onHashChange(cb: (state: HashState) => void): () => void {
  function handler() {
    cb(readHash());
  }
  addEventListener("hashchange", handler);
  return () => removeEventListener("hashchange", handler);
}
