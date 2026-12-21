import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { openWorkspaceAction } from "../../workspace/fixture/workspace-menu.js";

/** Screenshots kept as evidence, outside Playwright's cleared output folder. */
const evidence =
  process.env.BACKUP_UI_EVIDENCE ??
  fileURLToPath(
    new URL(
      "../../../../../.local/ui-test-results/backup-password-evidence/",
      import.meta.url,
    ),
  );
const fixtures = fileURLToPath(
  new URL(
    "../../../../../services/backup/src/archive/test/testdata/",
    import.meta.url,
  ),
);

// Public synthetic test vectors. The mocked gateway never stores them.
const operator = { username: "fixture-operator", password: "fixture sign-in" };
const backupPassword = " Hütte am See — 雨の日 🌧 nine ";

type Body = Record<string, unknown>;

/** A Settings backup gateway that records requests and serves scripted statuses. */
async function backupWorkspace(context: BrowserContext) {
  const gateway = {
    status: { phase: "idle" } as Body,
    after: {} as Record<string, Body>,
    reject: {} as Record<string, number>,
    /** Commands whose answer waits until the test releases it. */
    hold: {} as Record<string, Promise<void>>,
    requests: [] as { command: string; body: Body | undefined }[],
  };
  // Anything not modelled here is refused, so nothing reaches a real server.
  await context.route("**/v1/**", (route) =>
    route.fulfill({ status: 404, json: {} }),
  );
  await context.route("**/v1/session", (route) =>
    route.fulfill({
      json: {
        profile: { subject: "fixture-operator", displayName: "Backup check" },
      },
    }),
  );
  await context.route("**/v1/settings/teammate-order", (route) =>
    route.fulfill({ json: { teammateIds: [] } }),
  );
  await context.route("**/v1/agents", (route) =>
    route.fulfill({ json: { agents: [] } }),
  );
  await context.route("**/v1/providers", (route) =>
    route.fulfill({ json: { providers: [] } }),
  );
  await context.route("**/v1/settings/general", (route) =>
    route.fulfill({ json: { summarizeUpdates: false } }),
  );
  await context.route("**/v1/settings/workers", (route) =>
    route.fulfill({ json: { privileged: false } }),
  );
  await context.route("**/v1/upgrade", (route) =>
    route.fulfill({
      json: {
        availability: "ready",
        currentVersion: "0.26.0",
        latestVersion: null,
        versionsChecked: true,
        lastUpgrade: null,
      },
    }),
  );
  await context.route("**/v1/updates/count", (route) =>
    route.fulfill({ json: { unread: 0, byAgent: {} } }),
  );
  await context.route(/\/v1\/updates(?:\?.*)?$/, (route) =>
    route.fulfill({ json: { updates: [], nextCursor: null } }),
  );
  await context.route("**/v1/settings/backup/*", async (route) => {
    const command = new URL(route.request().url()).pathname.split("/").pop()!;
    if (command === "status" && gateway.reject.status === 403)
      return route.fulfill({ status: 403, json: {} });
    if (command === "status" && gateway.reject.status === 503)
      return route.fulfill({
        status: 503,
        headers: { "X-Backup-Store": "fleet-definitions" },
        json: {},
      });
    if (command === "status") return route.fulfill({ json: gateway.status });
    const json =
      route.request().headers()["content-type"] === "application/json";
    gateway.requests.push({
      command,
      body: json ? route.request().postDataJSON() : undefined,
    });
    await gateway.hold[command];
    const status = gateway.reject[command];
    if (status)
      return route.fulfill({
        status,
        json: { code: "FIXTURE", message: "Refused by the fixture." },
      });
    if (gateway.after[command]) gateway.status = gateway.after[command]!;
    return route.fulfill({ status: 204 });
  });
  return gateway;
}

async function openBackup(page: Page): Promise<Locator> {
  await page.goto("/");
  await openWorkspaceAction(page, "Settings");
  const section = page
    .getByRole("dialog", { name: "Settings" })
    .getByRole("region", { name: "Backup and restore" });
  await section.scrollIntoViewIfNeeded();
  return section;
}

async function signIn(section: Locator, password = operator.password) {
  await section.getByLabel("Operator username").fill(operator.username);
  await section.getByLabel("Operator password").fill(password);
}

async function capture(page: Page, name: string) {
  await mkdir(evidence, { recursive: true });
  await page.screenshot({
    path: join(evidence, test.info().project.name + "-" + name + ".png"),
    fullPage: true,
  });
}

