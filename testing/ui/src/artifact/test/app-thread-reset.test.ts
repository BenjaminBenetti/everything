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
    database: true,
    capabilities: ["everything-api", "teammate-thread-reset"],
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
    database: false,
    updatedAt: planner.createdAt,
  };
  const apps = [
    planner,
    {
      ...other,
      id: "00000000-0000-4000-8000-000000000002",
      title: "Project Notes",
      slug: "project-notes",
      visibility: "public",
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
    requests: [] as string[],
    failList: false,
  };
  // Keep all API traffic inside this synthetic fixture, including background requests.
  await context.route("**/v1/**", (route) =>
    route.fulfill({ status: 404, json: {} }),
  );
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
      return route.fulfill(
        state.failList
          ? { status: 503, json: {} }
          : { json: { artifacts: apps } },
      );
    }
    state.requests.push(`${request.method()} ${path}`);
    for (const action of ["start", "stop"]) {
      if (
        request.method() === "POST" &&
        path === `/v1/artifacts/${planner.id}/${action}`
      ) {
        planner.status = action === "start" ? "running" : "stopped";
        return route.fulfill({ status: 204 });
      }
    }
    return route.fulfill({ status: 404, json: {} });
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

test("the capability explains repeated resets without a grant action or opening the app", async ({
  page,
  context,
}, info) => {
  const { planner, requests } = await prepare(context);
  let opened = 0;
  page.on("popup", () => opened++);
  await page.goto("/apps");
  const card = page.getByRole("article", { name: planner.title });
  const group = card.getByRole("group", { name: "App capabilities" });
  const icon = group.getByRole("img", { name: "Reset teammate threads" });
  await expect(icon).toBeVisible();
  await expect(
    group.getByRole("img", { name: "Everything API" }),
  ).toBeVisible();
  await expect(group.getByRole("img", { name: "Database" })).toBeVisible();
  // Neither a public API-only app nor a static site has reset access.
  await expect(
    page.getByRole("img", { name: "Reset teammate threads" }),
  ).toHaveCount(1);
  await expect(
    card.getByRole("button", { name: /allow|approve|revoke|reset/i }),
  ).toHaveCount(0);
  await expect(card).not.toContainText(/pending|allowed|approval/i);
  await card.scrollIntoViewIfNeeded();
  await capture(page, info, "capabilities");
  if (info.project.name === "phone") await icon.tap();
  else await icon.hover();
  const tooltip = card.getByRole("tooltip");
  await expect(tooltip).toContainText(
    "repeatedly clear the main chat history and model context of any of your teammates",
  );
  await expect(tooltip).toContainText(
    "The app decides whether to ask for confirmation each time.",
  );
  await expect(tooltip).toBeInViewport({ ratio: 1 });
  await capture(page, info, "tooltip");
  await page.mouse.move(0, 0);
  await icon.focus();
  await expect(icon).toHaveAccessibleDescription(
    /repeatedly clear.*confirmation/,
  );
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
  await expect(icon).toBeFocused();

  await card
    .getByRole("button", { name: "Private: change who can open Daily Planner" })
    .click();
  await expect(page.getByRole("dialog")).toContainText("visitors could clear");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(requests).toEqual([]);
  await card.getByRole("button", { name: "Stop Daily Planner" }).click();
  await expect(card.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(icon).toBeVisible();
  await card.getByRole("button", { name: "Start Daily Planner" }).click();
  await expect(card.getByText("Running", { exact: true })).toBeVisible();
  await expect(icon).toBeVisible();
  expect(opened).toBe(0);
  expect(requests).toEqual(
    ["stop", "start"].map(
      (action) => `POST /v1/artifacts/${planner.id}/${action}`,
    ),
  );
});

test("the reset filter works alone and with other filters as releases change", async ({
  page,
  context,
}, info) => {
  const { planner, requests } = await prepare(context);
  await page.goto("/apps");
  const cards = page.getByRole("article");
  const filter = page.getByRole("button", { name: "Filter by capabilities" });
  const option = page.getByRole("menuitemcheckbox", { name: "Thread resets" });
  await expect(cards).toHaveCount(3);
  await filter.click();
  await option.click();
  await expect(option).toBeChecked();
  // Chromium rounds a fully visible item to 0.99999934 at phone scale. Check
  // all four edges as well, so a clipped option still fails the test.
  await expect(option).toBeInViewport({ ratio: 0.99999 });
  expect(
    await option.evaluate((item) => {
      const { top, left, bottom, right } = item.getBoundingClientRect();
      return (
        top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth
      );
    }),
  ).toBe(true);
  await capture(page, info, "filter");
  await page.keyboard.press("Escape");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveText("Thread resets");
  await expect(cards.getByRole("heading")).toHaveText([planner.title]);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(cards).toHaveCount(3);
  await expect(filter).toHaveText("All capabilities");

  await filter.click();
  for (const name of ["DB", "API", "Thread resets"])
    await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(cards.getByRole("heading")).toHaveText([planner.title]);
  planner.release++;
  planner.capabilities = ["everything-api"];
  await expect(
    page.getByRole("heading", { name: "No matching apps" }),
  ).toBeVisible({ timeout: 12_000 });
  await page.getByRole("button", { name: "Reset search and filters" }).click();
  await expect(cards).toHaveCount(3);
  await expect(
    page.getByRole("img", { name: "Reset teammate threads" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Private: change who can open Daily Planner" })
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).not.toContainText("thread resets");
  await page.getByRole("button", { name: "Cancel" }).click();

  planner.release++;
  planner.capabilities = ["everything-api", "teammate-thread-reset"];
  await expect(
    page.getByRole("img", { name: "Reset teammate threads" }),
  ).toBeVisible({ timeout: 12_000 });
  expect(requests).toEqual([]);
});

test("a failed refresh leaves the last known capabilities until a new list arrives", async ({
  page,
  context,
}) => {
  const state = await prepare(context);
  await page.goto("/apps");
  const card = page.getByRole("article", { name: state.planner.title });
  const icon = card.getByRole("img", { name: "Reset teammate threads" });
  await expect(icon).toBeVisible();
  state.failList = true;
  await expect(
    card.getByRole("button", { name: "Stop Daily Planner" }),
  ).toBeDisabled({ timeout: 12_000 });
  await expect(icon).toBeVisible();
  state.planner.release++;
  state.planner.capabilities = [];
  state.failList = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(icon).toHaveCount(0);
  await expect(card.getByRole("img", { name: "Everything API" })).toHaveCount(
    0,
  );
  await expect(
    card.getByRole("button", { name: "Stop Daily Planner" }),
  ).toBeEnabled();
  expect(state.requests).toEqual([]);
});

test("long names and capability icons fit on narrow screens", async ({
  page,
  context,
}, info) => {
  const { planner, requests } = await prepare(context);
  planner.title = "Plan".repeat(30);
  planner.slug = "p".repeat(63);
  planner.createdBy.name = "Teammate".repeat(12);
  planner.capabilities.push("api-key");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/apps");
  const card = page.getByRole("article", { name: planner.title });
  await expect(card).toBeVisible();
  expect(
    await card.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  const icon = card.getByRole("img", { name: "Reset teammate threads" });
  await icon.focus();
  await expect(card.getByRole("tooltip")).toBeInViewport({ ratio: 1 });
  await capture(page, info, "narrow");
  expect(requests).toEqual([]);
});
