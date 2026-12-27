import { expect, it } from "vitest";
import type { BookKind } from "../types";
import { standardAccountsFor } from "./accounts";
import { ENTRY_ISSUE_MESSAGES } from "./entryIssues";
import { AI_MESSAGES } from "./llmMessages";
import { resolveLocale, settingsMessages } from "./locale";
import { accountLabels, messages } from "./messages";
import { booksMcpLabels } from "../components/BooksMcpSettings";
import { quickEntryMessages } from "../views/quickEntryValidation";

it.each([
  ["ja", "en-US", "ja"],
  ["en", "ja-JP", "en"],
  ["zh-CN", undefined, "zh-CN"],
  ["fr", "ja-JP", "ja"],
  ["toString", "zh-Hant-TW", "zh-CN"],
  [null, "ZH-cn", "zh-CN"],
  [null, "fr-FR", "en"],
  [null, "en-US", "en"],
  [null, "", "ja"],
  [null, undefined, "ja"],
])("resolves saved language %s and browser language %s to %s", (saved, browser, expected) => {
  expect(resolveLocale(saved, browser)).toBe(expected);
});

it.each([
  ["messages", messages],
  ["Settings messages", settingsMessages],
  ["quick entry messages", quickEntryMessages],
  ["AI messages", AI_MESSAGES],
  ["entry issue messages", ENTRY_ISSUE_MESSAGES],
  ["Books MCP settings labels", booksMcpLabels],
])("%s have the same keys in ja, en and zh-CN", (_name, dictionary) => {
  const japaneseKeys = Object.keys(dictionary.ja).sort();
  for (const locale of ["en", "zh-CN"] as const) {
    const keys = Object.keys(dictionary[locale]).sort();
    expect(
      { missing: japaneseKeys.filter((key) => !keys.includes(key)), extra: keys.filter((key) => !japaneseKeys.includes(key)) },
      `${locale} keys differ from ja`,
    ).toEqual({ missing: [], extra: [] });
  }
});

it.each<BookKind>(["household", "circle", "business"])("has en and zh-CN names for every built-in %s account", (kind) => {
  const missing = standardAccountsFor(kind)
    .filter((account) => !accountLabels[account.id]?.en || !accountLabels[account.id]?.["zh-CN"])
    .map((account) => account.id);
  expect(missing).toEqual([]);
});
