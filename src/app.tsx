import { useEffect, useRef, useState } from "preact/hooks";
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
import { vault } from "./lib/vault";

import { useLocale } from "./lib/locale";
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
  const dir = useEnterDirection(TAB_ORDER, tab);
  const mainRef = useRef<HTMLElement>(null);

  // Switching tabs should not carry over the previous tab's scroll offset.
  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [tab]);

  useEffect(
    () =>
      onHashChange(() => {
        const code = consumeDeviceLink();
        if (code) {
          setPendingVaultCode(code);
          setTab("settings");
          return;
        }
        const tab = readHash().tab;
        if (tab) setTab(tab);
      }),
    [],
  );

  function selectTab(next: MainTab) {
    setTab(next);
    writeHash(next);
  }

  // First-run wizard: shown once on a fresh install, and re-openable from the
  // settings screen. Closing it (any path) marks onboarding done.
  const [showOnboarding, setShowOnboarding] = useState(() => shouldShowOnboarding());
  useEffect(() => subscribeOnboardingRequests(() => setShowOnboarding(true)), []);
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
            title={theme === "light" ? "ダークテーマに切り替え" : "ライトテーマに切り替え"}
          >
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
        </div>
      </header>
      <main class="app-main" ref={mainRef} aria-labelledby={`app-tab-${tab}`}>
        {/* key={tab} remounts the wrapper on every switch, restarting the enter animation */}
        <div key={tab} class={paneEnterClass(dir)} style={{ height: "100%" }}>
          {tab === "home" && <HomeView />}
          {tab === "journal" && <JournalView />}
          {tab === "ledger" && <LedgerView />}
          {tab === "reports" && <ReportsView />}
          {tab === "receipts" && <ReceiptsView />}
          {tab === "settings" && <SettingsView pendingVaultCode={pendingVaultCode} onVaultLinkHandled={() => setPendingVaultCode(null)} vault={vault} />}
        </div>
      </main>
      {showOnboarding && <Onboarding onClose={closeOnboarding} />}
    </div>
  );
}
