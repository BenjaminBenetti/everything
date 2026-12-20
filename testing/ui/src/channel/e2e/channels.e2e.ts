import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { channelWorkspace, message } from "../fixture/channel-workspace.js";
import { settled } from "../../conversation/fixture/teammate-activity.js";

/** Detect off-screen controls and horizontal page overflow in both layouts. */
async function fits(page: Page) {
  await settled(page);
  const clipped = await page.evaluate(() => {
    const root = document.documentElement;
    return [
      ...document.querySelectorAll<HTMLElement>(
        "main, .channel-chat, .channel-head, .dialog-content, .dialog-body, .chat-footer, .mobile-nav",
      ),
      root,
    ]
      .filter(
        (element) =>
          element.clientWidth > 0 &&
          element.scrollWidth > element.clientWidth + 1,
      )
      .map((element) => element.className);
  });
  expect(clipped).toEqual([]);
}

test("@desktop @phone create, collaborate, stop, edit and confirm channel deletion", async ({
  page,
  context,
}, info) => {
  const { channels, state } = await channelWorkspace(context);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/team");
  const workspace = page.getByRole("navigation", {
    name: info.project.name === "phone" ? "Mobile workspace" : "Workspace",
    exact: true,
  });
  await workspace.getByRole("link", { name: "Channels" }).click();
  await expect(
    page.getByRole("heading", { name: "Channels", level: 1 }),
  ).toBeVisible();
  const opener = page.getByRole("button", { name: "New channel", exact: true });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", { name: "Channel name" });
  const cap = dialog.getByRole("spinbutton", { name: "Follow-up rounds" });
  const create = dialog.getByRole("button", { name: "Create channel" });
  await expect(cap).toHaveValue("128");
  await name.fill("  Project notes  ");
  await expect(create).toBeDisabled();
  const avery = dialog.getByRole("checkbox", { name: "Avery" });
  await avery.focus();
  await page.keyboard.press("Space");
  await dialog.getByRole("checkbox", { name: "Blake" }).check();
  for (const value of ["-1", "1.5", "513", ""]) {
    await cap.fill(value);
    await expect(create).toBeDisabled();
    await expect(cap).toHaveAttribute("aria-invalid", "true");
  }
  await cap.fill("2");
  await fits(page);
  await create.click();
  await expect(
    page.getByRole("heading", { name: "Project notes", level: 1 }),
  ).toBeVisible();
  const item = [...channels.values()][0]!;
  expect(item.channel).toMatchObject({
    name: "Project notes",
    memberIds: ["avery", "blake"],
    followUpLimit: 2,
  });
  await expect(page).toHaveURL(
    new RegExp("/channels/" + item.channel.id + "$"),
  );
  const draft = page.getByRole("textbox", { name: "Message Project notes" });
  await draft.fill("Please plan the launch");
  await draft.press("Shift+Enter");
  await draft.pressSequentially(":wave:");
  await expect(draft).toHaveValue("Please plan the launch\n👋");
  await draft.press("Enter");
  await expect(draft).toHaveValue("");
  const log = page.getByRole("log", { name: "Messages in Project notes" });
  await expect(log.getByRole("article")).toHaveCount(3);
  await expect(log.getByRole("article", { name: "You said" })).toContainText(
    "Please plan the launch",
  );
  await expect(
    log
      .getByRole("article", { name: "Avery said" })
      .locator(".chat-markdown strong"),
  ).toHaveText("outline");
  await expect(log.getByRole("article", { name: "Blake said" })).toContainText(
    "review",
  );
  await expect(page.getByText("Follow-up round 1 of 2")).toBeVisible();
  await fits(page);
  await page.getByRole("button", { name: "Stop replies" }).click();
  await expect(page.getByText("Replies stopped")).toBeVisible();
  expect([state.sends, state.stops]).toEqual([1, 1]);
  await expect(log.getByRole("article")).toHaveCount(3);
  const settings = page.getByRole("button", { name: "Channel settings" });
  await settings.click();
  await name.fill("Design review");
  await avery.uncheck();
  await cap.fill("0");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(
    page.getByRole("heading", { name: "Design review", level: 1 }),
  ).toBeVisible();
  expect(item.channel).toMatchObject({
    name: "Design review",
    memberIds: ["blake"],
    followUpLimit: 0,
  });
  await page.reload();
  await expect(page.getByRole("article", { name: "Avery said" })).toBeVisible();
  await settings.click();
  await expect(cap).toHaveValue("0");
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  await settings.click();
  const remove = dialog.getByRole("button", { name: "Delete channel" });
  await remove.click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(channels.size).toBe(1);
  await remove.click();
  await confirm.getByRole("button", { name: "Delete channel" }).click();
  await expect(page).toHaveURL(/\/channels$/);
  await expect(opener).toBeVisible();
  expect(channels.size).toBe(0);
  expect(errors).toEqual([]);
});

