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

it("switches the display language immediately and remembers the selection", () => {
  const settings = <SettingsView vault={controller} pendingVaultCode={null} onVaultLinkHandled={() => {}} />;
  const previousLang = document.documentElement.lang;
  try {
    act(() => render(settings, root));
    const picker = root.querySelector<HTMLSelectElement>(".settings-inner > label select")!;
    expect([...picker.options].map((option) => option.textContent)).toEqual(["日本語", "English", "简体中文"]);

    for (const [locale, title, language, ai, ledgers, backup, onboarding] of [
      ["en", "Settings", "Display language", "AI settings", "Ledgers", "Backup", "Getting started"],
      ["zh-CN", "设置", "界面语言", "AI 设置", "账簿", "备份", "入门"],
    ]) {
      act(() => {
        picker.value = locale;
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(root.querySelector("h1")?.textContent?.trim()).toBe(title);
      expect(picker.closest("label")?.querySelector("span")?.textContent).toBe(language);

      for (const [tab, heading] of [["ai", ai], ["books", ledgers], ["backup", backup], ["onboarding", onboarding]]) {
        const button = root.querySelector<HTMLButtonElement>(`#settings-tab-${tab}`)!;
        expect(button.textContent?.trim()).toBe(heading);
        act(() => button.click());
        expect(root.querySelector("[role=tabpanel] h2")?.textContent?.trim()).toBe(heading);
      }
    }
    expect(document.documentElement.lang).toBe("zh-CN");

    act(() => render(null, root));
    act(() => render(settings, root));
    expect(root.querySelector<HTMLSelectElement>(".settings-inner > label select")?.value).toBe("zh-CN");
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it("updates the sharing and join controls when the display language changes", () => {
  const previousLang = document.documentElement.lang;
  localStorage.setItem("tc-books:settings-tab", "books");
  localStorage.setItem("tc-books:locale", "en");
  localStorage.setItem("tc-books:ai-locale", "ja");
  try {
    act(() => render(<SettingsView vault={controller} pendingVaultCode={null} onVaultLinkHandled={() => {}} />, root));
    expect(root.textContent).toContain("Share this ledger");
    expect(root.textContent).toContain("Join by ledger ID");
    const picker = root.querySelector<HTMLSelectElement>(".settings-inner > label select")!;
    act(() => {
      picker.value = "zh-CN";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(root.textContent).toContain("共享此账簿");
    expect(root.textContent).toContain("通过账簿 ID 加入");
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it("offers JSON export and import in the backup tab", () => {
  localStorage.setItem("tc-books:settings-tab", "backup");
  localStorage.setItem("tc-books:locale", "en");
  act(() => render(<SettingsView vault={controller} pendingVaultCode={null} onVaultLinkHandled={() => {}} />, root));
  const labels = [...root.querySelectorAll("button")].map((button) => button.textContent?.trim());
  expect(labels).toContain("Export JSON");
  expect(labels).toContain("Import JSON");
  expect(root.querySelector<HTMLInputElement>("input[type=file]")?.accept).toBe("application/json,.json");
});
