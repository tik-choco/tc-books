// 領収書の様式。渡された内容を整形するだけで、フックや store には触らない。
// 発行時にこの様式を画像にしたものが交付原本になる。書式は常に日本語。
import type { JSX } from "preact";
import qrcode from "qrcode-generator";
import { REDUCED_RATES, stampDuty, type ReceiptDocument, type ReceiptMethod } from "../lib/receiptLog";
import { formatPayerName, formatReceiptNo, formatYen } from "../lib/receipts";

const METHOD_LABEL: Record<ReceiptMethod, string> = {
  cash: "現金", card: "クレジットカード", transfer: "振込", code: "コード決済", other: "その他",
};

function QrCode({ text }: { text: string }): JSX.Element {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  let path = "";
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) if (qr.isDark(row, col)) path += `M${col + 4} ${row + 4}h1v1h-1z`;
  }
  // 1 マスを画面の 2px (画像では 4px) ちょうどにして、読み取りやすくする。
  const size = (count + 8) * 2;
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox={`0 0 ${count + 8} ${count + 8}`} shape-rendering="crispEdges">
      <path d={path} fill="#000000" />
    </svg>
  );
}

export function ReceiptPrintable({ receipt, url }: { receipt: ReceiptDocument; url: string | null }): JSX.Element {
  const { relation, taxLines = [], items = [], returnOf, method, delivery } = receipt;
  const duty = stampDuty(receipt);
  return (
    <div class="receipt-print-sheet">
      <div class="rps-head">
        <h1 class="rps-title">{!returnOf ? "領収書" : receipt.registrationNo ? "適格返還請求書" : "返金明細書"}</h1>
        <div class="rps-meta">
          <div>{formatReceiptNo(receipt.no)}</div>
          <div>発行日 {receipt.issueDate}</div>
          <div>{returnOf ? "返還日" : "取引日"} {receipt.transactionDate}</div>
        </div>
      </div>

      {relation && <div class="rps-relation">
        {relation.type === "correct"
          ? `領収書 ${formatReceiptNo(relation.no)} を訂正したものです。訂正前の領収書は無効です。`
          : `${returnOf ? "書類" : "領収書"} ${formatReceiptNo(relation.no)} の再発行です。`}
      </div>}

      {returnOf && <div class="rps-relation">元の取引: {returnOf.transactionDate}　領収書 {formatReceiptNo(returnOf.no)}</div>}

      <div class="rps-payer">{formatPayerName(receipt.payerName)}</div>

      <div class="rps-amount-box">
        <span class="rps-amount-label">{returnOf ? "返還金額" : "金額"}{taxLines.length ? "（税込）" : ""}</span>
        <span class="rps-amount-value">{formatYen(receipt.amount)}</span>
        <span class="rps-amount-tail">−</span>
      </div>

      <div class="rps-note">但し {receipt.note}</div>
      <div class="rps-confirm">{returnOf ? "上記の金額を返還いたします" : "上記正に領収いたしました"}</div>
      {method && <div class="rps-method">{returnOf ? "返還方法" : "お支払方法"}: {METHOD_LABEL[method]}</div>}

      {items.length > 0 && <table class="rps-tax">
        <thead><tr><th>品目</th><th>数量</th><th>税率</th><th>税込金額</th></tr></thead>
        <tbody>
          {items.map((item, index) => <tr key={index}>
            <td>{item.name}{REDUCED_RATES.includes(item.rate) ? "※" : ""}</td>
            <td>{item.quantity}</td>
            <td>{item.rate ? `${item.rate}%` : "対象外"}</td>
            <td>{formatYen(item.amount)}</td>
          </tr>)}
        </tbody>
      </table>}
      {taxLines.length > 0 && <table class="rps-tax">
        <thead><tr><th>内訳</th><th>税込金額</th><th>消費税額等</th></tr></thead>
        <tbody>
          {taxLines.map(line => <tr key={line.rate}>
            <td>{line.rate ? `${line.rate}%対象` : "消費税の対象外・非課税"}{REDUCED_RATES.includes(line.rate) ? "※" : ""}{line.label ? `　${line.label}` : ""}</td>
            <td>{formatYen(line.amount)}</td>
            <td>{line.rate ? formatYen(line.tax) : "—"}</td>
          </tr>)}
        </tbody>
      </table>}
      {taxLines.some(line => REDUCED_RATES.includes(line.rate)) && <div class="rps-tax-note">※ 軽減税率対象</div>}

      <div class="rps-foot">
        <div class="rps-marks">
          {(!delivery || duty > 0) && <div class="rps-stamp">
            <span class="rps-stamp-label">収入印紙{duty > 0 ? ` ${duty.toLocaleString("ja-JP")}円` : ""}</span>
          </div>}
          {url && <div class="rps-qr"><QrCode text={url} />発行記録の確認</div>}
          {delivery === "electronic" && <div class="rps-electronic">電子データで発行</div>}
        </div>
        <div class="rps-issuer">
          <div class="rps-issuer-name">{receipt.issuerName}</div>
          {receipt.registrationNo && <div class="rps-registration">登録番号 {receipt.registrationNo}</div>}
        </div>
      </div>
    </div>
  );
}
