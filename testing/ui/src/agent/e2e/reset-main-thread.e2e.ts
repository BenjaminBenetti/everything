import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { activityWorkspace } from "../../conversation/fixture/teammate-activity.js";
import { setConversationDetails } from "../../conversation/fixture/conversation-details.js";

const lastMessageId = "206ef0e2-9956-49d4-b567-a8749e0a4dbc";
const resetLabel = "Reset main thread";

/** Exercise the actual editor and query cache, including multiple tabs and late pages. */
async function workspace(context: BrowserContext) {
  await context.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1"
      ? route.continue()
      : route.abort(),
  );
  await activityWorkspace(context);
  const state = {
    saves: [] as unknown[],
    resets: [] as unknown[],
    empty: false,
    failHistory: false,
    error: "",
    hold: null as Promise<void> | null,
    older: null as Promise<void> | null,
  };
  await context.route("**/v1/agents/avery", (route) => {
    expect(route.request().method()).toBe("PATCH");
    state.saves.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await context.route("**/v1/agents/*/attachments", (route) =>
    route.fulfill({ json: { attachments: [] } }),
  );
  await context.route("**/v1/agents/*/jobs", (route) =>
    route.fulfill({ json: { jobs: [] } }),
  );
  await context.route("**/v1/providers", (route) =>
    route.fulfill({
      json: {
        providers: [
          {
            provider: "openai-compatible",
            status: "verified",
            configured: true,
            verifiedAt: "2026-10-01T10:00:00Z",
          },
        ],
      },
    }),
  );
  await context.route("**/v1/providers/*/models", (route) =>
    route.fulfill({
      json: {
        models: [
          {
            id: "o3-mini",
            name: "o3-mini",
            efforts: ["medium", "high"],
            defaultEffort: "high",
          },
        ],
      },
    }),
  );
  await context.route(
    /\/v1\/agents\/avery\/messages(?:\?.*)?$/,
    async (route) => {
      if (state.failHistory) return route.fulfill({ status: 503 });
      const older = route.request().url().includes("before=");
      const page = state.empty
        ? { messages: [], nextCursor: null }
        : {
            messages: [
              {
                id: older ? "older" : lastMessageId,
                role: "user",
                text: older
                  ? "An earlier message"
                  : "Can you review the project plan?",
                createdAt: "2026-10-12T10:00:00Z",
                attachments: [],
              },
            ],
            nextCursor: older ? null : lastMessageId,
          };
      if (older && state.older) await state.older;
      return route.fulfill({ json: page });
    },
  );
  await context.route("**/v1/agents/avery/messages/reset", async (route) => {
    expect(route.request().method()).toBe("POST");
    state.resets.push(route.request().postDataJSON());
    if (state.hold) await state.hold;
    if (state.error)
      return route.fulfill({
        status: 409,
        json: { code: state.error, message: "Private diagnostic" },
      });
    state.empty = true;
    return route.fulfill({ status: 204 });
  });
  return state;
}

/** Navigate through the layout's own details control. */
async function edit(page: Page) {
  await page.goto("/team/avery");
  await expect(
    page.getByText("Can you review the project plan?"),
  ).toBeVisible();
  await setConversationDetails(page, true);
  await page.getByRole("button", { name: "Edit Avery" }).click();
  return page.getByRole("dialog", { name: "Edit teammate" });
}

test("only Edit offers reset, with safe cancellation, saved target, draft preservation and an empty reload", async ({
  page,
  context,
}, info) => {
  const state = await workspace(context);
  await page.goto("/team");
  await page.getByRole("button", { name: "New teammate", exact: true }).click();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: resetLabel }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  const editor = await edit(page);
  const reset = editor.getByRole("button", { name: resetLabel });
  await expect(reset).toBeInViewport({ ratio: 1 });
  await expect(editor.locator("summary")).toContainText("o3-mini");
  await page.screenshot({
    path: info.outputPath("edit.png"),
    animations: "disabled",
  });
  const name = editor.getByLabel("Teammate name");
  const description = editor.getByLabel("Description", { exact: false });
  await name.fill("Unpublished name");
  await description.fill("Unpublished project notes");
  await reset.click();
  const confirm = page.getByRole("alertdialog", { name: "Reset main thread?" });
  await expect(confirm).toHaveAccessibleDescription(/Avery.*can’t be undone/);
  await expect(confirm).not.toContainText("Unpublished name");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.screenshot({
    path: info.outputPath("confirmation.png"),
    animations: "disabled",
  });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(reset).toBeFocused();
  await reset.click();
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reset).toBeFocused();
  expect(state.resets).toEqual([]);
  await expect(name).toHaveValue("Unpublished name");
  await reset.click();
  let finish!: () => void;
  state.hold = new Promise((resolve) => {
    finish = resolve;
  });
  await confirm.getByRole("button", { name: resetLabel }).dblclick();
  await expect(
    confirm.getByRole("button", { name: "Resetting…" }),
  ).toBeDisabled();
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(confirm).toBeVisible();
  finish();
  await expect(reset).toBeFocused();
  await expect(name).toHaveValue("Unpublished name");
  await expect(description).toHaveValue("Unpublished project notes");
  await expect(editor.getByText("Main thread reset.")).toBeInViewport();
  expect(state.resets).toEqual([{ lastMessageId }]);
  expect(state.saves).toEqual([]);
  await editor.getByRole("button", { name: "Cancel" }).click();
  await setConversationDetails(page, false);
  await expect(
    page.getByRole("heading", { name: "Talk with Avery" }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Talk with Avery" }),
  ).toBeVisible();
  await expect(page.locator("[data-message-id]")).toHaveCount(0);
  await page.screenshot({
    path: info.outputPath("empty.png"),
    animations: "disabled",
  });
});

