const probe = document.createElement("span");
probe.hidden = true;
probe.style.color = "light-dark(rgb(0 0 0), rgb(255 255 255))";
document.body.append(probe);
export const isDarkScheme = () => getComputedStyle(probe).color === "rgb(255, 255, 255)";
// Chrome serializes the oklch tokens as lab(); a 1x1 canvas converts any CSS color to sRGB channels.
const colorCanvas = document.createElement("canvas");
colorCanvas.width = 1;
colorCanvas.height = 1;
const colorContext = colorCanvas.getContext("2d", { willReadFrequently: true });
export function tokenColor(name: string, dark: boolean): string | null {
  if (!colorContext) return null;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return null;
  const value = raw.startsWith("light-dark(") ? raw.slice("light-dark(".length, -1).split(",")[dark ? 1 : 0]?.trim() : raw;
  if (!value) return null;
  colorContext.clearRect(0, 0, 1, 1);
  colorContext.fillStyle = value;
  colorContext.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = colorContext.getImageData(0, 0, 1, 1).data;
  return alpha ? `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, "0")).join("")}` : null;
}
