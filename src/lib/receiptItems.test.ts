import { expect, it } from "vitest";
import { DUMMY_REGISTRATION_NO, receiptInput } from "../testing/receiptFixtures";
import { itemTaxLines, receiptInputErrors } from "./receiptLog";

it("groups item amounts by tax rate", () => {
  expect(itemTaxLines([
    { name: "Dummy A", rate: 8, amount: 108 },
    { name: "Dummy B", rate: 10, amount: 110 },
    { name: "Dummy C", rate: 0, amount: 50 },
    { name: "Dummy D", rate: 10, amount: 220 },
  ])).toEqual([
    { rate: 10, amount: 330, tax: 30 },
    { rate: 8, amount: 108, tax: 8 },
    { rate: 0, amount: 50, tax: 0 },
  ]);
});

it("subtracts a discount from its own tax rate", () => {
  expect(itemTaxLines([
    { name: "Dummy item", rate: 8, amount: 216 },
    { name: "Dummy discount", rate: 8, amount: -108 },
  ])).toEqual([{ rate: 8, amount: 108, tax: 8 }]);
});

it("rounds included tax once per rate after adding the items", () => {
  expect(itemTaxLines([
    { name: "Dummy A", rate: 10, amount: 6 },
    { name: "Dummy B", rate: 10, amount: 6 },
    { name: "Dummy C", rate: 8, amount: 7 },
    { name: "Dummy D", rate: 8, amount: 7 },
  ])).toEqual([{ rate: 10, amount: 12, tax: 1 }, { rate: 8, amount: 14, tax: 1 }]);
});

it.each([
  ["empty", []],
  ["blank name", [{ name: " ", amount: 110, rate: 10 }]],
  ["zero amount", [{ name: "Dummy zero", amount: 0, rate: 10 }, { name: "Dummy valid", amount: 110, rate: 10 }]],
  ["mismatched breakdown", [{ name: "Dummy reduced", amount: 110, rate: 8 }]],
] as const)("rejects %s items", (_case, items) => {
  expect(receiptInputErrors(receiptInput({
    amount: 110, taxLines: [{ rate: 10, amount: 110, tax: 10 }], items: [...items],
  }))).toEqual(["items"]);
});

it("accepts mixed reduced-rate items without a tax line label", () => {
  const items = [{ name: "Dummy standard", rate: 10, amount: 110 }, { name: "Dummy reduced", rate: 8, amount: 108 }];
  const input = receiptInput({ amount: 218, registrationNo: DUMMY_REGISTRATION_NO, taxLines: itemTaxLines(items) });
  expect(receiptInputErrors(input)).toEqual(["reducedLabel"]);
  expect(receiptInputErrors({ ...input, items })).toEqual([]);
});
