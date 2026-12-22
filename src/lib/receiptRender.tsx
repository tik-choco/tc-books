import { render } from "preact";
import { ReceiptPrintable } from "../components/ReceiptPrintable";
import { receiptSheetToImage } from "./receiptImage";
import type { RenderReceipt } from "./receipts";
import "../styles/receipts.css";

/** 領収書を画面に出さずに画像にする */
export const renderReceipt: RenderReceipt = async (receipt, url) => {
  const root = document.createElement("div");
  render(<ReceiptPrintable receipt={receipt} url={url} />, root);
  try {
    return await receiptSheetToImage(root.querySelector<HTMLElement>(".receipt-print-sheet")!);
  } finally { render(null, root); }
};