test("busy and changed-history refusals preserve the chat and require deliberate retry", async ({
  context,
  page,
}) => {
  const state = await workspace(context);
  const editor = await edit(page);
  await editor.getByLabel("Teammate name").fill("");
  await expect(
    editor.getByRole("button", { name: "Save changes" }),
  ).toBeDisabled();
  const confirm = page.getByRole("alertdialog");
  const action = confirm.getByRole("button", { name: resetLabel });
  if (test.info().project.name === "phone")
    await page.setViewportSize({ width: 568, height: 320 });
  state.error = "CONVERSATION_BUSY";
  await editor.getByRole("button", { name: resetLabel }).click();
  await action.click();
  await expect(confirm.getByRole("alert")).toContainText("work in progress");
  await expect(confirm.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(confirm).not.toContainText("Private diagnostic");
  state.error = "CONVERSATION_CHANGED";
  await action.click();
  await expect(editor.getByRole("alert")).toContainText("main thread changed");
  await expect(editor.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(editor.getByLabel("Teammate name")).toHaveValue("");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await setConversationDetails(page, false);
  await expect(
    page.getByText("Can you review the project plan?"),
  ).toBeVisible();
  expect(state.resets).toHaveLength(2);
  expect(state.saves).toEqual([]);
});

test("a failed check cannot reset, and only an explicit save submits pending avatar and model choices", async ({
  context,
  page,
}) => {
  const state = await workspace(context);
  const editor = await edit(page);
  const reset = editor.getByRole("button", { name: resetLabel });
  await editor.getByRole("button", { name: "Change avatar" }).click();
  await expect(page.getByRole("button", { name: resetLabel })).toHaveCount(0);
  await page.getByRole("radio", { name: "Cat", exact: true }).focus();
  await page.keyboard.press("Space");
  await page.getByRole("button", { name: "Use avatar" }).click();
  await editor.locator("summary").click();
  await editor.getByRole("combobox", { name: "Effort level" }).click();
  await page.getByRole("option", { name: "Medium", exact: true }).click();
  state.failHistory = true;
  await reset.click();
  await expect(editor.getByRole("alert")).toContainText(
    "couldn’t check the chat",
  );
  expect(state.resets).toEqual([]);
  state.failHistory = false;
  state.empty = true;
  await reset.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: resetLabel })
    .click();
  await expect(editor.locator("summary")).toContainText("Medium");
  expect(state.resets).toEqual([{ lastMessageId: null }]);
  expect(state.saves).toEqual([]);
  await editor.getByRole("button", { name: "Save changes" }).click();
  await expect(editor).toHaveCount(0);
  expect(state.saves).toEqual([
    expect.objectContaining({
      avatarId: "avatar-01",
      inference: expect.objectContaining({ effort: "medium" }),
    }),
  ]);
});

test("another open chat loses loaded pages and discards a late pagination response", async ({
  context,
  page,
}) => {
  const state = await workspace(context);
  const other = await context.newPage();
  await other.goto("/team/avery");
  const draft = other.getByPlaceholder("Message Avery…");
  await draft.fill("Keep this unsent note");
  let finish!: () => void;
  state.older = new Promise((resolve) => {
    finish = resolve;
  });
  const next = other.waitForRequest(/messages\?before=/);
  await other.getByRole("button", { name: "Load earlier messages" }).click();
  await next;
  const editor = await edit(page);
  await editor.getByRole("button", { name: resetLabel }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: resetLabel })
    .click();
  await expect(
    other.getByRole("heading", { name: "Talk with Avery" }),
  ).toBeVisible({ timeout: 3000 });
  const late = other.waitForResponse(/messages\?before=/);
  finish();
  await late;
  await expect(other.locator("[data-message-id]")).toHaveCount(0);
  await expect(other.getByText("Load earlier messages")).toHaveCount(0);
  await expect(draft).toHaveValue("Keep this unsent note");
});

test("a reset from another device clears both loaded history and Seen previews on refresh", async ({
  context,
  page,
}) => {
  const state = await workspace(context);
  await context.route("**/v1/updates/seen", (route) =>
    route.fulfill({
      json: {
        updates: state.empty
          ? []
          : [
              {
                kind: "message",
                id: "seen",
                agentId: "avery",
                messageId: lastMessageId,
                summary: "Old message preview",
                summaryStatus: "ready",
                createdAt: "2026-10-12T10:00:00Z",
              },
            ],
        nextCursor: null,
      },
    }),
  );
  await page.goto("/team/avery");
  await page.getByRole("button", { name: "Load earlier messages" }).click();
  await expect(page.getByText("An earlier message")).toBeVisible();
  const updates = await context.newPage();
  await updates.goto("/updates");
  await expect(updates.getByText("Old message preview")).toBeVisible();
  // No reset signal reaches this device. The next server snapshots are authoritative.
  state.empty = true;
  await expect(updates.getByText("Old message preview")).toHaveCount(0, {
    timeout: 9000,
  });
  await expect(
    page.getByRole("heading", { name: "Talk with Avery" }),
  ).toBeVisible({ timeout: 9000 });
  await expect(page.locator("[data-message-id]")).toHaveCount(0);
});
