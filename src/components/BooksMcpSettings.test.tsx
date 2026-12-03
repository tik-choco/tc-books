import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../lib/locale";
import { enableBooksMcp } from "../lib/mcpProvider";
import { BooksMcpSettings } from "./BooksMcpSettings";

vi.mock("../lib/mcpProvider", () => ({
  currentBooksMcp: () => undefined,
  enableBooksMcp: vi.fn(),
  disableBooksMcp: vi.fn(),
}));

const root = document.createElement("div");

beforeEach(() => document.body.append(root));

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  localStorage.clear();
  document.documentElement.removeAttribute("lang");
});

it.each([
  ["ja", "MCP を有効にできませんでした。ページを再読み込みして、もう一度有効にしてください。"],
  ["en", "Could not enable MCP. Reload the page and try enabling it again."],
  ["zh-CN", "无法启用 MCP。请重新加载页面，然后再次启用。"],
])("announces a failed enable attempt in %s", async (locale, message) => {
  setLocale(locale);
  vi.mocked(enableBooksMcp).mockRejectedValueOnce(new Error("Internal failure"));
  act(() => render(<BooksMcpSettings />, root));

  await act(async () => { root.querySelector("button")!.click(); });

  await vi.waitFor(() => {
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(message);
  });
  expect(root.textContent).not.toContain("Internal failure");
});
