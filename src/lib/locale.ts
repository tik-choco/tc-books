import { useEffect, useState } from "preact/hooks";

export const LOCALE_OPTIONS = {
  ja: "日本語",
  en: "English",
  "zh-CN": "简体中文",
} as const;

export type Locale = keyof typeof LOCALE_OPTIONS;

const STORAGE_KEY = "tc-books:locale";
const CHANGE_EVENT = "tc-books:locale-change";
let temporaryLocale: Locale | undefined;

function isLocale(value: string | null | undefined): value is Locale {
  return typeof value === "string" && Object.hasOwn(LOCALE_OPTIONS, value);
}

export function resolveLocale(saved?: string | null, browserLanguage?: string): Locale {
  if (isLocale(saved)) return saved;
  const language = browserLanguage?.trim().toLowerCase();
  if (!language || language.startsWith("ja")) return "ja";
  return language.startsWith("zh") ? "zh-CN" : "en";
}

export function getLocale(): Locale {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable.
  }
  return resolveLocale(temporaryLocale ?? saved, globalThis.navigator?.language);
}

export function setLocale(value: string): void {
  if (!isLocale(value)) return;
  try {
    localStorage.setItem(STORAGE_KEY, value);
    temporaryLocale = undefined;
  } catch {
    temporaryLocale = value;
  }
  document.documentElement.lang = value;
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useLocale(): Locale {
  const [locale, updateLocale] = useState(getLocale);
  useEffect(() => {
    const update = () => updateLocale(getLocale());
    window.addEventListener(CHANGE_EVENT, update);
    update();
    return () => window.removeEventListener(CHANGE_EVENT, update);
  }, []);
  return locale;
}
