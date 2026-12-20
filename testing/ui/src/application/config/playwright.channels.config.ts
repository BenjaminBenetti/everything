import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

/** Exercise channels in an isolated browser with synthetic workspace responses only. */
const port = Number(process.env.CHANNELS_UI_PORT ?? 5203);
const origin = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: fileURLToPath(new URL("../../channel/e2e/", import.meta.url)),
  testMatch: "channels.e2e.ts",
  outputDir: fileURLToPath(
    new URL("../../../../../.local/ui-test-results/channels", import.meta.url),
  ),
  workers: 1,
  timeout: 45_000,
  use: {
    baseURL: origin,
    serviceWorkers: "block",
    trace: "off",
    screenshot: "only-on-failure",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
  },
  webServer: {
    command: `pnpm exec vite --config src/application/config/vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../../../../../services/ui/", import.meta.url)),
    url: origin,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    {
      name: "desktop",
      grep: /@desktop/,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 960 },
      },
    },
    {
      name: "phone",
      grep: /@phone/,
      use: { ...devices["iPhone 13"], defaultBrowserType: "chromium" },
    },
  ],
});
