import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

/** Isolated teammate editor and chat against synthetic responses on loopback. */
const port = Number(process.env.RESET_UI_PORT ?? 5197);
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: fileURLToPath(new URL("../../agent/e2e/", import.meta.url)),
  testMatch: "reset-main-thread.e2e.ts",
  workers: 1,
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
  },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 960 },
      },
    },
    {
      name: "phone",
      use: { ...devices["iPhone 13"], defaultBrowserType: "chromium" },
    },
  ],
});
