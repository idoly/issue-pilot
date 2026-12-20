import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { oklchToSrgb, relativeLuminance } from "./color";
import { brands } from "./preferences";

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

function tokens(brand: (typeof brands)[number]["value"]): Map<string, string> {
  const merged = new Map(base);
  if (brand !== "everforest") for (const [name, value] of declarations(`:root[data-brand="${brand}"]`)) merged.set(name, value);
  return merged;
}

function luminance(token: string, scheme: "light" | "dark", values: Map<string, string>): number {
  const raw = values.get(token);
  if (!raw) throw new Error(`missing token ${token}`);
  const alias = /^var\((--[a-z0-9-]+)\)$/.exec(raw);
  if (alias) return luminance(alias[1]!, scheme, values);
  const color = raw.startsWith("light-dark(") ? raw.slice("light-dark(".length, -1).split(",")[scheme === "dark" ? 1 : 0]!.trim() : raw;
  if (/^#[a-f0-9]{6}$/i.test(color)) return relativeLuminance([1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255) as [number, number, number]);
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ [\d.]+%)?\)$/.exec(color);
  if (!match) throw new Error(`unsupported color ${color}`);
  return relativeLuminance(oklchToSrgb(Number(match[1]), Number(match[2]), Number(match[3])));
}

function contrast(foreground: number, background: number): number {
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
}

const readable: Array<[string, string[]]> = [
  ["--text", ["--canvas", "--surface", "--sunken", "--hover", "--accent-soft"]],
  ["--text-2", ["--canvas", "--surface", "--sunken", "--hover"]],
  // Timestamps, hints and empty states are body text too, so they meet the body-text floor.
  ["--text-3", ["--canvas", "--surface", "--sunken"]],
  ["--accent-text", ["--canvas", "--surface", "--sunken", "--accent-soft"]],
  ["--on-accent", ["--accent", "--accent-hover"]],
  ["--on-scrim", ["--scrim"]],
  ["--run", ["--surface", "--run-soft"]],
  ["--wait", ["--surface", "--wait-soft"]],
  ["--fail", ["--surface", "--fail-soft"]],
  ["--ok", ["--surface", "--ok-soft"]],
];
// Categorical series marks: large-text / non-text contrast is the floor.
const supporting: Array<[string, string[]]> = ["--cat-1", "--cat-2", "--cat-3", "--cat-4", "--cat-5"].map((token): [string, string[]] => [token, ["--canvas", "--surface"]]);

describe("theme tokens", () => {
  for (const { value: brand } of brands)
    for (const scheme of ["light", "dark"] as const)
      it(`keeps ${brand} ${scheme} text readable`, () => {
        const values = tokens(brand);
        const failures: string[] = [];
        const syntax: Array<[string, string[]]> = values.has("--syntax-keyword")
          ? ["syntax-keyword", "syntax-string", "syntax-number", "syntax-type", "syntax-function", "cat-1", "cat-2", "cat-4", "accent", "wait", "fail", "text-2", "text-3"].map((name) => [
              `--${name}`,
              ["--sunken", "--hover", "--ok-soft", "--fail-soft"],
            ])
          : [];
        for (const [minimum, pairs] of [
          [4.5, [...readable, ...syntax]],
          [3, supporting],
        ] as const)
          for (const [foreground, backgrounds] of pairs)
            for (const background of backgrounds) {
              const ratio = contrast(luminance(foreground, scheme, values), luminance(background, scheme, values));
              if (ratio < minimum) failures.push(`${foreground} on ${background}: ${ratio.toFixed(2)} < ${minimum}`);
            }
        expect(failures).toEqual([]);
      });
});
