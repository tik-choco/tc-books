import { files } from "../testing/opfs";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import type { VaultController, VaultView } from "@tik-choco/mistvault";
import { dummyReceivedFile, receivedInput } from "../testing/receiptFixtures";
import { exportReceipts, unzip } from "../lib/receiptExport";
import { receivedStates, verifyReceiptLog } from "../lib/receiptLog";
import { receiveDocument } from "../lib/receipts";
import { createBook, getActiveBook, loadBooks, loadReceiptEvents } from "../lib/store";
import { readPart } from "../lib/vault/parts";
import { SettingsView } from "./SettingsView";

const blobs = await vi.hoisted(async () => (await import("../testing/receiptBlobs")).receiptBlobs());
const downloadBlob = vi.hoisted(() => vi.fn<(blob: Blob, name: string) => void>());
vi.mock("../lib/mistClient", async importOriginal => ({ ...await importOriginal<typeof import("../lib/mistClient")>(), ...blobs }));
vi.mock("../lib/receiptSigning", () => ({ receiptSigner: async () => null }));
vi.mock("../lib/receiptImage", async importOriginal => ({ ...await importOriginal<typeof import("../lib/receiptImage")>(), downloadBlob }));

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
afterEach(() => {
  act(() => render(null, root));
  localStorage.clear();
  blobs.clear();
  files().clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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
  expect(labels).toContain("Import JSON / ZIP");
  expect(root.querySelector<HTMLInputElement>("input[type=file]")?.accept).toBe("application/json,.json,application/zip,.zip");
});

function showBackupTab() {
  localStorage.setItem("tc-books:settings-tab", "backup");
  localStorage.setItem("tc-books:locale", "en");
  act(() => render(<SettingsView vault={controller} pendingVaultCode={null} onVaultLinkHandled={() => {}} />, root));
}

function backupButton(text: string) {
  const button = [...root.querySelectorAll("button")].find(button => button.textContent?.trim() === text);
  expect(button, text).toBeDefined();
  return button!;
}

it.each([
  ["ja", "発行済み", "未発行（起動後しばらくすると自動で発行されます）", "未確認"],
  ["en", "Published", "Not published yet. This runs automatically shortly after startup.", "Not confirmed"],
  ["zh-CN", "已发布", "尚未发布（应用启动后不久将自动发布）", "未确认"],
])("keeps publishing to this device apart from a copy elsewhere (%s)", (locale, published, pending, unconfirmed) => {
  localStorage.setItem("tc-books:settings-tab", "backup");
  localStorage.setItem("tc-books:locale", locale);
  const show = () => act(() => render(<SettingsView vault={controller} pendingVaultCode={null} onVaultLinkHandled={() => {}} />, root));
  const state = (id: string) => root.querySelector(`[data-testid=${id}] .settings-backup-state`)?.textContent;
  show();
  expect(state("backup-local")).toBe(pending);
  expect(state("backup-elsewhere")).toBe(unconfirmed);

  act(() => render(null, root));
  const dummyState = JSON.stringify({ v: 1, signature: "dummy-signature" });
  localStorage.setItem("tc-books:backup-publish-state-v1", dummyState);
  show();
  expect(state("backup-local")).toBe(published);
  // A successful publish must not be presented as a confirmed copy elsewhere.
  expect(state("backup-elsewhere")).toBe(unconfirmed);
  const elsewhere = root.querySelector("[data-testid=backup-elsewhere]")!;
  expect(elsewhere.querySelectorAll("button")).toHaveLength(2);
  expect(elsewhere.textContent).toContain(getActiveBook().name);
  expect(localStorage.getItem("tc-books:backup-publish-state-v1")).toBe(dummyState);
});

it("downloads all ledgers as JSON from the copy elsewhere section", async () => {
  const other = createBook("Dummy second ledger", "circle");
  showBackupTab();
  act(() => root.querySelector<HTMLButtonElement>("[data-testid=backup-elsewhere] button")!.click());
  const [blob, name] = downloadBlob.mock.calls[0];
  expect(name).toBe("tc-books-backup.json");
  expect(JSON.parse(await blob.text()).books.map((item: { book: { id: string } }) => item.book.id)).toContain(other.id);
});

it("downloads a ZIP with the active ledger and its stored received file from Settings", async () => {
  const book = getActiveBook();
  const event = await receiveDocument(book.id, receivedInput(), dummyReceivedFile);
  showBackupTab();
  await act(async () => backupButton("Save this ledger with its documents (ZIP)").click());
  await vi.waitFor(() => expect(downloadBlob).toHaveBeenCalledOnce());
  const [blob, name] = downloadBlob.mock.calls[0];
  expect(blob.type).toBe("application/zip");
  expect(name).toMatch(/^tc-books-\d{4}-\d{2}-\d{2}\.zip$/);
  const files = unzip(new Uint8Array(await blob.arrayBuffer()));
  const backup = await files.find(file => file.name === "tc-books-backup.json")!.read();
  expect(JSON.parse(new TextDecoder().decode(backup)).books).toMatchObject([{ book: { id: book.id }, receiptEvents: [event] }]);
  expect(await files.find(file => file.name.startsWith("received/"))!.read()).toEqual(dummyReceivedFile.bytes);
});

it("restores a selected ZIP with its original and reports the count in Settings", async () => {
  const book = createBook("Dummy settings archive", "circle");
  const event = await receiveDocument(book.id, receivedInput(), dummyReceivedFile);
  const states = receivedStates([event]);
  const { bytes } = await exportReceipts(book, [], states, await verifyReceiptLog([event]));
  localStorage.clear();
  blobs.clear();
  files().clear();

  showBackupTab();
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  const picker = root.querySelector<HTMLInputElement>("[data-testid=import-json-input]")!;
  const pick = vi.spyOn(picker, "click").mockImplementation(() => {});
  act(() => backupButton("Import JSON / ZIP").click());
  expect(pick).toHaveBeenCalledOnce();
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], "dummy-backup.zip", { type: "application/zip" }));
  await act(async () => {
    picker.files = transfer.files;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await vi.waitFor(() => {
    const status = [...root.querySelectorAll("#settings-panel-backup [role=status]")].map(item => item.textContent);
    expect(status).toContainEqual(expect.stringContaining("Original files restored: 1"));
  });
  expect(confirm).toHaveBeenCalledOnce();
  const restored = loadBooks().find(item => item.name === book.name)!;
  expect(loadReceiptEvents(restored.id)).toEqual([event]);
  expect(await readPart(event.original.imagePart)).toEqual(dummyReceivedFile.bytes);
});
