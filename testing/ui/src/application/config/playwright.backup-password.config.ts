import { defineConfig, devices } from "@playwright/test";
import { fileURLToPath } from "node:url";

/** The isolated UI server's port; every API route is mocked, so no cluster is involved. */
const port = Number(process.env.BACKUP_PASSWORD_UI_PORT ?? 5187);
const origin = `http://localhost:${port}`;

/**
 * Settings backup with a chosen password, on a desktop and an emulated phone: the real Settings
 * dialog, backup form and styles in Chromium. Sign-in and the backup gateway are mocked with
 * synthetic responses; the import uses the frozen synthetic fixtures in services/backup.
 */
export default defineConfig({
  testDir: fileURLToPath(new URL("../../settings/e2e/", import.meta.url)),
  testMatch: "backup-password.e2e.ts",
  outputDir: fileURLToPath(
    new URL(
      "../../../../../.local/ui-test-results/backup-password",
      import.meta.url,
    ),
  ),
  workers: 1,
  timeout: 90_000,
  use: {
    baseURL: origin,
    trace: "off",
    screenshot: "only-on-failure",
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
