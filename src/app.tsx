import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import "@tik-choco/mistai/ui.css";
import {
  BookOpenText,
  ChartColumnBig,
  House,
  Moon,
  NotebookPen,
  NotebookText,
  ReceiptJapaneseYen,
  Settings,
  Sun,
} from "lucide-preact";
import type { MainTab } from "./types";
import { onHashChange, readHash, writeHash } from "./lib/hashRoute";
import { useTheme } from "./hooks/useTheme";
import { paneEnterClass, useEnterDirection } from "./hooks/useEnterDirection";
import { HomeView } from "./views/HomeView";
import { JournalView } from "./views/JournalView";
import { LedgerView } from "./views/LedgerView";
import { ReportsView } from "./views/ReportsView";
import { ReceiptsView } from "./views/ReceiptsView";
import { SettingsView } from "./views/SettingsView";
import { BookSwitcher } from "./components/BookSwitcher";
import { Onboarding } from "./components/Onboarding";
import { markOnboardingDone, shouldShowOnboarding, subscribeOnboardingRequests } from "./lib/onboarding";
import { useLlmConfig, useRoomProviders } from "@tik-choco/mistai/preact";
import { loadLocalSettings, subscribeLocalSettings } from "./lib/llmSettings";
import { rooms } from "./lib/network";
import { consumeDeviceLink } from "./lib/vault/link";
import { getLedgerVaults, vault } from "./lib/vault";
import { startLedgerSync } from "./lib/ledgerNetwork";
import { migrateReceiptImages } from "./lib/store";
import { LEDGER_MESSAGES } from "./lib/ledgerMessages";
import { revokedBookRooms } from "./lib/vault/indexMetadata";

import { getLocale, useLocale } from "./lib/locale";
import { translate } from "./lib/messages";

const TABS: { id: MainTab; icon: typeof House }[] = [
  { id: "home", icon: House },
  { id: "journal", icon: NotebookPen },
  { id: "ledger", icon: BookOpenText },
  { id: "reports", icon: ChartColumnBig },
  { id: "receipts", icon: ReceiptJapaneseYen },
  { id: "settings", icon: Settings },
];

const TAB_ORDER = TABS.map((t) => t.id);

