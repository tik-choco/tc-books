import { expect, it } from "vitest";
import { AI_MESSAGES } from "./llmMessages";
import { resolveLocale } from "./locale";
import { messages } from "./messages";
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

it.each([messages, quickEntryMessages, AI_MESSAGES])("has the same message keys across the display languages", (dictionary) => {
  const japaneseKeys = Object.keys(dictionary.ja).sort();
  for (const locale of ["en", "zh-CN"] as const) {
    expect(Object.keys(dictionary[locale]).sort()).toEqual(japaneseKeys);
  }
});
