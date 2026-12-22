import { emptyLlmConfig, saveLlmConfig } from "@tik-choco/mistai/llm-config";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const blobs = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("../lib/mistClient", () => ({
  NODE_ID_STORAGE_KEY: "test-node",
  storageAdd: async (bytes: Uint8Array) => {
    const cid = `dummy-${blobs.size + 1}`;
    blobs.set(cid, bytes.slice());
    return cid;
  },
  storageGet: async (cid: string) => {
    const bytes = blobs.get(cid);
    if (!bytes) throw new Error("missing image");
    return bytes.slice();
  },
}));

vi.mock("../lib/receiptSigning", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/receiptSigning")>(), receiptSigner: async () => null,
}));
vi.mock("../lib/receiptRender", async () => ({
  renderReceipt: (await import("../testing/receiptFixtures")).renderDummyReceipt,
}));

import { putLegacyReceipt } from "../testing/legacyReceipts";
import { DUMMY_REGISTRATION_NO, dummyReceivedFile, issueEvent, legacyReceipt, RECEIPT_AT, RECEIPT_DATE, receivedInput, returnOf } from "../testing/receiptFixtures";
import { createReceiptTestSigner } from "../testing/receiptSigner";
import { parseHash } from "../lib/hashRoute";
import { receiptStates, receivedStates } from "../lib/receiptLog";
import { claimPayload, receiptClaim, receiptCode } from "../lib/receiptSeal";
import { makeSeal } from "../lib/receiptSigning";
import { receiveDocument } from "../lib/receipts";
import { ReceiptImportButton } from "./ReceiptImport";
import { ReceiptsView } from "../views/ReceiptsView";
import { appendReceiptEvent, getActiveBookId, loadEntries, loadReceiptEvents, saveReceiptIssuerName, subscribeBooks, upsertReceiptDraft } from "../lib/store";
import { partId, readPart, VAULT_PART_PREFIX, writePart } from "../lib/vault/parts";

