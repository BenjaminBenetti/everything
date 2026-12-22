import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

/** Use a separate synthetic library so screenshots contain no account or credential details. */
async function prepare(context: BrowserContext) {
  const planner = {
    id: "00000000-0000-4000-8000-000000000001",
    slug: "daily-plan",
    title: "Daily Planner",
    description: "Review today’s tasks and start a new plan with a teammate.",
    kind: "dynamic",
    status: "running",
    database: false,
    capabilities: ["everything-api", "teammate-thread-reset"],
    threadResetPermission: "pending" as string | undefined,
    credentials: [],
    credentialGeneration: 0,
    url: "https://apps.test/daily-plan/",
    publicUrl: "https://public-apps.test/daily-plan/",
    visibility: "private",
    release: 3,
    createdAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: { id: "fixture", name: "Teammate" },
    updatedBy: { id: "fixture", name: "Teammate" },
  };
  const other = {
    ...planner,
    threadResetPermission: undefined,
    updatedAt: planner.createdAt,
  };
  const apps = [
    planner,
    {
      ...other,
      id: "00000000-0000-4000-8000-000000000002",
      title: "Project Notes",
      slug: "project-notes",
      description: "Collect and search notes from your projects.",
      capabilities: ["everything-api"],
    },
    {
      ...other,
      id: "00000000-0000-4000-8000-000000000003",
      title: "Weekly Report",
      slug: "weekly-report",
      description: "Read this week’s project highlights.",
      kind: "static",
      status: "live",
      capabilities: [],
    },
  ];
  const state = {
    planner,
    requests: [] as { path: string; body: unknown; origin: string }[],
    reads: 0,
    failList: false,
    changeFailure: undefined as 200 | 503 | undefined,
    hold: undefined as Promise<void> | undefined,
  };
  await context.route("**/v1/session", (route) =>
    route.fulfill({
      json: { profile: { subject: "app-fixture", displayName: "You" } },
    }),
  );
  await context.route("**/v1/agents", (route) =>
    route.fulfill({ json: { agents: [] } }),
  );
  await context.route("**/v1/agents/recent", (route) =>
    route.fulfill({ json: { agents: [] } }),
  );
  await context.route("**/v1/providers", (route) =>
    route.fulfill({ json: { providers: [] } }),
  );
  await context.route("**/v1/settings/teammate-order", (route) =>
    route.fulfill({ json: { teammateIds: [] } }),
  );
  await context.route("**/v1/artifacts**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/v1/artifacts") {
      state.reads++;
      return route.fulfill(
        state.failList
          ? { status: 503, json: {} }
          : { json: { artifacts: apps } },
      );
    }
    if (
      request.method() === "POST" &&
      path === `/v1/artifacts/${planner.id}/stop`
    ) {
      planner.status = "stopped";
      return route.fulfill({ status: 204 });
    }
    expect(request.method()).toBe("PUT");
    const body = request.postDataJSON();
    state.requests.push({
      path,
      body,
      origin: (await request.headerValue("origin")) ?? "",
    });
    await state.hold;
    if (planner.release !== body.release)
      return route.fulfill({
        status: 409,
        json: { code: "THREAD_RESET_REQUEST_CHANGED" },
      });
    if (state.changeFailure)
      return route.fulfill({
        status: state.changeFailure,
        json: { message: "Internal fixture detail" },
      });
    planner.threadResetPermission = body.allowed ? "allowed" : "pending";
    return route.fulfill({ status: 204 });
  });
  return state;
}

