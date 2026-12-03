import type { getAiLocale } from "../lib/llmMessages";

export type QuickField = "amount" | "category" | "method" | "date";

export function parseQuickAmount(input: string): number | null {
  const normalized = input.trim()
    .replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
    .replace(/，/g, ",");
  if (!/^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(normalized)) return null;

  const amount = Number(normalized.replace(/,/g, ""));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

type MessageKey = Exclude<QuickField, "method"> | "payment" | "deposit";

export const quickEntryMessages: Record<ReturnType<typeof getAiLocale>, Record<MessageKey, string>> = {
  ja: {
    amount: "金額は1円以上の整数で入力してください（例：1200、1,200）。",
    category: "カテゴリを選択してください。候補がない場合は、帳簿の種類を確認してください。",
    payment: "支払い方法を選択してください。候補がない場合は、帳簿の種類を確認してください。",
    deposit: "受取先を選択してください。候補がない場合は、帳簿の種類を確認してください。",
    date: "記録する日付を入力してください。",
  },
  en: {
    amount: "Enter a whole amount of at least 1 yen (for example, 1200 or 1,200).",
    category: "Select a category. If none are available, check the book type.",
    payment: "Select a payment method. If none are available, check the book type.",
    deposit: "Select an account to receive the income. If none are available, check the book type.",
    date: "Enter the date for this entry.",
  },
  "zh-CN": {
    amount: "请输入至少 1 日元的整数金额（例如 1200 或 1,200）。",
    category: "请选择类别。如果没有可选项，请检查账簿类型。",
    payment: "请选择付款方式。如果没有可选项，请检查账簿类型。",
    deposit: "请选择收款账户。如果没有可选项，请检查账簿类型。",
    date: "请输入这笔记录的日期。",
  },
  "zh-TW": {
    amount: "請輸入至少 1 日圓的整數金額（例如 1200 或 1,200）。",
    category: "請選擇類別。如果沒有可選項目，請檢查帳簿類型。",
    payment: "請選擇付款方式。如果沒有可選項目，請檢查帳簿類型。",
    deposit: "請選擇收款帳戶。如果沒有可選項目，請檢查帳簿類型。",
    date: "請輸入這筆記錄的日期。",
  },
};
