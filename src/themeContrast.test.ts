import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Parses the theme tokens in index.css and checks WCAG 2.x contrast for the
// text colours the home screen draws on its surfaces, in both themes.

type Rgba = [number, number, number, number];

// vitest runs from the project root.
const css = readFileSync(`${process.cwd()}/src/index.css`, "utf8");

function readBlock(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`theme block not found: ${selector}`);
  const body = css.slice(start, css.indexOf("}", start));
  const tokens: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) tokens[m[1]] = m[2].trim();
  return tokens;
}

const light = readBlock(":root");
const themes: Record<string, Record<string, string>> = {
  light,
  // Dark overrides only what it changes; everything else falls back to :root.
  dark: { ...light, ...readBlock(':root[data-theme="dark"]') },
};

function parseColor(value: string): Rgba {
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = value.match(/^rgba?\(([^)]+)\)$/i);
  if (rgba) {
    const [r, g, b, a = "1"] = rgba[1].split(",").map((s) => s.trim());
    return [Number(r), Number(g), Number(b), Number(a)];
  }
  throw new Error(`unsupported colour: ${value}`);
}

/** Resolves a token to an opaque colour, compositing translucent ones over `under`. */
function resolve(tokens: Record<string, string>, name: string, under?: Rgba): Rgba {
  const raw = tokens[name];
  if (!raw) throw new Error(`missing token ${name}`);
  const [r, g, b, a] = parseColor(raw);
  if (a >= 1) return [r, g, b, 1];
  if (!under) throw new Error(`${name} is translucent; a backdrop is required`);
  return [r * a + under[0] * (1 - a), g * a + under[1] * (1 - a), b * a + under[2] * (1 - a), 1];
}

function luminance([r, g, b]: Rgba): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const NORMAL_TEXT = 4.5;

describe.each(Object.keys(themes))("%s theme contrast", (themeName) => {
  const t = themes[themeName];

  it.each([
    ["--text-muted", "--surface"],
    ["--text-muted", "--surface-2"],
    ["--text-subtle", "--surface"],
    ["--text-subtle", "--surface-2"],
    ["--debit", "--surface"],
    ["--credit", "--surface"],
    ["--danger", "--surface"],
  ])("%s on %s reaches 4.5:1", (fg, bg) => {
    const ratio = contrast(resolve(t, fg), resolve(t, bg));
    expect(ratio, `${fg} on ${bg} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(NORMAL_TEXT);
  });

  it.each([
    ["--debit", "--debit-soft"],
    ["--credit", "--credit-soft"],
    ["--primary", "--primary-soft"],
  ])("%s on a %s chip reaches 4.5:1", (fg, soft) => {
    // The summary icon chips (non-text, 3:1) and the active income/expense
    // toggle labels (text, 4.5:1) put the solid colour on its translucent tint,
    // which itself sits on a card surface. Hold both to the stricter bar.
    const surface = resolve(t, "--surface");
    const ratio = contrast(resolve(t, fg), resolve(t, soft, surface));
    expect(ratio, `${fg} on ${soft} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(NORMAL_TEXT);
  });
});