/** Capture the actual built UI at the project's desktop or phone viewport. */
async function capture(page: Page, info: TestInfo, name: string) {
  await page.screenshot({
    path: info.outputPath(`thread-reset-${name}.png`),
    animations: "disabled",
    scale: "css",
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
}

test("a requested reset needs confirmation, can be revoked while stopped, and never opens the app", async ({
  page,
  context,
}, info) => {
  const state = await prepare(context);
  const { planner } = state;
  let opened = 0;
  page.on("popup", () => opened++);
  await page.goto("/apps");
  const card = page.getByRole("article", { name: planner.title });
  const allow = card.getByRole("button", {
    name: "Allow Daily Planner to reset teammate threads",
  });
  const revoke = card.getByRole("button", {
    name: "Revoke permission for Daily Planner to reset teammate threads",
  });
  const dialog = page.getByRole("alertdialog");
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  await expect(
    page.getByText("Reset teammate threads", { exact: true }),
  ).toHaveCount(1);
  await expect(card.getByRole("status")).toHaveText("Pending");
  // The phone viewport includes a fixed header and bottom navigation.
  await card.scrollIntoViewIfNeeded();
  await expect(allow).toBeInViewport({ ratio: 1 });
  const layout = await card.boundingBox();
  await capture(page, info, "pending");
  await allow.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveAccessibleName("Allow thread resets?");
  await expect(dialog).toContainText(
    "“Daily Planner” (/daily-plan, release 3)",
  );
  await expect(dialog).toContainText(
    "main chat history and model context of any of your teammates",
  );
  await expect(dialog).toContainText("repeatedly");
  await expect(dialog).toContainText("interface or API");
  await expect(cancel).toBeFocused();
  await capture(page, info, "allow");
  await page.keyboard.press("Escape");
  await expect(allow).toBeFocused();
  expect(state.requests).toEqual([]);
  await allow.click();
  let finish!: () => void;
  state.hold = new Promise((resolve) => {
    finish = resolve;
  });
  const reads = state.reads;
  await dialog.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Allowing…" }),
  ).toBeDisabled();
  await expect(cancel).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(planner.threadResetPermission).toBe("pending");
  finish();
  await expect(revoke).toBeFocused();
  await expect(card.getByRole("status")).toHaveText("Allowed");
  expect(state.reads).toBeGreaterThan(reads);
  expect((await card.boundingBox())!.height).toBe(layout!.height);
  await capture(page, info, "allowed");

  // An existing public-link action warns about the added consequence without changing access.
  await card
    .getByRole("button", { name: "Private: change who can open Daily Planner" })
    .click();
  await expect(page.getByRole("dialog")).toContainText("visitors could clear");
  await page.getByRole("button", { name: "Cancel" }).click();
  await card.getByRole("button", { name: "Stop Daily Planner" }).click();
  await expect(card.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(revoke).toBeEnabled();
  await revoke.click();
  await expect(dialog).toHaveAccessibleName("Revoke thread resets?");
  await expect(dialog).toContainText(
    "“Daily Planner” (/daily-plan, release 3)",
  );
  await expect(dialog).toContainText("won’t restore earlier chats");
  await expect(cancel).toBeFocused();
  await capture(page, info, "revoke");
  await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(allow).toBeFocused();
  await expect(card.getByRole("status")).toHaveText("Pending");
  await card.scrollIntoViewIfNeeded();
  await capture(page, info, "revoked");
  expect(opened).toBe(0);
  expect(state.requests).toEqual(
    [true, false].map((allowed) => ({
      path: `/v1/artifacts/${planner.id}/thread-reset`,
      body: { release: 3, allowed },
      origin: new URL(page.url()).origin,
    })),
  );
});

test("a stale decision cannot approve a new release, even if Apps refreshes the open dialog", async ({
  page,
  context,
}, info) => {
  const state = await prepare(context);
  state.planner.visibility = "public";
  await page.goto("/apps");
  const trigger = page.getByRole("button", {
    name: "Allow Daily Planner to reset teammate threads",
  });
  const dialog = page.getByRole("alertdialog");
  const submit = dialog.getByRole("button", { name: "Allow", exact: true });
  await trigger.click();
  await expect(dialog).toContainText("public link");
  state.planner.release = 4;
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText("request changed");
  await expect(submit).toBeDisabled();
  await expect(dialog).toContainText("release 3");
  await capture(page, info, "conflict");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await trigger.click();
  await expect(dialog).toContainText("release 4");
  state.planner.release = 5;
  state.planner.capabilities = ["everything-api"];
  state.planner.threadResetPermission = undefined;
  await expect(submit).toBeDisabled({ timeout: 12_000 });
  await expect(dialog.getByRole("alert")).toContainText("request changed");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(trigger).toHaveCount(0);
  await expect(
    page.getByText("Reset teammate threads", { exact: true }),
  ).toHaveCount(0);
  expect(state.requests.map(({ body }) => body)).toEqual([
    { release: 3, allowed: true },
  ]);
});

test("a failed permission request keeps the server decision and controls wait for a fresh list", async ({
  page,
  context,
}) => {
  const state = await prepare(context);
  await page.goto("/apps");
  const card = page.getByRole("article", { name: "Daily Planner" });
  const trigger = card.getByRole("button", { name: /^Allow / });
  const dialog = page.getByRole("alertdialog");
  // Neither an unavailable server nor an unexpected JSON response acknowledges a change.
  for (const status of [503, 200] as const) {
    state.changeFailure = status;
    await trigger.click();
    await dialog.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("couldn’t confirm");
    await expect(dialog).not.toContainText("Internal fixture detail");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(card.getByRole("status")).toHaveText("Pending");
  }
  state.failList = true;
  await expect(trigger).toBeDisabled({ timeout: 12_000 });
  state.planner.threadResetPermission = "allowed";
  state.failList = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(card.getByRole("status")).toHaveText("Allowed");
  await expect(card.getByRole("button", { name: /^Revoke / })).toBeEnabled();
  expect(state.requests).toHaveLength(2);
});

test("long names and slugs stay readable and the confirmation remains reachable on small screens", async ({
  page,
  context,
}) => {
  const { planner, requests } = await prepare(context);
  planner.title = "Plan".repeat(30);
  planner.slug = "p".repeat(63);
  planner.status = "stopped";
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/apps");
  const card = page.getByRole("article", { name: planner.title });
  await expect(card).toBeVisible();
  expect(
    await card.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  await card.getByRole("button", { name: /^Allow / }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(planner.title);
  await expect(dialog).toContainText("/" + planner.slug);
  for (const size of [
    { width: 320, height: 640 },
    { width: 640, height: 320 },
  ]) {
    await page.setViewportSize(size);
    expect(
      await dialog.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    const button = dialog.getByRole("button", { name: "Allow", exact: true });
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(requests).toEqual([]);
});
