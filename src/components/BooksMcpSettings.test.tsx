import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { base64url } from "@tik-choco/mistlib-mcp/wire";
import { setLocale } from "../lib/locale";
import { createMcpPairingStorage, loadMcpPermissions, mcpBookKey } from "../lib/mcpAccess";
import { currentBooksMcp, enableBooksMcp } from "../lib/mcpProvider";
import { BooksMcpSettings } from "./BooksMcpSettings";
import { appendMcpEntry, createBook, getActiveBook, loadEntries } from "../lib/store";

const mcp = vi.hoisted(() => ({ needsApproval: false, notify: () => {} }));
vi.mock("../lib/mcpProvider", () => ({
  booksMcpNeedsApproval: () => mcp.needsApproval,
  currentBooksMcp: vi.fn(),
  enableBooksMcp: vi.fn(),
  disableBooksMcp: vi.fn(),
  pairBooksMcp: vi.fn(),
  subscribeBooksMcp: (listener: () => void) => { mcp.notify = listener; return () => {}; },
}));

const root = document.createElement("div");

beforeEach(() => document.body.append(root));

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  localStorage.clear();
  document.documentElement.removeAttribute("lang");
});

it.each([
  ["ja", "MCP を有効にできませんでした。ページを再読み込みして、もう一度有効にしてください。"],
  ["en", "Could not enable MCP. Reload the page and try enabling it again."],
  ["zh-CN", "无法启用 MCP。请重新加载页面，然后再次启用。"],
])("announces a failed enable attempt in %s", async (locale, message) => {
  setLocale(locale);
  vi.mocked(enableBooksMcp).mockRejectedValueOnce(new Error("Internal failure"));
  act(() => render(<BooksMcpSettings />, root));

  await act(async () => { root.querySelector("button")!.click(); });

  await vi.waitFor(() => {
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(message);
  });
  expect(root.textContent).not.toContain("Internal failure");
});

it("defaults pairing to read-only access for the selected book", async () => {
  setLocale("en");
  const selected = getActiveBook();
  const other = createBook("Private", "household");
  vi.mocked(enableBooksMcp).mockResolvedValueOnce({
    status: { state: "unpaired" }, onStatus: () => () => {},
    pair: vi.fn(), unpair: vi.fn(), dispose: vi.fn(), registerTool: vi.fn(),
  });
  act(() => render(<BooksMcpSettings />, root));
  await act(async () => { root.querySelector("button")!.click(); });
  const choices = Array.from(root.querySelectorAll("fieldset label"), label => ({
    name: label.firstChild?.textContent,
    scope: label.querySelector("select")?.value,
  }));
  expect(choices).toEqual([{ name: selected.name, scope: "read" }, { name: other.name, scope: "none" }]);
});

it("revokes saved access and undoes a recorded addition from settings", async () => {
  setLocale("en");
  const book = getActiveBook();
  const now = Math.floor(Date.now() / 1000);
  const ticket = {
    id: "a".repeat(32), iss: "mistl", aud: "books", instance: "mistl", origin: location.origin,
    actions: ["register"], epoch: 1, nbf: now - 1, exp: now + 60,
    nk: base64url(new Uint8Array(32)), sig: base64url(new Uint8Array(64)),
  };
  const bookKey = mcpBookKey(book);
  createMcpPairingStorage(() => ({ [bookKey]: "gateway" })).setItem("mist-mcp:v1:pairing", JSON.stringify({
    v: 1, gatewayDid: ticket.iss, instance: ticket.instance, ticket,
  }));
  const timestamp = new Date().toISOString();
  expect(appendMcpEntry(book, {
    id: "train", date: "2026-12-04", description: "Train fare", source: "manual", createdAt: timestamp, updatedAt: timestamp,
    lines: [{ accountId: "transport", debit: 500, credit: 0 }, { accountId: "cash", debit: 0, credit: 500 }],
  })).toBe(true);
  act(() => render(<BooksMcpSettings />, root));

  const select = root.querySelector<HTMLSelectElement>("fieldset select")!;
  expect(select.value).toBe("gateway");
  await act(async () => {
    select.value = "none";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(loadMcpPermissions([book])?.scopes[bookKey]).toBe("none");

  const history = root.querySelector("details")!;
  expect(history.textContent).toContain("Train fare");
  await act(async () => { history.querySelector("button")!.click(); });
  expect(loadEntries(book.id)).toEqual([]);
  expect(history.textContent).toContain("Undone");
  expect(history.querySelector("button")).toBeNull();
});

it("explains how to approve the tools while connected without an approval", async () => {
  setLocale("en");
  mcp.needsApproval = true;
  const instance = {
    status: { state: "connected" as const, fingerprint: "abc" }, onStatus: () => () => {},
    pair: vi.fn(), unpair: vi.fn(), dispose: vi.fn(), registerTool: vi.fn(),
  };
  vi.mocked(enableBooksMcp).mockResolvedValueOnce(instance);
  vi.mocked(currentBooksMcp).mockReturnValueOnce(undefined).mockReturnValueOnce(undefined).mockReturnValue(instance);
  try {
    act(() => render(<BooksMcpSettings />, root));
    await act(async () => { root.querySelector("button")!.click(); });
    expect(root.querySelector('[role="status"]')?.textContent).toContain("Connected, waiting for approval in mistl");
    expect(root.textContent).toContain("mistl mcp approve <id>");

    mcp.needsApproval = false;
    act(() => mcp.notify());
    expect(root.querySelector('[role="status"]')?.textContent).toBe("Connected abc");
    expect(root.textContent).not.toContain("mistl mcp approve");
  } finally {
    mcp.needsApproval = false;
    vi.mocked(currentBooksMcp).mockReset();
  }
});
