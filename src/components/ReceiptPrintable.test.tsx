import { render } from "preact";
import { expect, it } from "vitest";
import { itemTaxLines } from "../lib/receiptLog";
import { issueEvent } from "../testing/receiptFixtures";
import { ReceiptPrintable } from "./ReceiptPrintable";

it("prints item names, quantities and tax rates with a marker on reduced-rate items", () => {
  const items = [
    { name: "Dummy standard", quantity: "1箱", rate: 10, amount: 110 },
    { name: "Dummy reduced", quantity: "2個", rate: 8, amount: 216 },
  ];
  const { receipt } = issueEvent([], { amount: 326, items, taxLines: itemTaxLines(items) });
  const root = document.createElement("div");
  try {
    render(<ReceiptPrintable receipt={receipt} url={null} />, root);
    const table = root.querySelector("table")!;
    expect([...table.querySelectorAll("th")].map(cell => cell.textContent)).toEqual(["品目", "数量", "税率", "税込金額"]);
    expect([...table.querySelectorAll<HTMLTableRowElement>("tbody tr")].map(row => [...row.cells].map(cell => cell.textContent))).toEqual([
      ["Dummy standard", "1箱", "10%", "¥110"],
      ["Dummy reduced※", "2個", "8%", "¥216"],
    ]);
    expect(root.querySelector(".rps-tax-note")?.textContent).toBe("※ 軽減税率対象");
  } finally {
    render(null, root);
  }
});
