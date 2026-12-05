import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computedColorToHex, oklchToSrgb, relativeLuminance } from "./color";

// Parses theme.css and checks WCAG contrast for every brand in both schemes, so a new or retuned
// brand cannot ship unreadable text.
const css = readFileSync(path.join(import.meta.dirname, "theme.css"), "utf8");

function declarations(selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing block ${selector}`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  const result = new Map<string, string>();
  for (const [, name, value] of body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) result.set(name!, value!.trim());
  return result;
}

const base = declarations(":root");
const brands = ["ocean", "green", "graphite", "cobalt", "indigo"] as const;

function tokens(brand: (typeof brands)[number]): Map<string, string> {
  const merged = new Map(base);
  if (brand !== "ocean") for (const [name, value] of declarations(`:root[data-brand="${brand}"]`)) merged.set(name, value);
  return merged;
}

function evaluate(expression: string, values: Map<string, string>): number {
  const substituted = expression.replace(/var\((--[a-z0-9-]+)\)/g, (_, name: string) => values.get(name) ?? Number.NaN.toString());
  const product = /^calc\(([\d.]+)\s*\*\s*([\d.]+)\)$/.exec(substituted);
  const value = product ? Number(product[1]) * Number(product[2]) : Number(substituted);
  if (!Number.isFinite(value)) throw new Error(`cannot evaluate ${expression}`);
  return value;
}

/** Splits a light-dark() pair (or a single oklch) into the color for one scheme. */
function oklch(token: string, scheme: "light" | "dark", values: Map<string, string>): [number, number, number] {
  const raw = values.get(token);
  if (!raw) throw new Error(`missing token ${token}`);
  const colors = [...raw.matchAll(/oklch\(((?:[^()]|\([^()]*(?:\([^()]*\))?[^()]*\))*)\)/g)].map((match) => match[1]!);
  const color = colors.length === 2 && scheme === "dark" ? colors[1]! : colors[0]!;
  const parts = color
    .split("/")[0]!
    .trim()
    .match(/calc\((?:[^()]|\([^()]*\))*\)|var\([^)]*\)|[\d.]+/g)!;
  return [evaluate(parts[0]!, values), evaluate(parts[1]!, values), evaluate(parts[2]!, values)];
}

function contrast(foreground: [number, number, number], background: [number, number, number]): number {
  const [light, dark] = [relativeLuminance(oklchToSrgb(...foreground)), relativeLuminance(oklchToSrgb(...background))].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

const readable: Array<[string, string[]]> = [
  ["--text", ["--canvas", "--surface", "--sunken", "--hover", "--accent-soft"]],
  ["--text-2", ["--canvas", "--surface", "--sunken", "--hover"]],
  ["--accent-text", ["--canvas", "--surface", "--sunken", "--accent-soft"]],
  ["--on-accent", ["--accent", "--accent-hover"]],
  ["--on-scrim", ["--scrim"]],
  ["--run", ["--surface", "--run-soft"]],
  ["--wait", ["--surface", "--wait-soft"]],
  ["--fail", ["--surface", "--fail-soft"]],
  ["--ok", ["--surface", "--ok-soft"]],
];
// Timestamps, placeholders and hints: large-text / non-text contrast is the floor.
const supporting: Array<[string, string[]]> = [
  ["--text-3", ["--canvas", "--surface", "--sunken"]],
  ...["--cat-1", "--cat-2", "--cat-3", "--cat-4", "--cat-5"].map((token): [string, string[]] => [token, ["--canvas", "--surface"]]),
];

describe("theme tokens", () => {
  for (const brand of brands)
    for (const scheme of ["light", "dark"] as const)
      it(`keeps ${brand} ${scheme} text readable`, () => {
        const values = tokens(brand);
        const failures: string[] = [];
        for (const [minimum, pairs] of [
          [4.5, readable],
          [3, supporting],
        ] as const)
          for (const [foreground, backgrounds] of pairs)
            for (const background of backgrounds) {
              const ratio = contrast(oklch(foreground, scheme, values), oklch(background, scheme, values));
              if (ratio < minimum) failures.push(`${foreground} on ${background}: ${ratio.toFixed(2)} < ${minimum}`);
            }
        expect(failures).toEqual([]);
      });
});

describe("computed colors", () => {
  it("converts the forms browsers serialize to hex", () => {
    expect(computedColorToHex("rgb(23, 107, 91)")).toBe("#176b5b");
    expect(computedColorToHex("oklch(1 0 0)")).toBe("#ffffff");
    expect(computedColorToHex("oklch(0.627955 0.257683 29.2339)")).toBe("#ff0000");
    expect(computedColorToHex("color(srgb 0 0.5 1)")).toBe("#0080ff");
    expect(computedColorToHex("")).toBeUndefined();
  });
});
