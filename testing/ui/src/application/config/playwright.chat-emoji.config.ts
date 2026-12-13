import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

/** Run just the composer tests on the real UI with intercepted, synthetic HTTP responses. */
const port = Number(process.env.CHAT_EMOJI_UI_PORT ?? 5199);
const origin = `http://localhost:${port}`;

export default defineConfig({
  testDir: fileURLToPath(new URL("../../conversation/e2e/", import.meta.url)),
  testMatch: "chat-emoji.e2e.ts",
  outputDir: fileURLToPath(
    new URL(
      "../../../../../.local/ui-test-results/chat-emoji",
      import.meta.url,
    ),
  ),
  workers: 1,
  timeout: 45_000,
  use: {
    baseURL: origin,
    trace: "off",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
  },
  webServer: {
    command: `pnpm exec vite --config src/application/config/vite.config.ts --port ${port} --strictPort`,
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