test("export defaults to a chosen, confirmed password sent apart from the sign-in", async ({
  page,
  context,
}) => {
  const gateway = await backupWorkspace(context);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const section = await openBackup(page);
  await expect(section).toContainText(
    "Fleet stops while its .fleet folder is copied, then restarts.",
  );
  await expect(section).toContainText("Backups don’t include workers.");
  await expect(section).not.toContainText(
    /1 MiB|256 definitions|Fleet definitions and settings/,
  );
  const help = section.locator("details");
  await expect(help.locator("dl")).toBeHidden();
  await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await capture(page, "backup");
  await help.locator("summary").press("Enter");
  await expect(help.locator("dl")).toBeVisible();
  await expect(help).toContainText("64 GiB");
  await section.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await capture(page, "help");
  await help.locator("summary").press("Enter");
  expect(gateway.requests).toEqual([]);
  await section.getByRole("button", { name: "Export" }).click();

  await expect(
    section.getByRole("radio", { name: "A backup password you choose" }),
  ).toBeChecked();
  const prepare = section.getByRole("button", { name: "Prepare download" });
  await expect(prepare).toBeDisabled();
  await expect(prepare).toHaveAccessibleDescription(
    "Still needed: a backup password of 12 to 256 characters, your acknowledgement that restoring needs this password, your operator username and your operator password.",
  );
  const password = section.getByLabel("Backup password", { exact: true });
  const confirmation = section.getByLabel("Confirm backup password");
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveAttribute("autocomplete", "new-password");

  await password.fill("short");
  await expect(password).toHaveAccessibleDescription(/5 so far/);

  // A real paste, as from a password manager, with decomposed accents.
  await page.evaluate(
    (text) => navigator.clipboard.writeText(text),
    backupPassword.normalize("NFD"),
  );
  await password.fill("");
  await password.focus();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(password).toHaveValue(backupPassword.normalize("NFD"));
  await expect(password).toHaveAccessibleDescription(
    /27 characters\. It starts or ends with a space, which is part of the password\./,
  );
  await confirmation.fill(backupPassword.trim());
  await expect(confirmation).toHaveAccessibleDescription(
    "The passwords don’t match yet.",
  );
  await confirmation.fill(backupPassword);
  await expect(confirmation).toHaveAccessibleDescription(
    "The passwords match.",
  );
  await section.getByLabel("Show backup password").check();
  await expect(password).toHaveAttribute("type", "text");
  await expect(section).toContainText(
    "Everything can’t show, reset or recover this password.",
  );
  await expect(section).toContainText(
    "A password manager can remember it for you.",
  );
  await section
    .getByLabel("I understand I’ll need this password to restore this backup.")
    .check();
  await signIn(section, backupPassword);
  await expect(prepare).toHaveAccessibleDescription(
    "Still needed: a backup password different from your sign-in password.",
  );
  await signIn(section);
  await expect(prepare).toBeEnabled();
  await capture(page, "export-ready");

  // A wrong sign-in keeps the backup password the operator typed.
  gateway.reject.export = 403;
  await prepare.click();
  await expect(section.getByRole("alert")).toContainText(
    "Check your operator username and password",
  );
  await expect(password).toHaveValue(backupPassword.normalize("NFD"));

  delete gateway.reject.export;
  gateway.after.export = {
    phase: "download",
    protection: "password",
    inventory: { version: 1, stores: {}, sha256: "0".repeat(64) },
  };
  await prepare.click();
  await expect(section).toContainText(
    "Restoring it needs the backup password you chose.",
  );
  expect(gateway.requests.at(-1)).toEqual({
    command: "export",
    body: { ...operator, backupPassword },
  });
  await capture(page, "export-download");
});

