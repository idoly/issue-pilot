/** OKLCH to gamma-encoded sRGB channels in [0, 1], clamped to the sRGB gamut. */
export function oklchToSrgb(lightness: number, chroma: number, hue: number): [number, number, number] {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  const encode = (channel: number) => {
    const clamped = Math.min(1, Math.max(0, channel));
    return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  };
  return [encode(linear[0]!), encode(linear[1]!), encode(linear[2]!)];
}

/** WCAG relative luminance of gamma-encoded sRGB channels. */
export function relativeLuminance([red, green, blue]: [number, number, number]): number {
  const decode = (channel: number) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * decode(red) + 0.7152 * decode(green) + 0.0722 * decode(blue);
}

/**
 * A computed CSS color — rgb(), oklch() or color(srgb …), as browsers serialize them — as #rrggbb, for
 * APIs such as Monaco themes that only take hex. Alpha is dropped; an unknown form returns undefined.
 */
export function computedColorToHex(value: string): string | undefined {
  const numbers = (value.match(/-?[\d.]+(?:e-?\d+)?%?/g) ?? []).map((part) => (part.endsWith("%") ? Number(part.slice(0, -1)) / 100 : Number(part)));
  let channels: [number, number, number] | undefined;
  if (value.startsWith("rgb")) channels = [numbers[0]! / 255, numbers[1]! / 255, numbers[2]! / 255];
  else if (value.startsWith("color(srgb")) channels = [numbers[0]!, numbers[1]!, numbers[2]!];
  else if (value.startsWith("oklch")) channels = oklchToSrgb(numbers[0]!, numbers[1]!, numbers[2] ?? 0);
  if (!channels || channels.some((channel) => !Number.isFinite(channel))) return undefined;
  return `#${channels
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, channel)) * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
