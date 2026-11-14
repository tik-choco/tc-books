import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { VaultController, VaultView } from "@tik-choco/mistvault";
import { SettingsView } from "./SettingsView";

const view: VaultView = {
  mode: "off", appEnabled: true, room: "", autoRoom: "", hasCode: false,
  status: "off", savedAt: 0, restoredAt: 0, lastSeq: 0,
  hasParts: true, parts: { stored: 0, pending: 0, omitted: 0 },
};
const controller: VaultController = {
  getView: () => view, subscribe: () => () => {},
  enable: vi.fn(), disable: vi.fn(), setAppEnabled: vi.fn(), configure: vi.fn(() => true),
  importCode: vi.fn(() => true), revealCode: () => null,
  saveNow: async () => {}, restoreNow: async () => {}, dispose: () => {},
};
const root = document.createElement("div");
document.body.append(root);
afterEach(() => { act(() => render(null, root)); localStorage.clear(); vi.clearAllMocks(); });

it("offers a device code for confirmation before importing it", () => {
  const code = "tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const handled = vi.fn();
  act(() => render(<SettingsView vault={controller} pendingVaultCode={code} onVaultLinkHandled={handled} />, root));
  expect(controller.importCode).not.toHaveBeenCalled();
  expect(root.querySelector(".mv-panel")).not.toBeNull();
  const confirm = root.querySelector<HTMLButtonElement>(".settings-vault-confirm button")!;
  act(() => confirm.click());
  expect(controller.importCode).toHaveBeenCalledWith(code);
  expect(handled).toHaveBeenCalledOnce();
});

it("can cancel a device code without importing it", () => {
  const handled = vi.fn();
  act(() => render(<SettingsView vault={controller} pendingVaultCode="tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa" onVaultLinkHandled={handled} />, root));
  const buttons = root.querySelectorAll<HTMLButtonElement>(".settings-vault-confirm button");
  act(() => buttons[1].click());
  expect(controller.importCode).not.toHaveBeenCalled();
  expect(handled).toHaveBeenCalledOnce();
});
