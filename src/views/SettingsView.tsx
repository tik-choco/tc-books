import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import {
  BookOpenText,
  Check,
  Cloud,
  Download,
  Pencil,
  Plug,
  Plus,
  Settings as SettingsIcon,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-preact";
import { type Locale, LOCALE_OPTIONS, setLocale, settingsMessages, useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { requestOnboarding } from "../lib/onboarding";
import { paneEnterClass, useEnterDirection } from "../hooks/useEnterDirection";
import { BooksAiSettings } from "../components/BooksAiSettings";
import { BooksMcpSettings } from "../components/BooksMcpSettings";
import { JoinLedgerForm, LedgerSharing } from "../components/LedgerSharing";
import { AI_MESSAGES } from "../lib/llmMessages";
import { exportReceipts, importReceiptArchive } from "../lib/receiptExport";
import { receivedStates, receiptStates, verifyReceiptLog } from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES } from "../lib/receiptMessages";
import { checkSeal } from "../lib/receiptSeal";
import { createBook, deleteBook, getActiveBook, getActiveBookId, hasIssuedReceipts, importMultiBookBundle, JOINED_BOOK_EPOCH, loadBooks, loadMultiBookBundle, loadReceiptEvents, receiptLogEvidence, renameBook, setActiveBook, subscribeBooks, updateBookKind } from "../lib/store";
import type { Book, BookKind } from "../types";
import { BOOK_KIND_ORDER } from "../components/BookSwitcher";
import { VaultPanel } from "@tik-choco/mistvault/preact";
import { vaultMessage } from "@tik-choco/mistvault";
import type { VaultController } from "@tik-choco/mistvault";
import { downloadBlob } from "../lib/receiptImage";
import { getLedgerVaults } from "../lib/vault";
import "@tik-choco/mistvault/ui.css";
import "../styles/settings.css";

// Read-only presence check for booksBackupPublisher's publish-state record —
// this view only reports "has a backup ever been published successfully",
// it never writes this key itself. Publishing only lists the file in tc-storage
// in this browser: it is no evidence that another place holds a copy or that
// one can be restored, so the backup tab always shows that part as unconfirmed.
const BACKUP_STATE_KEY = "tc-books:backup-publish-state-v1";

function hasPublishedBackup(): boolean {
  try {
    const raw = localStorage.getItem(BACKUP_STATE_KEY);
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return false;
    const record = parsed as Record<string, unknown>;
    return record.v === 1 && typeof record.signature === "string" && record.signature.length > 0;
  } catch {
    return false;
  }
}

function formatBookDate(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (iso === JOINED_BOOK_EPOCH || Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(locale);
}

// ----- Settings tabs -------------------------------------------------------
// Tab selection is remembered across visits (localStorage, parsed defensively
// — same pattern as llmSettings.ts).

type SettingsTabId = "books" | "ai" | "backup" | "onboarding";

const SETTINGS_TABS: Array<{ id: SettingsTabId; icon: typeof Plug }> = [
  { id: "books", icon: BookOpenText },
  { id: "ai", icon: Plug },
  { id: "backup", icon: Cloud },
  { id: "onboarding", icon: Sparkles },
];

const SETTINGS_TAB_ORDER: SettingsTabId[] = SETTINGS_TABS.map((tab) => tab.id);

const SETTINGS_TAB_STORAGE_KEY = "tc-books:settings-tab";

function loadSettingsTab(): SettingsTabId {
  try {
    const raw = localStorage.getItem(SETTINGS_TAB_STORAGE_KEY);
    if (raw && SETTINGS_TABS.some((tab) => tab.id === raw)) return raw as SettingsTabId;
    if (["llm", "ocr", "connection", "network", "tasks"].includes(raw ?? "")) return "ai";
  } catch {
    // localStorage unavailable (private mode, etc.) — fall back to default.
  }
  return "ai";
}

function saveSettingsTab(tab: SettingsTabId): void {
  try {
    localStorage.setItem(SETTINGS_TAB_STORAGE_KEY, tab);
  } catch {
    // Non-fatal — the tab just won't be remembered next visit.
  }
}

export function SettingsView({ vault, pendingVaultCode, onVaultLinkHandled }: {
  vault: VaultController;
  pendingVaultCode: string | null;
  onVaultLinkHandled: () => void;
}): JSX.Element {
  const appLocale = useLocale();
  const t = messages[appLocale];
  const copy = settingsMessages[appLocale];
  const tabLabels = {
    books: copy.books,
    ai: AI_MESSAGES[appLocale].aiSettings,
    backup: t.backup,
    onboarding: copy.onboarding,
  };
  const ledgers = getLedgerVaults();
  const scopeManager = ledgers.manager;
  const [, setScopeRevision] = useState(0);
  useEffect(() => {
    const update = () => setScopeRevision(revision => revision + 1);
    const unsubscribe = ledgers.subscribe(update);
    update();
    return unsubscribe;
  }, [ledgers]);
  const [activeTab, setActiveTabState] = useState<SettingsTabId>(() => pendingVaultCode ? "backup" : loadSettingsTab());
  useEffect(() => { if (pendingVaultCode) setActiveTabState("backup"); }, [pendingVaultCode]);
  function setActiveTab(tab: SettingsTabId): void {
    setActiveTabState(tab);
    saveSettingsTab(tab);
  }
  const enterDir = useEnterDirection(SETTINGS_TAB_ORDER, activeTab);

  // ----- 帳簿一覧 (他タブ/ヘッダーのBookSwitcherでの変更も subscribeBooks で反映) -----
  const [books, setBooks] = useState<Book[]>(() => loadBooks());
  const [activeBookId, setActiveBookId] = useState<string>(() => getActiveBookId());
  useEffect(
    () =>
      subscribeBooks(() => {
        setBooks(loadBooks());
        setActiveBookId(getActiveBookId());
      }),
    [],
  );

  const [creatingBook, setCreatingBook] = useState(false);
  const [newBookName, setNewBookName] = useState("");
  const [newBookKind, setNewBookKind] = useState<BookKind>("household");

  function submitCreateBook(e: Event) {
    e.preventDefault();
    const trimmed = newBookName.trim();
    if (!trimmed) return;
    const book = createBook(trimmed, newBookKind);
    setActiveBook(book.id);
    setNewBookName("");
    setNewBookKind("household");
    setCreatingBook(false);
  }

  const [editingBookId, setEditingBookId] = useState<string | null>(null);
  const [editingBookName, setEditingBookName] = useState("");

  function startRenameBook(book: Book) {
    setEditingBookId(book.id);
    setEditingBookName(book.name);
  }

  function cancelRenameBook() {
    setEditingBookId(null);
    setEditingBookName("");
  }

  function submitRenameBook(e: Event) {
    e.preventDefault();
    const trimmed = editingBookName.trim();
    if (!trimmed || !editingBookId) return;
    renameBook(editingBookId, trimmed);
    cancelRenameBook();
  }

  function handleChangeBookKind(book: Book, nextKind: BookKind) {
    if (nextKind === book.kind) return;
    const ok = confirm(
      copy.changeKind.replace(/\{name\}|\{kind\}/g, (token) => token === "{name}" ? book.name : copy[nextKind]),
    );
    if (!ok) {
      // selectはbook.kindを value とする制御コンポーネントだが、ブラウザは
      // change時点でDOMの表示値を先に書き換えているため、キャンセル時は
      // 明示的に再描画してbook.kindへ戻す。
      setBooks(loadBooks());
      return;
    }
    updateBookKind(book.id, nextKind);
  }

  function handleDeleteBook(book: Book) {
    if (books.length <= 1 || !ledgers.canRemove(book.roomId)) return;
    if (hasIssuedReceipts(book.id)) {
      alert(RECEIPT_MESSAGES[appLocale].bookLocked);
      return;
    }
    const ok = confirm(copy.deleteBook.replace("{name}", () => book.name));
    if (!ok) return;
    if (editingBookId === book.id) cancelRenameBook();
    deleteBook(book.id);
  }

  const [backupPublished, setBackupPublished] = useState(() => hasPublishedBackup());
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key === BACKUP_STATE_KEY) setBackupPublished(hasPublishedBackup());
    }
    window.addEventListener("storage", onStorage);
    // 同タブでの初回自動発行(起動5秒後)も拾えるよう、軽くポーリングもしておく。
    const timer = setInterval(() => setBackupPublished(hasPublishedBackup()), 3000);
    return () => {
      window.removeEventListener("storage", onStorage);
      clearInterval(timer);
    };
  }, []);

  // ----- JSON export / import (all books) -----
  const importInput = useRef<HTMLInputElement>(null);
  const [importOutcome, setImportOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  function exportJson() {
    downloadBlob(new Blob([JSON.stringify(loadMultiBookBundle(), null, 2)], { type: "application/json" }), "tc-books-backup.json");
  }

  const [exportError, setExportError] = useState<string | null>(null);

  async function handleExportArchive() {
    setExportError(null);
    const book = getActiveBook();
    const rt = RECEIPT_MESSAGES[appLocale];
    try {
      const events = loadReceiptEvents(book.id);
      const report = await verifyReceiptLog(events, { ...receiptLogEvidence(book.id), checkSeal });
      const { bytes, missing } = await exportReceipts(book, receiptStates(events), receivedStates(events), report);
      downloadBlob(new Blob([bytes], { type: "application/zip" }), `tc-books-${new Date().toISOString().slice(0, 10)}.zip`);
      if (missing.length) setExportError(fill(rt.exportMissing, { numbers: missing.join(", ") }));
    } catch (error) {
      console.warn("tc-books: failed to export the archive", error);
      setExportError(rt.exportFailed);
    }
  }

  async function handleImportFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!window.confirm(copy.importConfirm)) return;
      // ZIP は "PK" で始まる
      const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
      const archive = isZip ? await importReceiptArchive(bytes) : null;
      const r = archive ?? importMultiBookBundle(new TextDecoder().decode(bytes));
      const rt = RECEIPT_MESSAGES[appLocale];
      const extra = [
        ...(r.receiptEventsAdded ? [fill(rt.eventsAdded, { count: r.receiptEventsAdded })] : []),
        ...(archive ? [fill(rt.originalsRestored, { count: archive.originalsRestored })] : []),
        ...(archive?.unreadable ?? []).map(name => `⚠ ${name}`),
      ];
      setImportOutcome({
        ok: true,
        text: copy.importResult
          .replace("{created}", String(r.booksCreated))
          .replace("{merged}", String(r.booksMerged))
          .replace("{added}", String(r.entriesAdded))
          .replace("{updated}", String(r.entriesUpdated))
          .replace("{skipped}", String(r.entriesSkipped)) + extra.map(line => ` / ${line}`).join(""),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setImportOutcome({ ok: false, text: copy.importError.replace("{message}", () => message) });
    }
  }

  return (
    <div class="settings-view">
      <div class="settings-inner">
        <h1 class="settings-title">
          <SettingsIcon size={20} /> {t.settings}
        </h1>

        <label class="settings-field">
          <span>{t.language}</span>
          <select value={appLocale} onChange={(event) => setLocale(event.currentTarget.value)}>
            {Object.entries(LOCALE_OPTIONS).map(([value, label]) => (
              <option key={value} value={value} lang={value}>{label}</option>
            ))}
          </select>
        </label>

        <div class="settings-tabs" role="tablist" aria-label={copy.tabs}>
          {SETTINGS_TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`settings-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`settings-panel-${tab.id}`}
                class={`settings-tab${selected ? " settings-tab--active" : ""}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon size={15} /> {tabLabels[tab.id]}
              </button>
            );
          })}
        </div>

        <div key={activeTab} class={paneEnterClass(enterDir)}>
          {/* ----- 帳簿 ----- */}
          {activeTab === "books" ? (
            <section
              class="settings-section"
              role="tabpanel"
              id="settings-panel-books"
              aria-labelledby="settings-tab-books"
            >
              <div class="settings-heading-row">
                <h2 class="settings-heading">
                  <BookOpenText size={16} /> {copy.books}
                </h2>
                <button
                  type="button"
                  class="settings-btn settings-btn-ghost"
                  onClick={() => {
                    setCreatingBook((v) => !v);
                    setNewBookName("");
                    setNewBookKind("household");
                  }}
                >
                  {creatingBook ? <X size={15} /> : <Plus size={15} />}
                  {creatingBook ? t.close : copy.newBook}
                </button>
              </div>
              <p class="settings-hint">
                {copy.booksHint}
              </p>

              {creatingBook ? (
                <form class="settings-card" onSubmit={submitCreateBook}>
                  <label class="settings-field">
                    <span>{copy.bookName}</span>
                    <input
                      value={newBookName}
                      placeholder={copy.bookNameExample}
                      onInput={(e) => setNewBookName(e.currentTarget.value)}
                      autoFocus
                    />
                  </label>
                  <label class="settings-field">
                    <span>{copy.bookKind}</span>
                    <select value={newBookKind} onChange={(e) => setNewBookKind(e.currentTarget.value as BookKind)}>
                      {BOOK_KIND_ORDER.map((kind) => (
                        <option key={kind} value={kind}>
                          {copy[kind]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div style="display:flex;justify-content:flex-end;">
                    <button type="submit" class="settings-btn settings-btn-ghost" disabled={!newBookName.trim()}>
                      <Plus size={15} /> {copy.createAndSwitch}
                    </button>
                  </div>
                </form>
              ) : null}

              <div class="settings-card-list">
                {books.map((book) => (
                  <div key={book.id} class="settings-card">
                    {editingBookId === book.id ? (
                      <form class="settings-card-head" onSubmit={submitRenameBook}>
                        <input
                          class="settings-card-label"
                          value={editingBookName}
                          onInput={(e) => setEditingBookName(e.currentTarget.value)}
                          autoFocus
                        />
                        <button
                          type="submit"
                          class="settings-icon-btn"
                          title={t.save}
                          aria-label={t.save}
                          disabled={!editingBookName.trim()}
                        >
                          <Check size={14} />
                        </button>
                        <button
                          type="button"
                          class="settings-icon-btn"
                          title={t.cancel}
                          aria-label={t.cancel}
                          onClick={cancelRenameBook}
                        >
                          <X size={14} />
                        </button>
                      </form>
                    ) : (
                      <div class="settings-card-head">
                        <span class="settings-card-label">{book.name}</span>
                        {book.id === activeBookId ? <span class="settings-badge">{copy.active}</span> : null}
                        <button
                          type="button"
                          class="settings-icon-btn"
                          title={copy.rename}
                          aria-label={copy.rename}
                          onClick={() => startRenameBook(book)}
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          class="settings-icon-btn"
                          title={books.length <= 1 ? copy.lastBook : t.delete}
                          aria-label={t.delete}
                          disabled={books.length <= 1 || !ledgers.canRemove(book.roomId)}
                          aria-describedby={!ledgers.canRemove(book.roomId) ? `restore-${book.id}` : undefined}
                          onClick={() => handleDeleteBook(book)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    )}
                    <div class="settings-field-hint settings-book-kind-row">
                      <span>{copy.bookKind}</span>
                      <select
                        class="settings-book-kind-select"
                        value={book.kind}
                        onChange={(e) => handleChangeBookKind(book, e.currentTarget.value as BookKind)}
                      >
                        {BOOK_KIND_ORDER.map((kind) => (
                          <option key={kind} value={kind}>
                            {copy[kind]}
                          </option>
                        ))}
                      </select>
                      <span>{copy.createdAt.replace("{date}", formatBookDate(book.createdAt, appLocale))}</span>
                    </div>
                    <LedgerSharing key={book.roomId} book={book} locale={appLocale} vault={scopeManager.get(book.roomId)}
                      canRemove={ledgers.canRemove(book.roomId)} stopping={ledgers.isStoppingSharing(book.roomId)} />
                  </div>
                ))}
                {books.length === 0 ? <p class="settings-empty">{copy.noBooks}</p> : null}
              </div>
              <JoinLedgerForm locale={appLocale} />
            </section>
          ) : null}

          {activeTab === "ai" ? (
            <div role="tabpanel" id="settings-panel-ai" aria-labelledby="settings-tab-ai">
              <BooksAiSettings />
              <BooksMcpSettings />
            </div>
          ) : null}

          {/* ----- バックアップ ----- */}
          {activeTab === "backup" ? (
            <section
              class="settings-section"
              role="tabpanel"
              id="settings-panel-backup"
              aria-labelledby="settings-tab-backup"
            >
              <h2 class="settings-heading">
                <Cloud size={16} /> {t.backup}
              </h2>
              <p class="settings-hint">{copy.backupHint}</p>
              <div class="settings-card" data-testid="backup-local">
                <h3 class="settings-backup-title">{copy.backupLocal}</h3>
                <p class="settings-backup-state" role="status">
                  {backupPublished ? copy.backupPublished : copy.backupPending}
                </p>
                <p class="settings-hint">{copy.backupLocalHint}</p>
              </div>
              <div class="settings-card settings-card--attention" data-testid="backup-elsewhere">
                <h3 class="settings-backup-title">{copy.backupElsewhere}</h3>
                <p class="settings-backup-state">{copy.backupUnverified}</p>
                <p class="settings-hint">{copy.backupElsewhereHint}</p>
                <div class="settings-backup-actions">
                  <button type="button" class="settings-btn settings-btn-ghost" onClick={exportJson}>
                    <Download size={15} /> {copy.exportJson}
                  </button>
                  <button type="button" class="settings-btn settings-btn-ghost" onClick={handleExportArchive} title={RECEIPT_MESSAGES[appLocale].exportAllHelp}>
                    <Download size={15} /> {RECEIPT_MESSAGES[appLocale].exportAll}
                  </button>
                </div>
                <p class="settings-hint">
                  {copy.backupFilesHint.replace("{name}", () => books.find((book) => book.id === activeBookId)?.name ?? "")}
                </p>
                {exportError ? <p class="settings-hint" role="alert">{exportError}</p> : null}
              </div>
              <div class="settings-vault">
                {pendingVaultCode && (
                  <div class="settings-vault-confirm" role="group" aria-label={vaultMessage(appLocale, "confirm")}>
                    <p>{vaultMessage(appLocale, "confirmation")}</p>
                    <div class="mv-row">
                      <button type="button" class="settings-btn settings-btn-ghost" onClick={() => {
                        if (vault.importCode(pendingVaultCode)) onVaultLinkHandled();
                      }}>{vaultMessage(appLocale, "confirm")}</button>
                      <button type="button" class="settings-btn settings-btn-ghost" onClick={onVaultLinkHandled}>{vaultMessage(appLocale, "cancel")}</button>
                    </div>
                  </div>
                )}
                <VaultPanel controller={vault} locale={appLocale} appName="TC Books" extraRooms={scopeManager.rooms()} />
              </div>

              <h2 class="settings-heading">
                <Upload size={16} /> {copy.data}
              </h2>
              <p class="settings-hint">{copy.dataHint}</p>
              <div class="settings-heading-row">
                <button type="button" class="settings-btn settings-btn-ghost" onClick={() => importInput.current?.click()}>
                  <Upload size={15} /> {copy.importJson}
                </button>
                <input
                  ref={importInput}
                  type="file"
                  accept="application/json,.json,application/zip,.zip"
                  hidden
                  data-testid="import-json-input"
                  onChange={handleImportFile}
                />
              </div>
              {importOutcome ? (
                <p class="settings-hint" role={importOutcome.ok ? "status" : "alert"}>{importOutcome.text}</p>
              ) : null}
            </section>
          ) : null}

          {/* ----- はじめに ----- */}
          {activeTab === "onboarding" ? (
            <section
              class="settings-section"
              role="tabpanel"
              id="settings-panel-onboarding"
              aria-labelledby="settings-tab-onboarding"
            >
              <h2 class="settings-heading">
                <Sparkles size={16} /> {copy.onboarding}
              </h2>
              <p class="settings-hint">{copy.onboardingHint}</p>
              <button type="button" class="settings-btn settings-btn-ghost" onClick={requestOnboarding}>
                <Sparkles size={15} /> {copy.showGuide}
              </button>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
