import { createColorScheme, createLocalStorage, createPreference } from "@ui-sdk/core";

// Appearance is a per-browser preference, kept in localStorage; identity switches do not change it.
// theme.css styles by the data-color-scheme and data-brand attributes these put on <html>.
export const brands = [
  { value: "everforest", label: "松烟护眼绿" },
  { value: "flexoki", label: "暖纸墨青" },
  { value: "nord", label: "极光雾蓝" },
  { value: "catppuccin", label: "拿铁暮紫" },
  { value: "gruvbox", label: "琥珀松木" },
  { value: "github", label: "GitHub" },
  { value: "one-dark-pro", label: "One Dark Pro" },
  { value: "dracula", label: "Dracula" },
  { value: "tokyo-night", label: "Tokyo Night" },
] as const;

export const colorSchemes = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
] as const;

export const colorScheme = createColorScheme({ global: true, storage: createLocalStorage("issue-pilot.color-scheme") });

export const brand = createPreference({
  values: brands.map((entry) => entry.value),
  defaultValue: "everforest",
  attribute: "data-brand",
  global: true,
  storage: createLocalStorage("issue-pilot.brand"),
});
