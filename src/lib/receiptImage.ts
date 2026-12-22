// 発行済み領収書をPNG画像として保存する機能。html2canvas等のnpm依存を追加せず、
// ブラウザ標準のSVG <foreignObject> にDOMをそのまま埋め込んでラスタライズする手法を使う
// （sheetをクローン→XHTML直列化→SVG化→Imageとして読み込み→canvasへdrawImage→toBlob）。
// RECEIPT_SHEET_CSS は receipts.css の .receipt-print-sheet / .rps-* 規則の逐語コピーなので、
// receipts.css側のsheetレイアウトを変更したら同じ変更内でこちらも必ず追随させること。

import type { ReceiptDocument } from "./receiptLog";

// 画像の中にはページ共通の規則 (index.css) が届かないので、box-sizing も自分で指定する。
export const RECEIPT_SHEET_CSS = `
.receipt-print-sheet,
.receipt-print-sheet * {
  box-sizing: border-box;
}

.receipt-print-sheet {
  width: 640px;
  max-width: none;
  margin: 0;
  padding: 40px 44px;
  background: #ffffff;
  color: #171717;
  border: 1px solid #d0d0d0;
  border-radius: 4px;
  font-family: "Yu Mincho", "YuMincho", "Hiragino Mincho ProN", serif;
}

.rps-head {
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 28px;
}

.rps-title {
  margin: 0;
  font-size: 1.8rem;
  font-weight: 700;
  letter-spacing: 0.3em;
  color: #171717;
}

.rps-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  font-size: 0.82rem;
  color: #444444;
  white-space: nowrap;
}

.rps-payer {
  overflow-wrap: anywhere;
  padding-bottom: 8px;
  margin-bottom: 24px;
  border-bottom: 1.5px solid #171717;
  font-size: 1.3rem;
  font-weight: 700;
  color: #171717;
}

.rps-amount-box {
  display: flex;
  align-items: baseline;
  gap: 12px;
  padding: 16px 20px;
  margin-bottom: 20px;
  border: 2px solid #171717;
  border-radius: 4px;
  background: #fafafa;
}

.rps-amount-label {
  font-size: 0.9rem;
  font-weight: 700;
  color: #444444;
}

.rps-amount-value {
  flex: 1;
  font-size: 1.6rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.05em;
  color: #171717;
}

.rps-amount-tail {
  font-size: 1.2rem;
  font-weight: 700;
  color: #171717;
}

.rps-note {
  overflow-wrap: anywhere;
  margin-bottom: 6px;
  font-size: 0.95rem;
  color: #222222;
}

.rps-confirm {
  margin-bottom: 32px;
  font-size: 0.85rem;
  color: #444444;
}

.rps-foot {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
}

.rps-stamp {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 72px;
  height: 88px;
  border: 1px dashed #999999;
  border-radius: 2px;
  color: #999999;
  font-size: 0.7rem;
  text-align: center;
  writing-mode: vertical-rl;
}

.rps-issuer {
  min-width: 0;
  overflow-wrap: anywhere;
  text-align: right;
}

.rps-issuer-name {
  font-size: 1.05rem;
  font-weight: 700;
  color: #171717;
}

.rps-date {
  margin-bottom: 4px;
}

.rps-relation {
  margin: -12px 0 20px;
  font-size: 0.82rem;
  color: #444444;
}

.rps-method {
  margin-bottom: 14px;
  font-size: 0.85rem;
  color: #444444;
}

.rps-tax {
  width: 100%;
  margin-bottom: 20px;
  border-collapse: collapse;
  font-size: 0.82rem;
  color: #222222;
}

.rps-tax th,
.rps-tax td {
  padding: 5px 8px;
  border-bottom: 1px solid #cccccc;
  text-align: right;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}

.rps-tax th:first-child,
.rps-tax td:first-child {
  text-align: left;
}

.rps-tax-note {
  margin: -14px 0 20px;
  font-size: 0.75rem;
  color: #444444;
}

.rps-marks {
  flex: none;
  display: flex;
  align-items: flex-end;
  gap: 16px;
}

.rps-qr {
  font-size: 0.62rem;
  text-align: center;
  color: #444444;
}

.rps-qr svg {
  display: block;
  margin: 0 auto 3px;
}

.rps-electronic {
  max-width: 130px;
  font-size: 0.68rem;
  color: #444444;
}

.rps-registration {
  margin-top: 4px;
  font-size: 0.82rem;
  color: #222222;
}
`;

const UNSAFE_NAME = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** "2026-07-16_山田太郎_5000_K7M2Q-0001.png"。日付・取引先・金額で探せる名前にする */
export function receiptFileName(receipt: Pick<ReceiptDocument, "transactionDate" | "payerName" | "amount" | "no">, mime: string): string {
  const payer = receipt.payerName.replace(UNSAFE_NAME, "_").slice(0, 60);
  return `${receipt.transactionDate}_${payer}_${receipt.amount}_${receipt.no}.${mime === "image/svg+xml" ? "svg" : "png"}`;
}

/** 純粋な文字列組み立て: sheetのXHTMLをforeignObjectで包んだSVGマークアップを返す */
export function buildReceiptSvg(xhtml: string, widthPx: number, heightPx: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${widthPx}px"><style>${RECEIPT_SHEET_CSS}</style>${xhtml}</div></foreignObject></svg>`;
}

/**
 * .receipt-print-sheet 要素を PNG にする。SVG を canvas に描けないブラウザでは、同じ見た目の
 * SVG をそのまま原本にする。画面外の幅640pxのホストに複製して高さを実測する。
 * RECEIPT_SHEET_CSS は head の末尾に一時的に足し、狭い画面用の規則に勝たせる。
 */
export async function receiptSheetToImage(sheet: HTMLElement, scale = 2): Promise<{ bytes: Uint8Array; mime: string }> {
  const styleEl = document.createElement("style");
  styleEl.textContent = RECEIPT_SHEET_CSS;
  document.head.appendChild(styleEl);

  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.left = "-9999px";
  host.style.top = "0";
  host.style.width = "640px";
  const clone = sheet.cloneNode(true) as HTMLElement;
  host.appendChild(clone);
  document.body.appendChild(host);

  let svg: string;
  let height: number;
  try {
    height = Math.ceil(clone.getBoundingClientRect().height);
    svg = buildReceiptSvg(new XMLSerializer().serializeToString(clone), 640, height);
  } finally {
    host.remove();
    styleEl.remove();
  }
  try {
    const blob = await svgToPng(svg, height, scale);
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: "image/png" };
  } catch (error) {
    console.warn("tc-books: keeping the receipt as SVG", error);
    return { bytes: new TextEncoder().encode(svg), mime: "image/svg+xml" };
  }
}

function svgToPng(svg: string, height: number, scale: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 640 * scale;
        canvas.height = height * scale;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvasの初期化に失敗しました");
        ctx.scale(scale, scale);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, 640, height);
        ctx.drawImage(img, 0, 0);
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG画像の生成に失敗しました")), "image/png");
      } catch (error) { reject(error); }
    };
    img.onerror = () => reject(new Error("領収書画像の生成に失敗しました"));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  });
}

/** BlobをファイルとしてダウンロードさせるためのDOM操作 (a[download] + click) */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
