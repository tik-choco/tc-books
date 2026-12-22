import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { base64url } from "@tik-choco/mistlib-mcp/wire";
import { createMcpPairingStorage, MCP_ENABLED_KEY, type McpScope } from "./mcpAccess";

const createProvider = vi.hoisted(() => vi.fn());
vi.mock("@tik-choco/mistlib-mcp", async importOriginal => ({
  ...await importOriginal<typeof import("@tik-choco/mistlib-mcp")>(),
  createProvider,
}));
vi.mock("./mcpTransport", () => ({ createMcpTransport: () => ({}) }));

let stop: (() => void) | undefined;

/** Loads the module afresh, as a page load does. */
async function openPage() {
  stop?.();
  vi.resetModules();
  const page = await import("./mcpProvider");
  stop = page.startBooksMcp();
  return page;
}

// Long enough for the dynamically imported SDK to have started a provider.
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

function chooseInOtherTab(value: "0" | "1") {
  localStorage.setItem(MCP_ENABLED_KEY, value);
  window.dispatchEvent(new StorageEvent("storage", { key: MCP_ENABLED_KEY, newValue: value }));
}

/** A pairing saved before the enabled setting existed. */
function savePairing(scopes?: Record<string, McpScope>) {
  const now = Math.floor(Date.now() / 1000);
  const ticket = {
    id: "a".repeat(32), iss: "mistl", aud: "books", instance: "mistl", origin: location.origin,
    actions: ["register"], epoch: 1, nbf: now - 1, exp: now + 60,
    nk: base64url(new Uint8Array(32)), sig: base64url(new Uint8Array(64)),
  };
  createMcpPairingStorage(() => scopes).setItem("mist-mcp:v1:pairing", JSON.stringify({
    v: 1, gatewayDid: ticket.iss, instance: ticket.instance, ticket,
  }));
}

beforeEach(() => {
  localStorage.clear();
  createProvider.mockReset().mockImplementation(() => ({
    status: { state: "unpaired" }, onStatus: () => () => {}, registerTool: vi.fn(),
    pair: vi.fn(), unpair: vi.fn(), dispose: vi.fn(async () => {}),
  }));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  localStorage.clear();
});

it("starts on later page loads once enabled, until the user disables it", async () => {
  let page = await openPage();
  await settle();
  expect(createProvider).not.toHaveBeenCalled();
  await page.enableBooksMcp();

  page = await openPage();
  await vi.waitFor(() => expect(page.currentBooksMcp()).toBeDefined());
  expect(createProvider).toHaveBeenCalledTimes(2);
  await page.disableBooksMcp();

  page = await openPage();
  await settle();
  expect(page.currentBooksMcp()).toBeUndefined();
  expect(createProvider).toHaveBeenCalledTimes(2);
});

it("starts for a book shared before the setting existed, but not for another app's pairing", async () => {
  savePairing();
  let page = await openPage();
  await settle();
  expect(page.currentBooksMcp()).toBeUndefined();

  savePairing({ book: "none" });
  page = await openPage();
  await settle();
  expect(page.currentBooksMcp()).toBeUndefined();

  savePairing({ book: "read" });
  page = await openPage();
  await vi.waitFor(() => expect(page.currentBooksMcp()).toBeDefined());
});

it("follows the choice made in another tab and tells the settings screen", async () => {
  const page = await openPage();
  const changed = vi.fn();
  page.subscribeBooksMcp(changed);

  chooseInOtherTab("1");
  await vi.waitFor(() => expect(page.currentBooksMcp()).toBeDefined());
  expect(changed).toHaveBeenCalled();

  const instance = page.currentBooksMcp()!;
  await settle();
  changed.mockClear();
  chooseInOtherTab("0");
  expect(page.currentBooksMcp()).toBeUndefined();
  expect(instance.dispose).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
});

it("does not start when disabled while the SDK is loading", async () => {
  localStorage.setItem(MCP_ENABLED_KEY, "1");
  const page = await openPage();
  await page.disableBooksMcp();
  await settle();
  expect(createProvider).not.toHaveBeenCalled();
  expect(page.currentBooksMcp()).toBeUndefined();
});