test("advanced recovery key export still sends only a recovery key", async ({
  page,
  context,
}) => {
  const gateway = await backupWorkspace(context);
  gateway.reject.status = 403;
  const restricted = await openBackup(page);
  await expect(restricted).toContainText(
    "Sign in as the installation’s backup operator",
  );
  await expect(restricted.getByRole("button")).toHaveCount(0);
  gateway.reject.status = 503;
  const section = await openBackup(page);
  await expect(section).toContainText("Check access to the Fleet folder.");
  await expect(section.getByRole("button", { name: "Export" })).toHaveCount(0);
  delete gateway.reject.status;
  await section.getByRole("button", { name: "Check again" }).click();
  expect(gateway.requests).toEqual([]);
  await section.getByRole("button", { name: "Export" }).click();
  await section.getByRole("radio", { name: /generated recovery key/ }).check();
  await expect(
    section.getByLabel("Backup password", { exact: true }),
  ).toHaveCount(0);
  // A key whose last character can't end a 256-bit key is named before anything is sent.
  await section
    .getByLabel("Recovery key", { exact: true })
    .fill("Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaB");
  await expect(
    section.getByRole("button", { name: "Prepare download" }),
  ).toHaveAccessibleDescription(/its last character doesn’t fit a valid key/);
  await section.getByRole("button", { name: "Generate recovery key" }).click();
  await expect(section.getByLabel("Recovery key", { exact: true })).toHaveValue(
    /^[A-Za-z0-9_-]{43}$/,
  );
  await section.getByLabel("I saved the recovery key separately.").check();
  await signIn(section);
  gateway.after.export = { phase: "exporting" };
  await section.getByRole("button", { name: "Prepare download" }).click();
  await expect(section).toContainText("Saving and compressing");
  const body = gateway.requests.at(-1)!.body!;
  expect(Object.keys(body).sort()).toEqual([
    "password",
    "recoveryKey",
    "username",
  ]);
});

test("import asks for the credential the file's format needs and fails safely on a wrong password", async ({
  page,
  context,
}) => {
  const gateway = await backupWorkspace(context);
  const section = await openBackup(page);
  await section.getByRole("button", { name: "Import" }).click();
  const file = section.getByLabel("Backup file");
  const check = section.getByRole("button", { name: "Check backup" });

  await file.setInputFiles({
    name: "notes.evb",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("not an Everything backup"),
  });
  await expect(section).toContainText("This isn’t an Everything backup file.");
  await expect(check).toBeDisabled();

  await file.setInputFiles(fixtures + "format1-v0.20.1.evb");
  await expect(section).toContainText(
    "This backup is protected with a recovery key.",
  );
  await expect(
    section.getByLabel("Recovery key", { exact: true }),
  ).toBeVisible();
  await expect(
    section.getByLabel("Backup password", { exact: true }),
  ).toHaveCount(0);

  await file.setInputFiles(fixtures + "format2-password.evb");
  await expect(section).toContainText(
    "This backup is protected with a backup password.",
  );
  await expect(section.getByLabel("Recovery key", { exact: true })).toHaveCount(
    0,
  );
  const password = section.getByLabel("Backup password", { exact: true });
  await expect(password).toHaveAttribute("autocomplete", "off");
  await password.fill("a wrong fixture password");
  await signIn(section);
  await expect(check).toHaveAccessibleDescription(/^Ready\./);
  await capture(page, "import-ready");

  gateway.after.prepare = { phase: "failed", reason: "password" };
  await check.click();
  // A failed unwrap can't tell a wrong password from a damaged header, so neither is blamed alone.
  await expect(section).toContainText(
    "This file couldn’t be unlocked. Either the backup password is wrong or the file is damaged.",
  );
  expect(gateway.requests.map((r) => r.command)).toEqual([
    "import",
    "part",
    "prepare",
  ]);
  expect(gateway.requests[0]!.body).toEqual({
    ...operator,
    backupPassword: "a wrong fixture password",
    size: 906,
  });
  await capture(page, "import-wrong-password");
  gateway.after.cancel = { phase: "idle" };
  await section.getByRole("button", { name: "Discard staged backup" }).click();
  await expect(section.getByRole("button", { name: "Import" })).toBeVisible();
});

test("restoring still needs REPLACE and a fresh operator sign-in", async ({
  page,
  context,
}) => {
  const gateway = await backupWorkspace(context);
  const counts = { files: 1, directories: 1, bytes: 10 };
  gateway.status = {
    phase: "review",
    protection: "password",
    confirmation: "c".repeat(48),
    inventory: {
      version: 1,
      stores: { everything: counts, "fleet-definitions": counts },
      sha256: "0",
    },
    review: {
      existing: { everything: counts, "fleet-definitions": counts },
      requiredBytes: 20,
      availableBytes: 1000,
      reconnect: [],
    },
  };
  const section = await openBackup(page);
  await expect(section).toContainText("unlocked with its backup password");
  await expect(section).toContainText(
    "Fleet stops while its .fleet folder is copied",
  );
  await expect(
    section.getByRole("rowheader", { name: "Fleet folder" }),
  ).toBeVisible();
  const replace = section.getByRole("button", {
    name: "Replace installation data",
  });
  await signIn(section);
  await expect(replace).toBeDisabled();
  await section.getByLabel("Type REPLACE to confirm").fill("REPLACE");
  await expect(replace).toBeEnabled();
  gateway.after.replace = { phase: "restoring" };
  await replace.click();
  await expect(section).toContainText("Restoring the reviewed snapshot");
  expect(gateway.requests.at(-1)).toEqual({
    command: "replace",
    body: { ...operator, phrase: "REPLACE", confirmation: "c".repeat(48) },
  });
});