test("@desktop @phone search beyond a hundred channels, page older posts and keep channels and DMs separate", async ({
  context,
  page,
}) => {
  const { create } = await channelWorkspace(context);
  for (let i = 1; i <= 110; i++) create(`Planning ${i}`);
  const alpha = create("Winter notes");
  const beta = create("Summer notes");
  alpha.messages = Array.from({ length: 105 }, (_, index) =>
    message(`Planning note ${index + 1}.`, "Blake"),
  );
  beta.messages = [message("Summer only", "Avery")];
  await page.goto("/channels");
  const links = page
    .getByRole("navigation", { name: "Your channels" })
    .getByRole("link");
  await expect(links).toHaveCount(112);
  await page.getByRole("searchbox", { name: "Search channels" }).fill("winter");
  await expect(links).toHaveCount(1);
  await links.first().click();
  await expect(page.getByRole("article")).toHaveCount(100);
  await page.getByRole("button", { name: "Load earlier messages" }).click();
  await expect(page.getByRole("article")).toHaveCount(105);
  await expect(page.getByRole("article").first()).toContainText(
    "Planning note 1.",
  );
  await page
    .getByRole("textbox", { name: "Message Winter notes" })
    .fill("Only for winter");
  if ((page.viewportSize()?.width ?? 0) < 1101)
    await page.getByRole("link", { name: "Back to channels" }).click();
  await page
    .getByRole("navigation", { name: "Your channels" })
    .getByRole("link", { name: /Summer notes/ })
    .click();
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(page.getByRole("article")).toContainText("Summer only");
  await expect(
    page.getByRole("textbox", { name: "Message Summer notes" }),
  ).toHaveValue("");
  await page.goto("/team/avery");
  await expect(page.getByRole("log")).toContainText("launch checklist");
  await expect(page.getByRole("log")).not.toContainText("Summer only");
});

