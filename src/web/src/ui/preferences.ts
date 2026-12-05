import { createColorScheme, createLocalStorage, createPreference } from "@ui-sdk/core";

// Appearance is a per-browser preference, kept in localStorage; identity switches do not change it.
// theme.css styles by the data-color-scheme and data-brand attributes these put on <html>.
export const brands = [
  { value: "ocean", label: "海青" },
  { value: "green", label: "墨绿" },
  { value: "graphite", label: "石墨" },
  { value: "cobalt", label: "钴蓝" },
  { value: "indigo", label: "靛紫" },
] as const;

export const colorSchemes = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
] as const;

export const colorScheme = createColorScheme({ global: true, storage: createLocalStorage("issue-pilot.color-scheme") });

export const brand = createPreference({
  values: brands.map((entry) => entry.value),
  defaultValue: "ocean",
  attribute: "data-brand",
  global: true,
  storage: createLocalStorage("issue-pilot.brand"),
});
