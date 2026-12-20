import { chromium } from "playwright-core";

export function launchChromium(options = {}) {
  return chromium.launch({
    ...options,
    headless: true,
    chromiumSandbox: true,
    executablePath: process.env.AGENT_BROWSER_EXECUTABLE_PATH || "/usr/bin/chromium-headless-shell",
  });
}
