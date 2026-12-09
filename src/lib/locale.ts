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

const jaSettings = {
  tabs: "設定タブ",
  books: "帳簿",
  booksHint: "帳簿ごとに仕訳・勘定科目が独立して管理されます。ヘッダーの帳簿名からいつでも切り替えられます。",
  newBook: "新しい帳簿を作成",
  bookName: "帳簿名",
  bookNameExample: "例: 〇〇サークル",
  bookKind: "種別",
  household: "家庭用",
  circle: "サークル用",
  business: "会社・事業用",
  createAndSwitch: "作成して切り替え",
  active: "使用中",
  rename: "名前を変更",
  lastBook: "最後の1冊は削除できません",
  createdAt: "作成日: {date}",
  noBooks: "帳簿がありません。",
  changeKind: "帳簿「{name}」の種別を「{kind}」に変更しますか?\nクイック入力などの科目候補が新しい種別のものに変わります。過去の仕訳はそのまま残ります。",
  deleteBook: "帳簿「{name}」を削除しますか?\nこの帳簿の仕訳・勘定科目もすべて削除され、元に戻せません。",
  backupHint: "tc-storageへ自動バックアップ（暗号化）が有効です。仕訳や科目を変更すると自動的に反映されます。",
  backupPublished: "最終発行: 済み",
  backupPending: "最終発行: 未発行（起動後しばらくすると自動で発行されます）",
  data: "データ",
  dataHint: "全帳簿をJSONファイルで書き出し・読み込みできます。読み込みは追加と更新のみで、既存の仕訳や科目は削除されません。このファイルはコマンドラインの tc-books でも使えます。",
  exportJson: "JSONを書き出す",
  importJson: "JSONを読み込む",
  importConfirm: "選択したJSONファイルを読み込みますか?\n新しい仕訳・科目の追加と、より新しい内容への更新のみ行われ、既存のデータは削除されません。",
  importResult: "読み込み完了: 帳簿 新規{created}件・統合{merged}件 / 仕訳 追加{added}件・更新{updated}件・スキップ{skipped}件",
  importError: "読み込めませんでした: {message}",
  onboarding: "はじめに",
  onboardingHint: "初回起動時のセットアップガイドをもう一度表示できます。",
  showGuide: "セットアップガイドを表示",
};

export const settingsMessages: Record<Locale, Record<keyof typeof jaSettings, string>> = {
  ja: jaSettings,
  en: {
    tabs: "Settings tabs",
    books: "Ledgers",
    booksHint: "Each ledger has its own journal entries and accounts. Select the ledger name in the header to switch ledgers.",
    newBook: "Create a ledger",
    bookName: "Ledger name",
    bookNameExample: "e.g. Photography Club",
    bookKind: "Type",
    household: "Household",
    circle: "Club",
    business: "Business",
    createAndSwitch: "Create and switch",
    active: "Active",
    rename: "Rename",
    lastBook: "You can't delete the last ledger",
    createdAt: "Created: {date}",
    noBooks: "No ledgers yet.",
    changeKind: "Change the type of “{name}” to “{kind}”?\nQuick Entry and other features will suggest accounts for the new type. Existing journal entries will stay as they are.",
    deleteBook: "Delete “{name}”?\nThis permanently deletes all journal entries and accounts in this ledger.",
    backupHint: "Automatic encrypted backup to tc-storage is on. Changes to journal entries and accounts are backed up automatically.",
    backupPublished: "Backup published",
    backupPending: "Waiting for the first backup. It will run automatically shortly after startup.",
    data: "Data",
    dataHint: "Export all ledgers to a JSON file, or import one. Importing only adds or updates; existing entries and accounts are never deleted. The file can also be used with the tc-books command line.",
    exportJson: "Export JSON",
    importJson: "Import JSON",
    importConfirm: "Import the selected JSON file?\nIt only adds new entries and accounts and updates ones with newer content; existing data is never deleted.",
    importResult: "Import complete: ledgers {created} created, {merged} merged / entries {added} added, {updated} updated, {skipped} skipped",
    importError: "Could not import: {message}",
    onboarding: "Getting started",
    onboardingHint: "Reopen the setup guide you saw when you first opened the app.",
    showGuide: "Show setup guide",
  },
  "zh-CN": {
    tabs: "设置选项卡",
    books: "账簿",
    booksHint: "每个账簿独立管理分录和会计科目。点击页面顶部的账簿名称即可切换。",
    newBook: "创建新账簿",
    bookName: "账簿名称",
    bookNameExample: "例如：摄影社",
    bookKind: "类型",
    household: "家庭",
    circle: "社团",
    business: "企业",
    createAndSwitch: "创建并切换",
    active: "使用中",
    rename: "重命名",
    lastBook: "无法删除最后一个账簿",
    createdAt: "创建日期：{date}",
    noBooks: "暂无账簿。",
    changeKind: "要将账簿“{name}”的类型更改为“{kind}”吗？\n快速录入等功能将推荐适用于新类型的科目。已有分录会保留。",
    deleteBook: "要删除账簿“{name}”吗？\n此账簿中的所有分录和会计科目将被永久删除。",
    backupHint: "已开启向 tc-storage 自动加密备份。分录和会计科目的变更会自动备份。",
    backupPublished: "备份已发布",
    backupPending: "正在等待首次备份。应用启动后不久将自动备份。",
    data: "数据",
    dataHint: "可将所有账簿导出为 JSON 文件，或从 JSON 文件导入。导入只会新增或更新，不会删除现有的分录和科目。该文件也可用于命令行工具 tc-books。",
    exportJson: "导出 JSON",
    importJson: "导入 JSON",
    importConfirm: "要导入所选的 JSON 文件吗？\n只会新增分录和科目，并更新为较新的内容，现有数据不会被删除。",
    importResult: "导入完成：账簿 新建 {created} 本、合并 {merged} 本 / 分录 新增 {added} 条、更新 {updated} 条、跳过 {skipped} 条",
    importError: "无法导入：{message}",
    onboarding: "入门",
    onboardingHint: "重新打开首次使用时显示的设置指南。",
    showGuide: "显示设置指南",
  },
};