test("fields stay locked while a request is pending, so the form always shows what was sent", async ({
  page,
  context,
}) => {
  const gateway = await backupWorkspace(context);
  const section = await openBackup(page);
  await section.getByRole("button", { name: "Export" }).click();
  const password = section.getByLabel("Backup password", { exact: true });
  const confirmation = section.getByLabel("Confirm backup password");
  const sent = "first backup password A";
  await password.fill(sent);
  await confirmation.fill(sent);
  await section
    .getByLabel("I understand I’ll need this password to restore this backup.")
    .check();
  await signIn(section);

  let release!: () => void;
  gateway.hold.export = new Promise((resolve) => (release = resolve));
  gateway.reject.export = 403;
  await section.getByRole("button", { name: "Prepare download" }).click();
  await expect.poll(() => gateway.requests.length).toBe(1);
  for (const control of [
    password,
    confirmation,
    section.getByLabel("Show backup password"),
    section.getByLabel(
      "I understand I’ll need this password to restore this backup.",
    ),
    section.getByRole("radio", { name: "A backup password you choose" }),
    section.getByRole("radio", { name: /generated recovery key/ }),
    section.getByLabel("Operator username"),
    section.getByLabel("Operator password"),
    section.getByRole("button", { name: "Prepare download" }),
    section.getByRole("button", { name: "Cancel" }),
  ])
    await expect(control).toBeDisabled();
  // Typing at a locked field changes nothing.
  await password.click({ force: true });
  await page.keyboard.type("B");
  await expect(password).toHaveValue(sent);
  await capture(page, "export-pending");

  // The refusal arrives; the form unlocks with exactly what was sent.
  release();
  await expect(section.getByRole("alert")).toContainText(
    "Check your operator username and password",
  );
  await expect(password).toBeEnabled();
  await expect(password).toHaveValue(sent);
  expect(gateway.requests[0]!.body).toEqual({
    ...operator,
    backupPassword: sent,
  });

  // The same holds for an import and its file.
  delete gateway.reject.export;
  await section.getByRole("button", { name: "Cancel" }).click();
  await section.getByRole("button", { name: "Import" }).click();
  await section
    .getByLabel("Backup file")
    .setInputFiles(fixtures + "format1-v0.20.1.evb");
  const key = section.getByLabel("Recovery key", { exact: true });
  await key.fill("Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA");
  await signIn(section);
  gateway.hold.import = new Promise((resolve) => (release = resolve));
  gateway.reject.import = 403;
  await section.getByRole("button", { name: "Check backup" }).click();
  await expect.poll(() => gateway.requests.length).toBe(2);
  for (const control of [
    section.getByLabel("Backup file"),
    key,
    section.getByLabel("Operator username"),
    section.getByLabel("Operator password"),
  ])
    await expect(control).toBeDisabled();
  release();
  await expect(key).toBeEnabled();
  await expect(key).toHaveValue("Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA");
});

test("replacing locks the confirmation and sign-in while it is sent", async ({
  page,
  context,
}) => {
  const gateway = await backupWorkspace(context);
  const counts = { files: 1, directories: 1, bytes: 10 };
  gateway.status = {
    phase: "review",
    protection: "recovery-key",
    confirmation: "c".repeat(48),
    inventory: { version: 1, stores: { everything: counts }, sha256: "0" },
    review: {
      existing: { everything: counts },
      requiredBytes: 10,
      availableBytes: 1000,
      reconnect: [],
    },
  };
  const section = await openBackup(page);
  await signIn(section);
  const phrase = section.getByLabel("Type REPLACE to confirm");
  await phrase.fill("REPLACE");
  let release!: () => void;
  gateway.hold.replace = new Promise((resolve) => (release = resolve));
  gateway.reject.replace = 403;
  await section
    .getByRole("button", { name: "Replace installation data" })
    .click();
  await expect.poll(() => gateway.requests.length).toBe(1);
  for (const control of [
    phrase,
    section.getByLabel("Operator username"),
    section.getByLabel("Operator password"),
  ])
    await expect(control).toBeDisabled();
  release();
  await expect(phrase).toBeEnabled();
  expect(gateway.requests[0]!.body).toEqual({
    ...operator,
    phrase: "REPLACE",
    confirmation: "c".repeat(48),
  });
});