let root: HTMLDivElement;
beforeEach(() => { localStorage.clear(); blobs.clear(); root = document.createElement("div"); document.body.append(root); });
afterEach(() => { act(() => render(null, root)); root.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

it("refreshes an open issuer form while preserving an unfinished edit", () => {
  localStorage.setItem("tc-books:locale", "ja");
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
  ["ja", "新規発行", "まだ発行した領収書がありません", "領収書を発行", "宛名を入力してください", "発行する", "領収書", "原本を保存"],
  ["en", "New receipt", "No receipts issued yet", "Issue a receipt", "Enter the payer's name", "Issue receipt", "Receipt", "Save original"],
  ["zh-CN", "新建收据", "尚未开具收据", "开具收据", "请输入付款人", "开具", "收据", "保存原件"],
])("opens the issue form and issues a receipt in %s", async (locale, open, empty, title, payerError, issue, detail, saveOriginal) => {
  localStorage.setItem("tc-books:locale", locale);
  saveReceiptIssuerName("Club");
  act(() => render(<ReceiptsView />, root));
  const kana = /[ぁ-んァ-ヶ]/;
  expect(root.querySelector(".rv-empty-title")?.textContent).toBe(empty);
  expect(kana.test(root.textContent!)).toBe(locale === "ja");

  clickButton(open);
  expect(dialog().getAttribute("aria-label")).toBe(title);
  expect(dialog().querySelector("h2")?.textContent).toBe(title);
  // The hint quotes the Japanese description that is prefilled for the printed receipt.
  expect(kana.test(dialog().textContent!.replace("お品代として", ""))).toBe(locale === "ja");

  clickButton(issue, dialog());
  expect(dialog().querySelector(".rv-errors")?.textContent).toContain(payerError);
  const [payer, amount] = dialog().querySelectorAll<HTMLInputElement>("input");
  setInput(payer, "Dummy");
  setInput(amount, "500");
  await act(async () => clickButton(issue, dialog()));
  await vi.waitFor(() => expect(dialog().querySelector("h2")?.textContent).toMatch(new RegExp(`^${detail} No\\. [0-9A-Z]{5}-0001$`)));
  expect(loadReceiptEvents()).toMatchObject([{ type: "issue", receipt: { payerName: "Dummy", amount: 500, issuerName: "Club" } }]);
  await vi.waitFor(() => expect(dialog().textContent).toContain(saveOriginal));
  expect(root.querySelector("tbody")?.textContent).toContain(locale === "ja" ? "Dummy 様" : "Dummy");
  expect(root.querySelector("tbody")?.textContent?.includes("様")).toBe(locale === "ja");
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
  const fetchReceipt = setUpDummyScan();
  await openReceiptImport();
  await scanDummyImage();

  expect(root.querySelector('option[value="food"]')?.textContent).toBe("Groceries");
  expect(root.querySelector('option[value="cash"]')?.textContent).toBe("Cash");
  expect(fetchReceipt).toHaveBeenCalledTimes(2);
});

const dummyImageBytes = new Uint8Array([137, 80, 78, 71, 0, 255]);

function setUpDummyScan() {
  localStorage.setItem("tc-books:locale", "en");
  const config = emptyLlmConfig();
  config.providers = [{ id: "dummy", label: "Dummy", baseUrl: "https://example.test/v1", apiKey: "" }];
  config.defaultModel = { providerId: "dummy", model: "dummy-ocr" };
  saveLlmConfig(config);
  const fetchReceipt = vi.fn(async (_url: string, request: RequestInit) => {
    const body = JSON.parse(String(request.body));
    const transcribe = body.messages.some((message: { content: unknown }) => Array.isArray(message.content));
    return Response.json({ choices: [{ message: {
      content: transcribe ? "Dummy shop 500" : '{"vendor":"Dummy shop","total":500}',
    } }] });
  });
  vi.stubGlobal("fetch", fetchReceipt);
  return fetchReceipt;
}

async function openReceiptImport() {
  await act(async () => render(<ReceiptImportButton />, root));
  await act(async () => { root.querySelector("button")!.click(); });
}

async function chooseFile(input: HTMLInputElement, file: File) {
  const transfer = new DataTransfer();
  transfer.items.add(file);
  await act(async () => {
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function scanDummyImage(name = "dummy-scan.png") {
  await chooseFile(root.querySelector<HTMLInputElement>('input[type="file"]')!,
    new File([dummyImageBytes], name, { type: "image/png" }));
  await vi.waitFor(() => {
    expect(root.querySelector<HTMLInputElement>('input[placeholder="店名"]')?.value).toBe("Dummy shop");
  });
}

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
  ["en", "Duplicate receipt number", "This number is used twice.", "Reissue", "Reissue a receipt"],
  ["ja", "領収書番号が重複しています", "番号が重複しています。", "再交付", "領収書を再交付"],
  ["zh-CN", "收据编号重复", "编号重复。", "补开", "补开收据"],
])("refreshes a legacy number collision in the %s list and open detail until reissue", async (locale, message, detailMessage, reissue, title) => {
  localStorage.setItem("tc-books:locale", locale);
  localStorage.setItem("tc-books:ai-locale", "zh-TW");
  const later = legacyReceipt({ id: "later", createdAt: "2026-07-17T00:00:00Z" });
  putLegacyReceipt(later);
  act(() => render(<ReceiptsView />, root));
  openRow();
  act(() => putLegacyReceipt(legacyReceipt({ id: "original" })));
  expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
  expect([...root.querySelectorAll("tbody tr")].every(row => row.textContent?.includes(message))).toBe(true);
  expect(dialog().textContent).toContain(detailMessage);

  clickButton(reissue, dialog());
  expect(dialog().getAttribute("aria-label")).toBe(title);
  setInput(dialog().querySelector("input")!, "Dummy duplicate");
  await act(async () => clickButton(reissue, dialog()));
  await vi.waitFor(() => expect(root.textContent).not.toContain(message));
  const states = receiptStates(loadReceiptEvents());
  const replacement = states.find(state => state.receipt.relation?.id === later.id)!;
  expect(replacement.receipt.relation).toMatchObject({ type: "reissue", reason: "Dummy duplicate" });
  expect(dialog().querySelector("h2")?.textContent).toContain(replacement.receipt.no);
});

function dialog(): HTMLElement {
  const element = root.querySelector<HTMLElement>('[role="dialog"]');
  expect(element).not.toBeNull();
  return element!;
}

function clickButton(label: string, scope: ParentNode = root): void {
  const button = [...scope.querySelectorAll("button")].find(item => item.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  act(() => button!.click());
}

function setInput(input: HTMLInputElement, value: string): void {
  act(() => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function openRow(): void {
  act(() => root.querySelector<HTMLButtonElement>('tbody button')!.click());
}

it.each([
  ["ja", "宛名を検索", "条件に合う領収書がありません"],
  ["en", "Search payer", "No receipts match"],
  ["zh-CN", "搜索付款人", "没有符合条件的收据"],
])("filters the receipts table by payer in %s", (locale, label, empty) => {
  localStorage.setItem("tc-books:locale", locale);
  const first = issueEvent([], { payerName: "Dummy Alpha" });
  const second = issueEvent([first], { payerName: "Dummy Beta" });
  for (const event of [first, second]) expect(appendReceiptEvent(getActiveBookId(), event)).toBe(true);
  act(() => render(<ReceiptsView />, root));
  expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
  const field = [...root.querySelectorAll(".rv-filters label")].find(item => item.querySelector("span")?.textContent === label);
  const search = field!.querySelector("input")!;
  setInput(search, "ＡＬＰＨＡ");
  expect(root.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(root.querySelector("tbody")?.textContent).toContain(first.receipt.no);
  setInput(search, "Dummy missing payer");
  expect(root.querySelector(".rv-empty-title")?.textContent).toBe(empty);
});

it.each([
  ["ja", "取消", "領収書を取消", "理由を入力してください", "この領収書は無効です (取消)"],
  ["en", "Void", "Void a receipt", "Enter a reason", "This receipt is no longer valid (Void)"],
  ["zh-CN", "作废", "作废收据", "请输入理由", "此收据已失效（已作废）"],
])("requires a reason and shows the voided receipt in %s", async (locale, button, title, reasonRequired, closed) => {
  localStorage.setItem("tc-books:locale", locale);
  const legacy = legacyReceipt();
  putLegacyReceipt(legacy);
  act(() => render(<ReceiptsView />, root));
  openRow();
  clickButton(button, dialog());
  expect(dialog().getAttribute("aria-label")).toBe(title);
  setInput(dialog().querySelector("input")!, "  ");
  clickButton(button, dialog());
  expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(reasonRequired);
  expect(loadReceiptEvents()).toHaveLength(1);
  setInput(dialog().querySelector("input")!, "Dummy refund");
  await act(async () => clickButton(button, dialog()));
  await vi.waitFor(() => expect(dialog().querySelector('[role="status"]')?.textContent).toBe(closed));
  expect(loadReceiptEvents()).toMatchObject([{}, { type: "void", receiptId: legacy.id, reason: "Dummy refund" }]);
});

it.each([
  ["ja", "訂正", "領収書を訂正", "発行する", "理由を入力してください", "訂正済み"],
  ["en", "Correct", "Correct a receipt", "Issue receipt", "Enter a reason", "Corrected"],
  ["zh-CN", "更正", "更正收据", "开具", "请输入理由", "已更正"],
])("corrects a receipt and keeps the original visible in %s", async (locale, button, title, submit, reasonRequired, status) => {
  localStorage.setItem("tc-books:locale", locale);
  const legacy = legacyReceipt();
  putLegacyReceipt(legacy);
  act(() => render(<ReceiptsView />, root));
  openRow();
  clickButton(button, dialog());
  expect(dialog().getAttribute("aria-label")).toBe(title);
  const [reason, payer, amount] = dialog().querySelectorAll<HTMLInputElement>("input");
  expect(payer.value).toBe(legacy.payerName);
  expect(amount.value).toBe(String(legacy.amount));
  clickButton(submit, dialog());
  expect(dialog().querySelector(".rv-errors")?.textContent).toContain(reasonRequired);
  setInput(reason, "Dummy price correction");
  setInput(amount, "6000");
  await act(async () => clickButton(submit, dialog()));
  await vi.waitFor(() => expect(root.querySelector("tr.rv-row-closed")?.textContent).toContain(status));
  const [replacement, original] = receiptStates(loadReceiptEvents());
  expect(original.receipt.amount).toBe(legacy.amount);
  expect(replacement.receipt).toMatchObject({ amount: 6000, relation: { type: "correct", id: legacy.id, reason: "Dummy price correction" } });
  expect(dialog().querySelector("h2")?.textContent).toContain(replacement.receipt.no);
});

it.each([
  ["ja", "領収書の確認", "署名は正しく", "署名が一致しません", "確認コードを読み取れません。"],
  ["en", "Check a receipt", "The signature is valid.", "The signature does not match.", "This verification code cannot be read."],
  ["zh-CN", "验证收据", "签名有效", "签名不符", "无法读取验证码。"],
])("opens #/verify with readable, invalid and unreadable results in %s", async (locale, title, good, bad, unreadable) => {
  localStorage.setItem("tc-books:locale", locale);
  const claim = receiptClaim(issueEvent().receipt);
  const seal = await makeSeal(claimPayload(claim), await createReceiptTestSigner());
  const code = receiptCode(claim, seal);
  const route = parseHash(`#/verify/${code}`);
  expect(route).toEqual({ tab: "receipts", verify: code });
  const close = vi.fn();
  await act(async () => render(<ReceiptsView verifyCode={route.verify} onVerifyClosed={close} />, root));
  expect(dialog().getAttribute("aria-label")).toBe(title);
  await vi.waitFor(() => expect(dialog().querySelector('[role="status"]')?.textContent).toContain(good));
  expect(dialog().querySelector('[role="status"]')?.textContent).toContain(claim.no);
  const input = dialog().querySelector("input")!;
  setInput(input, receiptCode({ ...claim, amount: claim.amount + 1 }, seal));
  await vi.waitFor(() => expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(bad));
  expect(dialog().querySelector('[role="status"]')).toBeNull();
  setInput(input, "dummy unreadable code");
  await vi.waitFor(() => expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(unreadable));
  act(() => dialog().querySelector<HTMLButtonElement>(".rv-close")!.click());
  expect(close).toHaveBeenCalledOnce();
});

function openReceivedTab(locale: "en" | "ja") {
  localStorage.setItem("tc-books:locale", locale);
  act(() => render(<ReceiptsView />, root));
  clickButton(locale === "en" ? "Received documents" : "受け取った書類");
}

function dialogInput(label: string): HTMLInputElement {
  const field = [...dialog().querySelectorAll("label")].find(item => item.querySelector("span")?.textContent === label);
  const input = field?.querySelector("input");
  expect(input, label).toBeDefined();
  return input!;
}

it("registers a received document, opens it from the list, records a correction and voids the replacement", async () => {
  openReceivedTab("en");
  clickButton("Add document");
  await chooseFile(dialog().querySelector<HTMLInputElement>('input[type="file"]')!,
    new File([dummyReceivedFile.bytes], dummyReceivedFile.name, { type: dummyReceivedFile.mime }));
  setInput(dialogInput("Other party"), "Dummy received vendor");
  setInput(dialog().querySelector<HTMLInputElement>('input[type="number"]')!, "1100");
  await act(async () => clickButton("Add", dialog()));
  await vi.waitFor(() => expect(dialog().getAttribute("aria-label")).toBe("Received document"));
  act(() => dialog().querySelector<HTMLButtonElement>(".rv-close")!.click());
  expect(root.querySelector("tbody tr")?.textContent).toContain("Dummy received vendor");

  openRow();
  expect(dialog().querySelector(".rv-facts")?.textContent).toContain(dummyReceivedFile.name);
  clickButton("Correct", dialog());
  setInput(dialogInput("Reason"), "Dummy price correction");
  setInput(dialog().querySelector<HTMLInputElement>('input[type="number"]')!, "2200");
  await act(async () => clickButton("Record correction", dialog()));
  await vi.waitFor(() => expect(dialog().querySelector(".rv-facts")?.textContent).toContain("¥2,200"));
  expect(root.querySelector("tr.rv-row-closed")?.textContent).toContain("Corrected");

  clickButton("Void", dialog());
  setInput(dialogInput("Reason"), "Dummy mistaken document");
  await act(async () => clickButton("Void", dialog()));
  await vi.waitFor(() => expect(dialog().querySelector('[role="status"]')?.textContent).toContain("Void"));
  expect(receivedStates(loadReceiptEvents()).map(state => state.status).sort()).toEqual(["corrected", "void"]);
});

it("warns if the selected file bytes already belong to an active received document", async () => {
  await receiveDocument(getActiveBookId(), receivedInput(), dummyReceivedFile);
  openReceivedTab("en");
  clickButton("Add document");
  await chooseFile(dialog().querySelector<HTMLInputElement>('input[type="file"]')!,
    new File([dummyReceivedFile.bytes], "dummy-renamed.pdf", { type: dummyReceivedFile.mime }));
  await vi.waitFor(() => expect(dialog().querySelector('[role="alert"]')?.textContent)
    .toContain(`The same file is already here (Dummy Vendor ${RECEIPT_DATE})`));
});

it("offers download without an Open link for a stored HTML document", async () => {
  await receiveDocument(getActiveBookId(), receivedInput(), {
    name: "dummy.html", mime: "text/html", bytes: new TextEncoder().encode("<p>Dummy document</p>"),
  });
  openReceivedTab("ja");
  openRow();
  await vi.waitFor(() => {
    const save = [...dialog().querySelectorAll("button")].find(button => button.textContent?.trim() === "ファイルを保存");
    expect(save?.disabled).toBe(false);
  });
  expect([...dialog().querySelectorAll("a")].some(link => link.textContent?.trim() === "開く")).toBe(false);
});

it("links a normalized registration number to its entry on the public register", () => {
  openReceivedTab("ja");
  clickButton("書類を登録");
  setInput(dialog().querySelector<HTMLInputElement>(`input[placeholder="${DUMMY_REGISTRATION_NO}"]`)!, "ｔ-０００００００００００００");
  const link = [...dialog().querySelectorAll("a")].find(item => item.textContent === "国税庁の公表サイトで確認");
  expect(link?.getAttribute("href"))
    .toBe("https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=0000000000000");
});

it("shows the refund limit error before issuing a document above the remaining amount", () => {
  localStorage.setItem("tc-books:locale", "en");
  const original = issueEvent();
  const refund = issueEvent([original], { amount: 4000, returnOf: returnOf(original.receipt) });
  for (const event of [original, refund]) expect(appendReceiptEvent(getActiveBookId(), event)).toBe(true);
  act(() => render(<ReceiptsView />, root));
  const row = [...root.querySelectorAll("tbody tr")].find(item => item.textContent?.includes(original.receipt.no))!;
  act(() => row.querySelector<HTMLButtonElement>("button")!.click());
  clickButton("Refund", dialog());
  const amount = dialog().querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(amount.value).toBe("1000");
  setInput(amount, "1001");
  clickButton("Issue receipt", dialog());
  expect(dialog().querySelector('[role="alert"]')?.textContent)
    .toContain("This is more than can still be refunded.");
  expect(loadReceiptEvents()).toEqual([original, refund]);
});

function evidencePicker() {
  const field = [...root.querySelectorAll(".ocr-field")].find(item =>
    item.querySelector("span")?.textContent === "Keep the original picture as evidence");
  return field?.querySelector("select");
}

function selectPaperEvidence() {
  const picker = evidencePicker()!;
  act(() => {
    picker.value = "paper";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("saves the original OCR image as evidence when selected", async () => {
  setUpDummyScan();
  await openReceiptImport();
  await scanDummyImage();
  selectPaperEvidence();
  await act(async () => clickButton("仕訳を登録"));
  await vi.waitFor(() => expect(loadReceiptEvents()).toHaveLength(1));
  const [received] = receivedStates(loadReceiptEvents());
  expect(received.document).toMatchObject({ kind: "receipt", source: "paper", partner: "Dummy shop", amount: 500, entryId: loadEntries()[0].id });
  expect(received.original).toMatchObject({ name: "dummy-scan.png", imageMime: "image/png" });
  expect(await readPart(received.original.imagePart)).toEqual(dummyImageBytes);
});

it("does not save OCR evidence by default", async () => {
  setUpDummyScan();
  await openReceiptImport();
  await scanDummyImage();
  expect(evidencePicker()?.value).toBe("");
  await act(async () => clickButton("仕訳を登録"));
  expect(loadEntries()).toHaveLength(1);
  expect(loadReceiptEvents()).toEqual([]);
});

it("defaults to no evidence when scanning another file after choosing to keep the first", async () => {
  setUpDummyScan();
  await openReceiptImport();
  await scanDummyImage();
  selectPaperEvidence();
  await act(async () => clickButton("仕訳を登録"));
  await vi.waitFor(() => expect(loadReceiptEvents()).toHaveLength(1));
  clickButton("続けて読み取る");
  await scanDummyImage("dummy-second-scan.png");
  expect(evidencePicker()?.value).toBe("");
});

it("does not offer OCR evidence when resuming a saved draft", async () => {
  localStorage.setItem("tc-books:locale", "en");
  await upsertReceiptDraft({
    id: "dummy-result", stage: "result", imageName: "dummy-draft.png", imageDataUrl: "data:image/png;base64,RFVNTVk=",
    form: { date: RECEIPT_DATE, vendor: "Dummy draft vendor", amount: "500", categoryId: "food", methodId: "cash", memo: "" },
    createdAt: RECEIPT_AT, updatedAt: RECEIPT_AT,
  });
  await openReceiptImport();
  await vi.waitFor(() => expect(root.querySelector(".ocr-draft-primary")?.textContent?.trim()).toBe("Dummy draft vendor"));
  clickButton("再開");
  expect(root.querySelector<HTMLInputElement>('input[placeholder="店名"]')?.value).toBe("Dummy draft vendor");
  expect(evidencePicker()).toBeUndefined();
});