export function App({ initialVaultCode = null }: { initialVaultCode?: string | null }) {
  const locale = useLocale();
  const { theme, toggleTheme } = useTheme();
  const [pendingVaultCode, setPendingVaultCode] = useState(initialVaultCode);
  const [tab, setTab] = useState<MainTab>(() => initialVaultCode ? "settings" : readHash().tab ?? "home");
  const [journalEntryId, setJournalEntryId] = useState<string>();
  const dir = useEnterDirection(TAB_ORDER, tab);
  const mainRef = useRef<HTMLElement>(null);
  const ledgerVaults = getLedgerVaults();
  const [verifyCode, setVerifyCode] = useState(() => readHash().verify);
  const [inviteError, setInviteError] = useState(false);

  // Switching tabs should not carry over the previous tab's scroll offset.
  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [tab]);

  useEffect(() => {
    const stopVaults = ledgerVaults.start();
    void migrateReceiptImages().then(counts => {
      if (counts.verified !== counts.total) console.warn("Receipt image migration incomplete", counts);
    }).catch(error => console.warn("Receipt image migration failed", error));
    const stopSync = startLedgerSync();
    return () => { stopVaults(); stopSync(); };
  }, [ledgerVaults]);

  useEffect(() => {
    function followHash(initial = false) {
      setJournalEntryId(undefined);
      const code = consumeDeviceLink();
      const { tab, book, vaultSetting, verify } = readHash();
      setVerifyCode(verify);
      const messages = LEDGER_MESSAGES[getLocale()];
      setInviteError(Boolean(book && revokedBookRooms().has(book)));
      if (book && ledgerVaults.join(book, messages.joinedName, vaultSetting)) {
        const target = code || (initial && initialVaultCode) ? "settings" : "home";
        writeHash(target);
        setTab(target);
      } else if (tab && !(initial && initialVaultCode)) setTab(tab);
      if (code) {
        setPendingVaultCode(code);
        setTab("settings");
      }
    }
    followHash(true);
    return onHashChange(() => followHash());
  }, [initialVaultCode, ledgerVaults]);

  function selectTab(next: MainTab, entryId?: string) {
    setJournalEntryId(entryId);
    setInviteError(false);
    setVerifyCode(undefined);
    setTab(next);
    writeHash(next);
  }

  // First-run wizard: shown once on a fresh install, and re-openable from the
  // settings screen. Closing it (any path) marks onboarding done.
  const [showOnboarding, setShowOnboarding] = useState(() => shouldShowOnboarding());
  useEffect(() => subscribeOnboardingRequests(() => setShowOnboarding(true)), []);
  const [focusExpense, setFocusExpense] = useState(false);
  const clearExpenseFocus = useCallback(() => setFocusExpense(false), []);
  const { config } = useLlmConfig();
  const [llmLocal, setLlmLocal] = useState(loadLocalSettings);
  useEffect(() => subscribeLocalSettings(() => setLlmLocal(loadLocalSettings())), []);
  // Keep providing and referenced room consumers alive outside the settings view.
  useRoomProviders({
    config, consumers: rooms, roomProvide: llmLocal.roomProvide,
    taskRefs: Object.values(llmLocal.tasks).map(task => task.ref),
    reasoningEffort: llmLocal.tasks.default.reasoningEffort,
    settingsOpen: tab === "settings" || showOnboarding,
  });

  function closeOnboarding() {
    markOnboardingDone();
    setShowOnboarding(false);
  }

  function recordFirstExpense() {
    closeOnboarding();
    selectTab("home");
    setFocusExpense(true);
  }

  return (
    <div class="app-shell">
      <header class="app-header" lang={locale}>
        <div class="app-header-brand">
          <NotebookText size={20} />
          TC Books
        </div>
        <BookSwitcher />
        <nav class="app-tabs">
          {TABS.map(({ id, icon: Icon }) => (
            <button
              key={id}
              id={`app-tab-${id}`}
              aria-label={translate(locale, id)}
              aria-current={tab === id ? "page" : undefined}
              class={`app-tab${tab === id ? " app-tab-active" : ""}`}
              onClick={() => selectTab(id)}
            >
              <Icon size={16} />
              <span>{translate(locale, id)}</span>
            </button>
          ))}
        </nav>
        <div class="app-header-links">
          <button
            class="theme-toggle"
            onClick={toggleTheme}
            title={translate(locale, theme === "light" ? "switchToDarkTheme" : "switchToLightTheme")}
          >
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
        </div>
      </header>
      <main class="app-main" ref={mainRef} aria-labelledby={`app-tab-${tab}`}>
        {inviteError && <p role="alert">{LEDGER_MESSAGES[locale].revoked}</p>}
        {/* key={tab} remounts the wrapper on every switch, restarting the enter animation */}
        <div key={tab} class={paneEnterClass(dir)} style={{ height: "100%" }}>
          {tab === "home" && <HomeView focusExpense={focusExpense} onExpenseFocused={clearExpenseFocus} onViewEntry={(id) => selectTab("journal", id)} />}
          {tab === "journal" && <JournalView focusEntryId={journalEntryId} />}
          {tab === "ledger" && <LedgerView />}
          {tab === "reports" && <ReportsView />}
          {tab === "receipts" && <ReceiptsView verifyCode={verifyCode} onVerifyClosed={() => { if (verifyCode !== undefined) selectTab("receipts"); }} />}
          {tab === "settings" && <SettingsView pendingVaultCode={pendingVaultCode} onVaultLinkHandled={() => setPendingVaultCode(null)} vault={vault} />}
        </div>
      </main>
      {showOnboarding && verifyCode === undefined && <Onboarding onClose={closeOnboarding} onRecordExpense={recordFirstExpense} />}
    </div>
  );
}
