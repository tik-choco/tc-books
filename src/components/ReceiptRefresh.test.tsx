import { emptyLlmConfig, saveLlmConfig } from "@tik-choco/mistai/llm-config";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const blobs = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("../lib/mistClient", () => ({
  NODE_ID_STORAGE_KEY: "test-node",
  storageAdd: async (bytes: Uint8Array) => { blobs.set("cid", bytes.slice()); return "cid"; },
  storageGet: async (cid: string) => {
    const bytes = blobs.get(cid);
    if (!bytes) throw new Error("missing image");
    return bytes.slice();
  },
}));

import { ReceiptImportButton } from "./ReceiptImport";
import { ReceiptsView } from "../views/ReceiptsView";
import { getActiveBookId, loadIssuedReceipts, upsertIssuedReceipt, saveReceiptIssuerName, subscribeBooks } from "../lib/store";
import { partId, VAULT_PART_PREFIX, writePart } from "../lib/vault/parts";

let root: HTMLDivElement;
beforeEach(() => { localStorage.clear(); blobs.clear(); root = document.createElement("div"); document.body.append(root); });
afterEach(() => { act(() => render(null, root)); root.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

it("refreshes an open issuer form while preserving an unfinished edit", () => {
  saveReceiptIssuerName("Original");
  act(() => render(<ReceiptsView />, root));
  const open = [...root.querySelectorAll("button")].find(button => button.textContent?.includes("新規発行"))!;
  act(() => open.click());
  const issuer = root.querySelector<HTMLInputElement>('input[placeholder="例: 山田花子 / 〇〇サークル"]')!;
  expect(issuer.value).toBe("Original");

  act(() => saveReceiptIssuerName("Restored"));
  expect(issuer.value).toBe("Restored");
  act(() => { issuer.value = "Unfinished"; issuer.dispatchEvent(new Event("input", { bubbles: true })); });
  act(() => saveReceiptIssuerName("Later restore"));
  expect(issuer.value).toBe("Unfinished");
});

it.each([
  ["ja", "レシート画像を選ぶ前に、設定で文字認識をセットアップしてください。", "設定"],
  ["en", "Set up receipt text recognition in Settings before choosing an image.", "Settings"],
  ["zh-CN", "请先在设置中配置收据文字识别，再选择图片。", "设置"],
])("shows receipt setup in %s before offering a file picker", async (locale, note, settings) => {
  localStorage.setItem("tc-books:locale", locale);
  act(() => render(<ReceiptImportButton />, root));
  await act(async () => { root.querySelector("button")!.click(); });

  const link = root.querySelector('a[href="#/settings"]');
  expect(link?.textContent).toBe(settings);
  expect(link?.parentElement?.textContent).toContain(note);
  expect(root.querySelector('input[type="file"]')).toBeNull();
});

it("recognizes a selected receipt and localizes the account choices", async () => {
  localStorage.setItem("tc-books:locale", "en");
  const config = emptyLlmConfig();
  config.providers = [{ id: "test", label: "Test", baseUrl: "https://example.test/v1", apiKey: "" }];
  config.defaultModel = { providerId: "test", model: "receipt" };
  saveLlmConfig(config);
  const fetchReceipt = vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Test shop 500" } }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"vendor":"Test shop","total":500}' } }] }));
  vi.stubGlobal("fetch", fetchReceipt);

  act(() => render(<ReceiptImportButton />, root));
  await act(async () => { root.querySelector("button")!.click(); });
  expect(root.querySelector('a[href="#/settings"]')).toBeNull();

  const picker = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  const transfer = new DataTransfer();
  transfer.items.add(new File(["receipt"], "receipt.png", { type: "image/png" }));
  await act(async () => {
    picker.files = transfer.files;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await vi.waitFor(() => {
    expect(root.querySelector<HTMLInputElement>('input[placeholder="店名"]')?.value).toBe("Test shop");
  });
  expect(root.querySelector('option[value="food"]')?.textContent).toBe("Groceries");
  expect(root.querySelector('option[value="cash"]')?.textContent).toBe("Cash");
  expect(fetchReceipt).toHaveBeenCalledTimes(2);
});

it("shows a restored draft when its image part arrives after the checkpoint", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const id = await partId(bytes);
  const bookId = getActiveBookId();
  const date = new Date().toISOString();
  localStorage.setItem(`tc-books:receipt-drafts-v1:${bookId}`, JSON.stringify({ v: 1, drafts: [{
    id: "draft", stage: "preview", imageName: "restored.png", imagePart: id,
    imageMime: "image/png", imageSize: bytes.length, form: null, createdAt: date, updatedAt: date,
  }] }));

  await act(async () => { render(<ReceiptImportButton />, root); });
  await act(async () => { root.querySelector<HTMLButtonElement>("button")!.click(); });
  expect(root.querySelector('img[alt="restored.png"]')).toBeNull();
  await act(async () => { await writePart(id, bytes); });
  await vi.waitFor(() => expect(root.querySelector('img[alt="restored.png"]')).not.toBeNull());
});

it("notifies views when an image part arrives in another tab", () => {
  const update = vi.fn();
  const unsubscribe = subscribeBooks(update);
  window.dispatchEvent(new StorageEvent("storage", { key: VAULT_PART_PREFIX + "f:part", newValue: "cid" }));
  expect(update).toHaveBeenCalledOnce();
  unsubscribe();
});

it.each([
  ["en", "Duplicate receipt number", "Reissue with next number"],
  ["ja", "領収書番号が重複しています", "次の番号で再発行"],
  ["zh-CN", "收据编号重复", "使用下一个编号重新开具"],
])("marks a receipt collision in the %s list and open detail until manual reissue", (locale, message, action) => {
  localStorage.setItem("tc-books:locale", locale);
  // The app's display language, not the separate AI preference, controls receipts.
  localStorage.setItem("tc-books:ai-locale", "zh-TW");
  const record = { id: "later", issueNo: 3, amount: 50, payerName: "Member", issueDate: "2026-01-02",
    note: "Dues", issuerName: "Club", journalEntryId: "payment", createdAt: "2026-01-02T00:00:00Z" };
  upsertIssuedReceipt(record);
  act(() => render(<ReceiptsView />, root));
  act(() => root.querySelector<HTMLButtonElement>('button[aria-label="印刷"]')!.click());
  act(() => upsertIssuedReceipt({ ...record, id: "original", createdAt: "2026-01-01T00:00:00Z" }));
  const dialog = root.querySelector('[role="dialog"]')!;
  expect([...root.querySelectorAll("tbody tr")].every(row => row.textContent?.includes(message))).toBe(true);
  expect(dialog.textContent).toContain(message);
  const reissue = [...dialog.querySelectorAll("button")].find(button => button.textContent === action)!;
  act(() => reissue.click());
  expect(dialog.textContent).toContain("No. 0004");
  expect(root.textContent).not.toContain(message);
  expect(loadIssuedReceipts()[0]).toEqual({ ...record, issueNo: 4 });
});
