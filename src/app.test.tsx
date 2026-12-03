import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { App } from "./app";
import { setLocale } from "./lib/locale";
import { markOnboardingDone } from "./lib/onboarding";

vi.mock("@tik-choco/mistai/preact", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistai/preact")>(),
  useRoomProviders: vi.fn(),
}));

it("updates all main navigation labels when the display language changes", () => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  document.body.append(root);

  try {
    markOnboardingDone();
    setLocale("ja");
    act(() => render(<App />, root));
    const labels = () => Array.from(root.querySelectorAll("nav button"), (button) => button.textContent);
    expect(labels()).toEqual(["家計簿", "仕訳帳", "元帳", "レポート", "領収書", "設定"]);

    act(() => setLocale("en"));
    expect(labels()).toEqual(["Household Book", "Journal", "Ledger", "Reports", "Receipts", "Settings"]);

    act(() => setLocale("zh-CN"));
    expect(labels()).toEqual(["家庭账簿", "日记账", "总账", "报表", "收据", "设置"]);
  } finally {
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    document.documentElement.lang = previousLang;
  }
});