test("@desktop another tab sees public posts, rejects stale settings and clears deleted history", async ({
  context,
  page,
}) => {
  const { create } = await channelWorkspace(context);
  const { channel } = create("Field notes");
  const other = await context.newPage();
  await Promise.all(
    [page, other].map((tab) => tab.goto("/channels/" + channel.id)),
  );
  await expect(
    other.getByRole("heading", { name: "Start the conversation" }),
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Message Field notes" })
    .fill("Publish to both tabs");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(other.getByRole("article", { name: "You said" })).toContainText(
    "both tabs",
    { timeout: 9000 },
  );
  await other.getByRole("button", { name: "Stop replies" }).click();
  await expect(page.getByText("Replies stopped")).toBeVisible();
  for (const tab of [other, page])
    await tab.getByRole("button", { name: "Channel settings" }).click();
  await page.getByRole("textbox", { name: "Channel name" }).fill("Dispatches");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(
    page.getByRole("heading", { name: "Dispatches", level: 1 }),
  ).toBeVisible();
  await other.getByRole("textbox", { name: "Channel name" }).fill("Outdated");
  await other.getByRole("button", { name: "Save changes" }).click();
  await expect(other.getByRole("alert")).toContainText(
    "changed in another tab",
  );
  await other.keyboard.press("Escape");
  await expect(
    other.getByRole("heading", { name: "Dispatches", level: 1 }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Channel settings" }).click();
  await page.getByRole("button", { name: "Delete channel" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete channel" })
    .click();
  await expect(
    other.getByRole("heading", { name: "Channel unavailable" }),
  ).toBeVisible({ timeout: 9000 });
  await expect(other.getByRole("article")).toHaveCount(0);
});

test("@desktop @phone retain failed drafts, explain failed turns and handle a deleted last teammate", async ({
  context,
  page,
}) => {
  const { create, state } = await channelWorkspace(context);
  const item = create("Reading group");
  state.failNextPost = true;
  await page.goto("/channels/" + item.channel.id);
  const draft = page.getByRole("textbox", { name: "Message Reading group" });
  await draft.fill("Keep my draft");
  await draft.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Check the channel");
  await expect(page.locator("body")).not.toContainText("private error detail");
  await expect(draft).toHaveValue("Keep my draft");
  expect(state.sends).toBe(1);
  await draft.press("Enter");
  await expect(page.getByRole("article")).toHaveCount(3);
  item.activity = {
    status: "limit",
    round: 128,
    workingIds: [],
    failedIds: ["avery"],
  };
  await expect(page.getByRole("alert")).toContainText("Avery");
  await expect(page.getByText(/Follow-up limit reached/)).toBeVisible();
  item.channel.memberIds = [];
  item.activity = { status: "idle", round: 0, workingIds: [], failedIds: [] };
  await page.reload();
  await expect(draft).toBeDisabled();
  await expect(page.getByRole("article")).toHaveCount(3);
  await page.getByRole("button", { name: "Channel settings" }).click();
  await page.getByRole("checkbox", { name: "Blake" }).check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(draft).toBeEnabled();
});

test("@desktop a stale roster cannot receive a draft before the sender reviews the change", async ({
  page,
  context,
}) => {
  const { create } = await channelWorkspace(context);
  const item = create("Project", ["avery"]);
  await page.goto("/channels/" + item.channel.id);
  const draft = page.getByRole("textbox", { name: "Message Project" });
  await draft.fill("A draft for Avery");
  item.channel.memberIds = ["blake"];
  item.channel.revision = randomUUID();
  await draft.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Check the teammates");
  await expect(page.locator(".channel-members")).toHaveText("Blake");
  await expect(draft).toHaveValue("A draft for Avery");
  expect(item.messages).toEqual([]);
  await expect(
    page.getByRole("button", { name: "Send message" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Use current teammates" }).click();
  await draft.press("Enter");
  await expect(draft).toHaveValue("");
  expect(item.messages[0]?.text).toBe("A draft for Avery");
});

test("@desktop @phone a membership refresh while composing requires a new recipient choice", async ({
  page,
  context,
}) => {
  const { create, state } = await channelWorkspace(context);
  const item = create("Plans", ["avery"]);
  await page.goto("/channels/" + item.channel.id);
  const draft = page.getByRole("textbox", { name: "Message Plans" });
  await draft.fill("Before the change");
  item.channel.memberIds = ["avery", "blake"];
  item.channel.revision = randomUUID();
  await expect(page.getByRole("alert")).toContainText("Check the teammates", {
    timeout: 8000,
  });
  await draft.press("Enter");
  expect(state.sends).toBe(0);
  await expect(draft).toHaveValue("Before the change");
  await draft.fill("");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await draft.fill("New draft");
  await draft.press("Enter");
  await expect(draft).toHaveValue("");
  expect(state.sends).toBe(1);
});

test("@desktop denied reads hide cached messages, directory, settings and page title", async ({
  page,
  context,
}) => {
  const { create } = await channelWorkspace(context);
  const item = create("Study group");
  item.messages.push(message("Reserved for this channel", "Avery"));
  await page.goto("/channels/" + item.channel.id);
  await expect(page.getByRole("article")).toBeVisible();
  await expect(page).toHaveTitle(/Study group/);
  await page.route("**/v1/channels/*/messages", (route) =>
    route.fulfill({ status: 403, json: { code: "FORBIDDEN" } }),
  );
  await expect(
    page.getByRole("heading", { name: "Channel unavailable" }),
  ).toBeVisible({ timeout: 8000 });
  await expect(page.getByRole("article")).toHaveCount(0);
  await expect(page).not.toHaveTitle(/Study group/);
  await page.getByRole("button", { name: "New channel" }).click();
  await page.route("**/v1/channels", (route) =>
    route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } }),
  );
  await expect(page.getByRole("link", { name: "Reload channels" })).toBeVisible(
    { timeout: 8000 },
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("Study group")).toHaveCount(0);
});

test("@phone narrow layouts keep long names, large rosters, settings and stop controls usable", async ({
  page,
  context,
}) => {
  const { create } = await channelWorkspace(context);
  const agents = Array.from({ length: 12 }, (_, index) => ({
    name: index === 0 ? "M".repeat(80) : "Reader " + index,
    id: "reader-" + index,
    avatarId: "avatar-01",
    systemPrompt: "Read",
    inference: null,
    createdAt: "2026-10-12T10:05:00Z",
  }));
  await context.route("**/v1/agents", (route) =>
    route.fulfill({ json: { agents } }),
  );
  const item = create(
    "A".repeat(80),
    agents.map((agent) => agent.id),
    512,
  );
  item.messages.push(message("Long ".repeat(600), agents[0]!.name));
  item.activity = {
    status: "running",
    round: 510,
    workingIds: [agents[0]!.id],
    failedIds: [],
  };
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/channels");
  await page.getByRole("link", { name: /AAAA/ }).waitFor();
  await fits(page);
  await page.getByRole("link", { name: /AAAA/ }).click();
  await expect(
    page.getByRole("button", { name: "Stop replies" }),
  ).toBeInViewport();
  await fits(page);
  await page.getByRole("button", { name: "Channel settings" }).click();
  const dialog = page.getByRole("dialog");
  const search = dialog.getByRole("searchbox", { name: "Find teammates" });
  await search.fill("Reader 11");
  await expect(dialog.getByRole("checkbox")).toHaveCount(1);
  await dialog.getByRole("checkbox").uncheck();
  await expect(dialog.getByText("11 selected")).toBeVisible();
  await fits(page);
  await page.setViewportSize({ width: 568, height: 320 });
  await fits(page);
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toHaveCount(0);
  expect(item.channel.memberIds).toHaveLength(11);
  await expect(
    page.getByRole("textbox", { name: /Message AAA/ }),
  ).toBeInViewport();
});
