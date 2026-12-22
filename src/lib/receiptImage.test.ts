import { describe, expect, it } from "vitest";
import { issueEvent } from "../testing/receiptFixtures";
import { RECEIPT_SHEET_CSS, buildReceiptSvg, receiptFileName } from "./receiptImage";

describe("RECEIPT_SHEET_CSS", () => {
  it("外部リソース参照やCSS変数を含まない", () => {
    expect(RECEIPT_SHEET_CSS).not.toContain("var(--");
    expect(RECEIPT_SHEET_CSS).not.toContain("@media");
    expect(RECEIPT_SHEET_CSS).not.toContain("url(");
    expect(RECEIPT_SHEET_CSS).not.toContain("@import");
  });

  it("sheetの基本規則を含む", () => {
    // Without it the sheet is wider than the image, and its right side is cut off.
    expect(RECEIPT_SHEET_CSS).toContain("box-sizing: border-box");
    expect(RECEIPT_SHEET_CSS).toContain(".receipt-print-sheet");
    expect(RECEIPT_SHEET_CSS).toContain(".rps-amount-box");
  });
});

describe("buildReceiptSvg", () => {
  it("整形式なSVGを組み立てる (DOMParserで解析可能)", () => {
    const svg = buildReceiptSvg('<div xmlns="http://www.w3.org/1999/xhtml">x</div>', 640, 900);
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");

    expect(doc.getElementsByTagName("parsererror").length).toBe(0);

    const root = doc.documentElement;
    expect(root.tagName).toBe("svg");
    expect(root.getAttribute("width")).toBe("640");
    expect(root.getAttribute("height")).toBe("900");

    expect(doc.getElementsByTagName("foreignObject").length).toBe(1);
  });
});

describe("receiptFileName", () => {
  it("uses the transaction date, payer, amount and full chain number for a PNG", () => {
    const { receipt } = issueEvent([], { no: "AB123-0001", issueDate: "2026-08-01" });
    expect(receiptFileName(receipt, "image/png")).toBe("2026-07-16_Dummy Payer_5000_AB123-0001.png");
  });

  it("keeps a longer sequence and sanitizes the payer for an SVG original", () => {
    const { receipt } = issueEvent([], { no: "AB123-12345", payerName: 'Dummy/A:B?"C' });
    expect(receiptFileName(receipt, "image/svg+xml")).toBe("2026-07-16_Dummy_A_B__C_5000_AB123-12345.svg");
  });
});
