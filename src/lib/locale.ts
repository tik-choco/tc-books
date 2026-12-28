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
  backupHint: "TC Storageへの発行と、別の場所への保管は別のものです。端末の故障や買い替えに備えるには、別の場所にも控えが必要です。",
  backupLocal: "この端末のTC Storage",
  backupPublished: "発行済み",
  backupPending: "未発行（起動後しばらくすると自動で発行されます）",
  backupLocalHint: "暗号化した控えを、同じブラウザのTC Storageの一覧に自動で発行します。一覧にあっても、中身を取り出して復元できるとは限りません。",
  backupElsewhere: "別の場所への保管と復元",
  backupUnverified: "未確認",
  backupElsewhereHint: "別の端末や保管先に控えがあり、そこから復元できるかどうかを、TC Booksは確認できません。確認できていない間は、ファイルを書き出して、USBメモリや別の端末などに保管してください。",
  backupFilesHint: "JSONは全帳簿の記録で、領収書の原本や受け取った書類は含みません。ZIPは選択中の帳簿「{name}」と書類をまとめたものです。どちらも暗号化されないため、保管場所に注意してください。",
  data: "控えの読み込み",
  dataHint: "書き出したJSONまたはZIPを読み込みます。読み込みは追加と更新のみで、既存の仕訳や科目は削除されません。JSONはコマンドラインの tc-books でも使えます。",
  exportJson: "JSONを書き出す",
  importJson: "JSON / ZIPを読み込む",
  importConfirm: "選択したファイルを読み込みますか?\n新しい仕訳・科目の追加と、より新しい内容への更新のみ行われ、既存のデータは削除されません。",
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
    backupHint: "Publishing to TC Storage is not the same as keeping a copy somewhere else. To be ready for a lost, broken or replaced device, you also need a copy elsewhere.",
    backupLocal: "TC Storage on this device",
    backupPublished: "Published",
    backupPending: "Not published yet. This runs automatically shortly after startup.",
    backupLocalHint: "An encrypted copy is published automatically to the TC Storage list in this same browser. Being listed does not mean its contents can be retrieved and restored.",
    backupElsewhere: "Copy and restore from another place",
    backupUnverified: "Not confirmed",
    backupElsewhereHint: "TC Books cannot confirm that another device or storage provider holds a copy you can restore. Until you have confirmed this yourself, export a file and keep it on a USB drive, another device or similar.",
    backupFilesHint: "JSON contains the records of all ledgers, without receipt originals or received documents. ZIP contains the active ledger “{name}” with its documents. Neither file is encrypted, so take care where you keep them.",
    data: "Import a copy",
    dataHint: "Import an exported JSON or ZIP file. Importing only adds or updates; existing entries and accounts are never deleted. JSON files can also be used with the tc-books command line.",
    exportJson: "Export JSON",
    importJson: "Import JSON / ZIP",
    importConfirm: "Import the selected file?\nIt only adds new entries and accounts and updates ones with newer content; existing data is never deleted.",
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
    backupHint: "发布到 TC Storage 与在其他位置保存副本是两回事。为应对设备故障或更换，还需要在其他位置保存副本。",
    backupLocal: "此设备上的 TC Storage",
    backupPublished: "已发布",
    backupPending: "尚未发布（应用启动后不久将自动发布）",
    backupLocalHint: "加密副本会自动发布到同一浏览器中的 TC Storage 列表。列表中有该文件，并不代表一定能取出内容并恢复。",
    backupElsewhere: "在其他位置保存与恢复",
    backupUnverified: "未确认",
    backupElsewhereHint: "TC Books 无法确认其他设备或存储位置是否有可恢复的副本。在你自行确认之前，请导出文件，并保存到 U 盘或其他设备等位置。",
    backupFilesHint: "JSON 包含所有账簿的记录，但不含收据原件和收到的凭证。ZIP 包含当前账簿“{name}”及其凭证。两种文件均未加密，请注意保管。",
    data: "导入副本",
    dataHint: "导入已导出的 JSON 或 ZIP 文件。导入只会新增或更新，不会删除现有的分录和科目。JSON 文件也可用于命令行工具 tc-books。",
    exportJson: "导出 JSON",
    importJson: "导入 JSON / ZIP",
    importConfirm: "要导入所选的文件吗？\n只会新增分录和科目，并更新为较新的内容，现有数据不会被删除。",
    importResult: "导入完成：账簿 新建 {created} 本、合并 {merged} 本 / 分录 新增 {added} 条、更新 {updated} 条、跳过 {skipped} 条",
    importError: "无法导入：{message}",
    onboarding: "入门",
    onboardingHint: "重新打开首次使用时显示的设置指南。",
    showGuide: "显示设置指南",
  },
};
