import type { JSX } from "@solidjs/web";
import { omit } from "solid-js";
import "monaco-editor-codicons.css";
import "./icons.css";

// Editor-specific glyphs stay with the lazily loaded code browser.
const glyphs = {
  "case-sensitive": 0xeab1,
  "chevron-down": 0xeab4,
  "chevron-right": 0xeab6,
  copy: 0xebcc,
  ellipsis: 0xea7c,
  refresh: 0xeb37,
  repo: 0xea62,
  "whole-word": 0xeb7e,
} as const;

type CodiconProps = Omit<JSX.HTMLAttributes<HTMLElement>, "children" | "style"> & { size?: number; name: keyof typeof glyphs };

export function Codicon(props: CodiconProps) {
  const others = omit(props, "name", "size", "class");
  return <i aria-hidden="true" {...others} class={`ui-icon ui-codicon ${props.class ?? ""}`} data-icon={String.fromCodePoint(glyphs[props.name])} style={{ "font-size": `${props.size ?? 16}px` }} />;
}
