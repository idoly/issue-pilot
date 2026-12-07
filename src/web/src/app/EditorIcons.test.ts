import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import theme from "material-icon-theme/dist/material-icons.json";
import { openFolderIcon } from "./EditorIcons";

const iconFile = (key: string) => theme.iconDefinitions[key as keyof typeof theme.iconDefinitions].iconPath.split("/").at(-1)!;
const iconRoot = path.join(path.dirname(createRequire(import.meta.url).resolve("material-icon-theme/package.json")), "icons");

describe("open folder icons", () => {
  // The code browser derives open icons instead of shipping the theme's second folder map; an upgrade that breaks the
  // naming rule fails here rather than showing closed or missing icons.
  it("follow the installed theme's open icon for every named, default and root folder", () => {
    const named = Object.entries(theme.folderNamesExpanded);
    expect(named.length).toBe(Object.keys(theme.folderNames).length);
    const mismatches = named.filter(([name, open]) => openFolderIcon(iconFile(theme.folderNames[name as keyof typeof theme.folderNames])) !== iconFile(open)).map(([name]) => name);
    expect(mismatches).toEqual([]);
    expect(openFolderIcon(iconFile(theme.folder))).toBe(iconFile(theme.folderExpanded));
    expect(openFolderIcon(iconFile(theme.rootFolder))).toBe(iconFile(theme.rootFolderExpanded));
    expect(existsSync(path.join(iconRoot, openFolderIcon(iconFile(theme.folder))))).toBe(true);
  });
});
