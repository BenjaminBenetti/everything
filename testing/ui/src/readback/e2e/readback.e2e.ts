import { expect, test, type Locator, type Page } from "@playwright/test";
import { message } from "../../channel/fixture/channel-workspace.js";
import { settled } from "../../conversation/fixture/teammate-activity.js";
import {
  readbackWorkspace,
  reply,
  setting,
} from "../fixture/readback-workspace.js";

const button = (root: Page | Locator, name: string) =>
  root.getByRole("button", { name, exact: true });
const actions = (page: Page) => page.locator(".chat-composer-actions");
const speaker = (page: Page) =>
  button(actions(page), "Read new replies aloud with Grok");
const stopListening = (page: Page) =>
  button(actions(page), "Stop reading new replies");
const pause = (page: Page) => button(actions(page), "Pause playback");
const playback = (page: Page) =>
  actions(page).locator('.readback-status[role="status"]');
const notice = (page: Page) =>
  actions(page).locator('.readback-notice[role="alert"]');
const draftFor = (page: Page, name = "Avery") =>
  page.getByRole("textbox", { name: "Message " + name, exact: true });
const voiceDialog = (page: Page) =>
  page.getByRole("dialog", { name: "Voice", exact: true });
const rewriteActions = (dialog: Locator) =>
  dialog.getByRole("switch", {
    name: "Rewrite actions in first person",
    exact: true,
  });

/** A single selected connection is a readable status, with no disabled picker or chevron. */
async function expectConnection(dialog: Locator, label: string) {
  await expect(
    dialog.getByRole("status").filter({ hasText: label }),
  ).toHaveText(label);
  await expect(
    dialog.getByRole("combobox", { name: "Grok connection" }),
  ).toHaveCount(0);
  await expect(dialog).not.toContainText("Grok sign-in");
  await expect(dialog).not.toContainText("Some Grok plans");
}

/** Use the same model disclosure for every voice change, including on a phone. */
async function openModels(page: Page, isMobile: boolean) {
  if (isMobile) await button(page, "Details").click();
  const card = page.locator(".chat-teammate-card");
  await expect(card).toContainText("Claude");
  await button(card, "Edit Avery").click();
  const editor = page.getByRole("dialog", {
    name: "Edit teammate",
    exact: true,
  });
  const details = editor.locator("details.teammate-inference");
  await expect(editor.locator(".readback-row")).toBeHidden();
  const summary = details
    .locator("summary")
    .filter({ hasText: "Model settings" });
  await summary.click();
  const models = details.getByRole("group", {
    name: "Model settings",
    exact: true,
  });
  const row = models.getByRole("button", { name: /^Voice\b/ });
  await expect(row).toBeVisible();
  return { editor, details, summary, models, row };
}

/** Open the preview through Edit teammate without a chat shortcut. */
async function openVoice(page: Page, isMobile: boolean) {
  const { row } = await openModels(page, isMobile);
  await row.click();
  const dialog = voiceDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Wait for both the fresh baseline and the listening reservation before publishing anything. */
async function listen(page: Page) {
  await speaker(page).click();
  await expect(stopListening(page)).toHaveAttribute("aria-pressed", "true");
  await expect(playback(page)).toContainText("Reading new replies with Grok");
  await expect(pause(page)).toHaveCount(0);
}

/** A reload may require an audio gesture, but must not require a second speaker opt-in. */
async function restored(page: Page) {
  await expect(stopListening(page)).toHaveAttribute("aria-pressed", "true");
  await expect(playback(page)).toContainText(
    /Reading new replies with Grok|Tap to resume/,
  );
  const resume = button(actions(page), "Tap to resume");
  if (await resume.isVisible()) await resume.click();
  await expect(playback(page)).toContainText("Reading new replies with Grok");
  await expect(pause(page)).toHaveCount(0);
}

/** Check one real action row, including button order, touch targets and the absence of extra surfaces. */
async function checkControls(page: Page, channel: boolean, playing = false) {
  await expect(page.locator(".readback-toggle")).toHaveCount(1);
  await expect(
    page.locator(".readback-bar,.readback-reply,.readback-member"),
  ).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const labels = [
    ...(!channel ? ["Attach files"] : []),
    playing ? "Stop reading new replies" : "Read new replies aloud with Grok",
    ...(playing ? ["Pause playback"] : []),
    ...(!channel ? ["Hold to record a message"] : []),
    "Send message",
  ];
  const buttons = actions(page).getByRole("button");
  await expect(buttons).toHaveCount(labels.length);
  expect(
    await buttons.evaluateAll((items) =>
      items.map((item) => item.getAttribute("aria-label")),
    ),
  ).toEqual(labels);
  await expect(actions(page).locator('button[type="submit"]')).toHaveCount(1);
  await expect(button(actions(page), "Send message")).toHaveAttribute(
    "type",
    "submit",
  );
  await expect(playback(page)).toHaveClass(/sr-only/);
  const layout = await actions(page).evaluate((row) => {
    const buttons = Array.from(row.querySelectorAll("button"), (button) =>
      button.getBoundingClientRect(),
    );
    const field = row
      .closest("form")!
      .querySelector("textarea")!
      .getBoundingClientRect();
    const help = row.querySelector("p")!.getBoundingClientRect();
    return {
      fieldWidth: field.width,
      fits: buttons.every(
        (box, index) =>
          box.width >= (innerWidth <= 650 ? 40 : 38) &&
          box.height >= 38 &&
          box.right <= innerWidth &&
          box.bottom <= innerHeight &&
          box.left >= (buttons[index - 1]?.right ?? help.right) &&
          (box.top >= field.bottom || box.left >= field.right) &&
          Math.abs(
            box.top + box.height / 2 - buttons[0]!.top - buttons[0]!.height / 2,
          ) < 1,
      ),
    };
  });
  expect(layout.fits).toBe(true);
  expect(layout.fieldWidth).toBeGreaterThanOrEqual(70);
}

/** Check actual sizing, including the scrollable dialog viewport and narrow identity rows. */
async function fits(page: Page) {
  await settled(page);
  expect(
    await page.evaluate(() =>
      [
        document.documentElement,
        ...document.querySelectorAll<HTMLElement>(
          ".chat-mobile-header,.channel-head,.chat-footer,.chat-composer,.chat-composer-actions,.dialog-body,.readback-dialog,.readback-notice,.chat-page,.channel-chat,.chat-emoji-suggestions",
        ),
      ]
        .filter(
          (element) =>
            element.clientWidth > 0 &&
            element.scrollWidth > element.clientWidth + 1,
        )
        .map((element) => element.className),
    ),
  ).toEqual([]);
}

test("@desktop @phone configure Voice inside a Claude teammate's Model settings and preserve unsaved drafts", async ({
  page,
  context,
  isMobile,
}, info) => {
  const { state } = await readbackWorkspace(context);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/team/avery");
  const draft = draftFor(page);
  await expect(speaker(page)).toBeEnabled();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  const mine = page.getByRole("article", { name: "You said", exact: true });
  await expect(mine.locator(".chat-message-meta strong")).toHaveText("You");
  await expect(mine.locator(".chat-message-meta time")).toHaveAttribute(
    "datetime",
    state.messages[0]!.createdAt,
  );
  const original = page.getByRole("article", {
    name: "Avery said",
    exact: true,
  });
  await expect(original.locator("em")).toHaveText("waves");
  await expect(page.locator(".chat-message-meta button")).toHaveCount(0);
  await fits(page);
  await checkControls(page, false);
  await page.screenshot({ path: info.outputPath("composer-idle.png") });

  await draft.fill("Keep this draft");
  const before = await actions(page).boundingBox();
  await speaker(page).click();
  await expect(notice(page)).toContainText(
    "Edit teammate → Model settings → Voice",
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(await actions(page).boundingBox()).toEqual(before);
  expect(state.sent).toEqual([]);
  expect(state.catalog).toEqual([]);
  const { editor, details, summary, models, row } = await openModels(
    page,
    isMobile,
  );
  await expect(row).toContainText("Choose a Grok voice");
  const model = models.getByRole("combobox", { name: "Model", exact: true });
  await expect(model).toContainText("Claude");
  await summary.evaluate((element) =>
    element.scrollIntoView({ block: "start" }),
  );
  await expect(row).toBeInViewport();
  await fits(page);
  await page.screenshot({ path: info.outputPath("model-settings.png") });

  const name = editor.getByRole("textbox", {
    name: "Teammate name",
    exact: true,
  });
  await name.fill("Unsaved name");
  const effort = models.getByRole("combobox", {
    name: "Effort level",
    exact: true,
  });
  await effort.click();
  await page.getByRole("option", { name: "Medium", exact: true }).click();
  await row.focus();
  await page.keyboard.press("Enter");
  const dialog = voiceDialog(page);
  await expect(dialog).toContainText("API charges");
  await expect(dialog).toContainText("even if a different provider wrote it");
  const rewrite = rewriteActions(dialog);
  await expect(rewrite).not.toBeChecked();
  const connection = dialog.getByRole("combobox", { name: "Grok connection" });
  await expect(connection).toContainText("Choose a connection");
  expect(state.catalog).toEqual([]);
  await connection.click();
  await expect(
    page.getByRole("option", { name: "Grok API · xAI key", exact: true }),
  ).toBeVisible();
  await page.getByRole("option", { name: "Grok plan", exact: true }).click();
  await expect(connection).toHaveText("Grok plan · Connected");
  const voice = dialog.getByRole("combobox", { name: "Voice", exact: true });
  await voice.click();
  await page.getByRole("option", { name: /Harbor/ }).click();
  await expect(button(dialog, "Save voice")).toBeDisabled();
  expect(state.played).toEqual([]);
  expect(state.previews).toEqual([]);
  await rewrite.focus();
  await page.keyboard.press("Space");
  await expect(rewrite).toBeChecked();
  await expect(button(dialog, "Save voice")).toBeDisabled();
  await fits(page);
  await page.screenshot({ path: info.outputPath("voice-setup.png") });
  await button(dialog, "Preview").click();
  await expect(button(dialog, "Save voice")).toBeEnabled();
  expect(state.previews).toEqual([
    { provider: "grok", voiceId: "demo.custom-1" },
  ]);
  await button(dialog, "Stop preview").click();
  await button(dialog, "Save voice").click();
  await expect(details).toHaveJSProperty("open", true);
  await expect(row).toBeFocused();
  await expect(name).toHaveValue("Unsaved name");
  await expect(model).toContainText("Claude");
  await expect(effort).toContainText("Medium");
  await expect(row).toContainText("Harbor · Grok plan");
  expect(state.profileWrites).toBe(0);
  expect(state.settings[0]).toMatchObject({
    agentId: "avery",
    provider: "grok",
    voiceId: "demo.custom-1",
    rewriteActions: true,
  });
  // Replace the saved voice twice, retaining both the opt-in and the surrounding draft.
  for (const [label, voiceId] of [
    ["Willow", "demo_2"],
    ["Harbor", "demo.custom-1"],
  ] as const) {
    const revision = state.settings[0]!.revision;
    await row.click();
    await expect(button(dialog, "Save voice")).toBeDisabled();
    await voice.click();
    await page.getByRole("option", { name: new RegExp(label) }).click();
    await expect(dialog).toContainText("Preview is optional");
    await expect(button(dialog, "Preview")).toBeEnabled();
    await expect(button(dialog, "Save voice")).toBeEnabled();
    await button(dialog, "Save voice").press("Enter");
    await expect(row).toBeFocused();
    await expect(row).toContainText(label + " · Grok plan");
    expect(state.settings[0]).toMatchObject({
      provider: "grok",
      voiceId,
      rewriteActions: true,
    });
    expect(state.settings[0]!.revision).not.toBe(revision);
    expect(state.previews).toHaveLength(1);
  }
  await row.click();
  await connection.click();
  await page
    .getByRole("option", { name: "Grok API · xAI key", exact: true })
    .click();
  await voice.click();
  await page.getByRole("option", { name: /Harbor/ }).click();
  await expect(dialog).toContainText(
    "Preview this voice before changing connections.",
  );
  await expect(button(dialog, "Save voice")).toBeDisabled();
  await button(dialog, "Cancel").click();
  await expect(row).toBeFocused();
  await expect(name).toHaveValue("Unsaved name");
  await expect(effort).toContainText("Medium");
  await button(editor, "Cancel").click();
  if (isMobile) await button(page, "Details").click();
  await expect(draft).toHaveValue("Keep this draft");
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(state.profileWrites).toBe(0);
  expect(state.sent).toEqual([]);
  expect(state.played).toEqual([]);
  expect(state.previews).toHaveLength(1);
  expect(state.reservations).toEqual([]);
  expect(state.external).toEqual([]);
  expect(errors).toEqual([]);
});

test("@desktop @phone save only Rewrite actions in first person without a preview or a billing change", async ({
  page,
  context,
  isMobile,
}) => {
  const { state } = await readbackWorkspace(context);
  const saved = setting("avery", "xai");
  state.settings.push(saved);
  await page.goto("/team/avery");
  const { row } = await openModels(page, isMobile);
  await row.click();
  const dialog = voiceDialog(page);
  const rewrite = rewriteActions(dialog);
  await expect(dialog.getByRole("switch")).toHaveCount(1);
  await expect(dialog).not.toContainText("Skip actions");
  await expect(rewrite).not.toBeChecked();
  await expect(rewrite).toHaveAccessibleDescription(
    /When off, playback skips.*\*waves\*.*I wave.*separate request.*saved model.*usage/,
  );
  await expect(dialog).toContainText("API usage is billed separately");
  const save = button(dialog, "Save voice");
  await expect(save).toBeDisabled();
  await rewrite.focus();
  await page.keyboard.press("Space");
  await expect(rewrite).toBeChecked();
  await expect(save).toBeEnabled();
  await fits(page);
  await save.click();
  await expect(row).toBeFocused();
  const enabled = state.settings[0]!;
  expect(enabled).toEqual({
    ...saved,
    revision: expect.any(String),
    rewriteActions: true,
  });
  expect(enabled.revision).not.toBe(saved.revision);
  await row.click();
  await expect(rewrite).toBeChecked();
  await expect(save).toBeDisabled();
  await dialog.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: /Willow/ }).click();
  await expect(save).toBeEnabled();
  await dialog.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: /Harbor/ }).click();
  await expect(save).toBeDisabled();
  await button(dialog, "Cancel").click();
  await row.click();
  await rewrite.focus();
  await page.keyboard.press("Space");
  await save.click();
  await expect(row).toBeFocused();
  expect(state.settings[0]).toEqual({ ...saved, revision: expect.any(String) });
  expect(state.previews).toEqual([]);
  expect(state.reservations).toEqual([]);
  expect(state.played).toEqual([]);
  expect(state.sent).toEqual([]);
  expect(state.profileWrites).toBe(0);
});

test("@desktop @phone listen only after a fresh baseline, pause, resume, stop for dictation and reset, and restore on reload", async ({
  page,
  context,
}, info) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  await page.goto("/team/avery");
  await expect(speaker(page)).toBeEnabled();
  expect(state.catalog).toEqual([]);
  expect(state.played).toEqual([]);
  state.messages.push(reply("Already saved before listening"));
  const reads = state.latestReads;
  await listen(page);
  expect(state.latestReads).toBeGreaterThan(reads);
  await expect(
    page.getByText("Already saved before listening", { exact: true }),
  ).toBeVisible();
  await button(page, "Load earlier messages").click();
  const earlier = page
    .getByRole("article", { name: "Avery said", exact: true })
    .filter({ hasText: "An earlier reply." });
  await expect(earlier).toBeVisible();
  await expect(earlier.locator(".chat-message-meta button")).toHaveCount(0);
  expect(state.played).toEqual([]);
  const draft = draftFor(page);
  await draft.fill("Which trail?");
  const one = reply("The ridge trail is open."),
    two = reply("The overlook is a short walk from there.");
  state.messages.push(reply("A user post", "user"), one, two);
  await expect(pause(page)).toBeVisible();
  await expect(playback(page)).toHaveText("Reading · Avery · 1 queued");
  await expect(draft).toBeFocused();
  expect(state.reservations).toEqual([
    {
      id: state.active,
      target: { agentId: "avery", revision: state.settings[0]!.revision },
    },
  ]);
  await fits(page);
  await checkControls(page, false, true);
  await page.screenshot({ path: info.outputPath("composer-active.png") });
  expect(state.played).toEqual([
    {
      agentId: "avery",
      messageId: one.id,
      revision: state.settings[0]!.revision,
      part: 0,
    },
  ]);
  await pause(page).focus();
  await page.keyboard.press("Enter");
  const resume = button(actions(page), "Resume playback");
  await expect(resume).toBeFocused();
  await expect(playback(page)).toHaveText("Paused · Avery · 1 queued");
  await expect(draft).toHaveValue("Which trail?");
  await page.keyboard.press("Space");
  await expect(pause(page)).toBeFocused();
  await expect
    .poll(() => state.played.map((item) => item.messageId), { timeout: 10000 })
    .toEqual([one.id, two.id]);
  await expect(pause(page)).toBeVisible();
  expect(state.sent).toEqual([]);
  const mic = button(actions(page), "Hold to record a message");
  await mic.focus();
  await page.keyboard.down("Space");
  await expect(page.locator("#voice-status")).toContainText(
    "Starting the microphone",
  );
  await expect(playback(page)).toBeEmpty();
  await expect(pause(page)).toHaveCount(0);
  await page.keyboard.up("Space");
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect(draft).toHaveValue("Which trail?");
  await expect.poll(() => state.active).toBeNull();
  await page.reload();
  await restored(page);
  expect(state.reservations).toHaveLength(2);
  expect(state.played).toHaveLength(2);
  state.messages.length = 0;
  await expect(
    page.getByRole("heading", { name: "Talk with Avery" }),
  ).toBeVisible();
  await expect(playback(page)).toBeEmpty();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(() => state.revoked)
    .toEqual(state.reservations.map(({ id }) => id));
  expect(state.played).toHaveLength(2);
  expect(state.external).toEqual([]);
});

test("@desktop @phone a remembered speaker waits for this teammate's voice and fresh baseline, and off survives reload", async ({
  page,
  context,
  isMobile,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"), setting("blake", "xai"));
  async function switchTo(name: string) {
    if (isMobile) await page.locator(".chat-mobile-back").click();
    else
      await page
        .getByRole("navigation", { name: "Workspace", exact: true })
        .getByRole("link", { name: "Your team" })
        .click();
    await page
      .locator(".agent-grid")
      .getByRole("link", { name: "Chat with " + name })
      .click();
    await expect(draftFor(page, name)).toBeVisible();
  }
  await page.goto("/team/avery");
  await listen(page);
  const id = state.active;
  await switchTo("Blake");
  await expect(speaker(page)).toBeEnabled();
  await expect.poll(() => state.revoked).toEqual([id]);
  expect(state.active).toBeNull();

  const away = reply("Saved while away");
  state.messages.push(away);
  let release!: () => void;
  state.settingsHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await switchTo("Avery");
  await expect(page.getByText(away.text, { exact: true })).toBeVisible();
  await expect(speaker(page)).toBeDisabled();
  expect(state.reservations).toHaveLength(1);
  const reads = state.latestReads;
  state.messages.push(reply("Saved while waiting for settings"));
  release();
  await restored(page);
  expect(state.latestReads).toBeGreaterThan(reads);
  expect(state.reservations).toHaveLength(2);
  expect(state.active).not.toBe(id);
  expect(state.played).toEqual([]);
  const next = reply("New after returning");
  state.messages.push(next);
  await expect(pause(page)).toBeVisible();
  expect(state.played.map((item) => item.messageId)).toEqual([next.id]);
  await stopListening(page).click();
  await expect.poll(() => state.active).toBeNull();
  await page.reload();
  await expect(speaker(page)).toBeEnabled();
  state.messages.push(reply("Still off"));
  await expect(page.getByText("Still off", { exact: true })).toBeVisible();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(state.reservations).toHaveLength(2);
  expect(state.played).toHaveLength(1);
  expect(state.previews).toEqual([]);
});

test("@desktop @phone only the remembered channel restores on return and reload with unchanged members", async ({
  page,
  context,
  isMobile,
}) => {
  const { state, channels } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"), setting("blake", "xai"));
  const room = channels.create("Trail plans");
  channels.create("Other plans");
  async function switchTo(name: string) {
    if (isMobile)
      await page.getByRole("link", { name: "Back to channels" }).click();
    await page
      .getByRole("navigation", { name: "Your channels" })
      .getByRole("link", { name: new RegExp(name) })
      .click();
    await expect(draftFor(page, name)).toBeVisible();
  }
  await page.goto("/channels/" + room.channel.id);
  await listen(page);
  await switchTo("Other plans");
  await expect(speaker(page)).toBeEnabled();
  await expect.poll(() => state.active).toBeNull();
  room.messages.push(message("While in another channel", "Blake"));
  await switchTo("Trail plans");
  await restored(page);
  expect(state.reservations).toHaveLength(2);
  expect(state.played).toEqual([]);
  await page.goto("/team/avery");
  await expect(speaker(page)).toBeEnabled();
  await page.goto("/channels/" + room.channel.id);
  await restored(page);
  room.activity.status = "running";
  await page.reload();
  await restored(page);
  expect(state.reservations).toHaveLength(4);
  const next = message("Just published", "Blake");
  room.messages.push(next);
  await expect(pause(page)).toBeVisible();
  expect(state.played).toEqual([
    {
      channelId: room.channel.id,
      revision: state.settings[1]!.revision,
      messageId: next.id,
      part: 0,
    },
  ]);
  room.channel.memberIds = ["avery"];
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => state.active).toBeNull();
  await page.reload();
  await expect(speaker(page)).toBeEnabled();
  room.messages.push(message("New roster", "Avery"));
  await expect(page.getByText("New roster", { exact: true })).toBeVisible();
  expect(state.reservations).toHaveLength(4);
  expect(state.played).toHaveLength(1);
});

test("@desktop @phone channel voices use actual senders in order, with no implicit voice for others", async ({
  page,
  context,
  isMobile,
}, info) => {
  const { state, channels } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"), setting("blake", "xai", 1));
  const room = channels.create("Trail plans");
  room.messages.push(message("Old public reply", "Avery"));
  await page.goto("/channels/" + room.channel.id);
  await expect(speaker(page)).toBeEnabled();
  await fits(page);
  await checkControls(page, true);
  const draft = draftFor(page, "Trail plans");
  await draft.fill("Plan the walk");
  await listen(page);
  await expect(draft).toHaveValue("Plan the walk");
  expect(channels.state.sends).toBe(0);
  expect(state.played).toEqual([]);
  await draft.press("Enter");
  await expect(pause(page)).toBeVisible();
  await expect(playback(page)).toHaveText("Reading · Avery · 1 queued");
  await expect(page.locator(".chat-message-meta button")).toHaveCount(0);
  expect(state.reservations).toEqual([
    {
      id: state.active,
      target: {
        channelId: room.channel.id,
        revision: room.channel.revision,
        voices: state.settings.map(({ agentId, revision }) => ({
          agentId,
          revision,
        })),
      },
    },
  ]);
  expect(state.played).toHaveLength(1);
  await fits(page);
  await checkControls(page, true, true);
  await page.screenshot({ path: info.outputPath("channel-playback.png") });
  // Let the native ended event advance one speaker without a second gesture.
  await expect(playback(page)).toHaveText("Reading · Blake", {
    timeout: 10000,
  });
  expect(state.played).toEqual(
    state.settings.map((voice, index) => ({
      channelId: room.channel.id,
      messageId: room.messages[index + 2]!.id,
      part: 0,
      revision: voice.revision,
    })),
  );
  await stopListening(page).click();
  await expect(playback(page)).toBeEmpty();
  await expect.poll(() => state.active).toBeNull();

  // A missing voice must not silence a configured member or borrow their voice.
  state.settings.pop();
  if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
  await page.reload();
  await listen(page);
  expect(state.reservations.at(-1)?.target).toEqual({
    channelId: room.channel.id,
    revision: room.channel.revision,
    voices: [{ agentId: "avery", revision: state.settings[0]!.revision }],
  });
  const configured = message("Only I have a voice.", "Avery");
  room.messages.push(message("Silent post", "Blake"), configured);
  await expect(playback(page)).toHaveText("Reading · Avery");
  await fits(page);
  await checkControls(page, true, true);
  expect(state.played.map(({ messageId }) => messageId)).toEqual([
    room.messages[2]!.id,
    room.messages[3]!.id,
    configured.id,
  ]);
  await stopListening(page).click();
  expect(channels.state.sends).toBe(1);
  expect(state.external).toEqual([]);
});

test("@phone a 320px draft, emoji suggestions and the five active actions fit together", async ({
  page,
  context,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  state.seconds = 8;
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/team/avery");
  await expect(speaker(page)).toBeEnabled();
  await fits(page);
  await checkControls(page, false);
  await listen(page);
  const draft = draftFor(page);
  await draft.fill("Trail ");
  state.messages.push(reply("A narrow screen"));
  await expect(pause(page)).toBeVisible();
  await draft.pressSequentially(":wav");
  const menu = page.getByRole("listbox", { name: "Emoji suggestions" });
  await expect(menu).toBeVisible();
  await fits(page);
  await checkControls(page, false, true);
  const box = await menu.boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(
    (await draft.boundingBox())!.y,
  );
  await draft.press("Escape");
  await expect(menu).toHaveCount(0);
  await pause(page).click();
  await expect(button(actions(page), "Resume playback")).toBeVisible();
  await stopListening(page).click();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect(draft).toHaveValue("Trail :wav");
  await expect.poll(() => state.active).toBeNull();
  expect(state.sent).toEqual([]);
});

test("@desktop @phone voice metadata and speech failures leave the composer usable and never select another connection", async ({
  page,
  context,
  isMobile,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  state.settingsFailed = true;
  let release!: () => void;
  state.settingsHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.goto("/team/avery");
  const draft = draftFor(page);
  await draft.fill("Keep writing");
  await expect(speaker(page)).toBeDisabled();
  await expect(speaker(page)).toHaveAttribute(
    "title",
    "Loading voice settings…",
  );
  release();
  await speaker(page).click();
  await expect(notice(page)).toContainText("Couldn’t load voice settings");
  expect(state.reservations).toEqual([]);
  const dialog = await openVoice(page, isMobile);
  await expect(dialog.getByRole("alert")).toContainText(
    "Couldn’t load voice settings",
  );
  state.settingsFailed = false;
  await button(dialog, "Try again").click();
  await expect(
    dialog.getByRole("combobox", { name: "Voice", exact: true }),
  ).toContainText("Harbor");
  await button(dialog, "Cancel").click();
  await button(
    page.getByRole("dialog", { name: "Edit teammate", exact: true }),
    "Cancel",
  ).click();
  if (isMobile) await button(page, "Details").click();
  state.failure = "READBACK_ACCESS";
  await listen(page);
  state.messages.push(reply("Permission required"));
  await expect(notice(page)).toContainText(
    "Check your plan or key permissions",
  );
  await expect(notice(page)).not.toContainText("HIDDEN UPSTREAM CONTENT");
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect(draft).toHaveValue("Keep writing");
  await expect.poll(() => state.active).toBeNull();
  expect(state.played).toHaveLength(1);
  expect(state.catalog).not.toContain("xai");
  expect(state.sent).toEqual([]);
});

test("@desktop @phone a saved Grok plan shows its connection and keeps the voice available for Preview", async ({
  page,
  context,
  isMobile,
}) => {
  const { state } = await readbackWorkspace(context);
  state.connections = ["grok"];
  state.settings.push(setting("avery", "grok"));
  await page.goto("/team/avery");
  const { row } = await openModels(page, isMobile);
  await expect(row).toContainText("Harbor · Grok plan");
  await row.click();
  const dialog = voiceDialog(page);
  await expectConnection(dialog, "Grok plan · Connected");
  await expect(
    dialog.getByRole("combobox", { name: "Voice", exact: true }),
  ).toContainText("Harbor");
  await expect(button(dialog, "Preview")).toBeEnabled();
  await expect(button(dialog, "Save voice")).toBeDisabled();
  await fits(page);
  // React Strict Mode can replay the dialog mount and repeat the catalog request.
  expect([...new Set(state.catalog)]).toEqual(["grok"]);
  expect(state.previews).toEqual([]);
  expect(state.played).toEqual([]);
});

test("@desktop @phone unsupported plan and disconnect never fall through to the other connection", async ({
  page,
  context,
  isMobile,
}) => {
  const { state } = await readbackWorkspace(context);
  state.connections = ["grok"];
  state.failure = "READBACK_ACCESS";
  await page.goto("/team/avery");
  const dialog = await openVoice(page, isMobile);
  await expectConnection(dialog, "Grok plan · Connected");
  await dialog.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: "Willow" }).click();
  await button(dialog, "Preview").click();
  await expect(dialog.getByRole("alert")).toContainText("Check your plan");
  await expect(dialog).not.toContainText("HIDDEN UPSTREAM CONTENT");
  await expect(button(dialog, "Save voice")).toBeDisabled();
  expect(state.previews).toEqual([{ provider: "grok", voiceId: "demo_2" }]);
  state.settings.push(setting("avery", "grok"));
  state.connections = ["xai"];
  await page.reload();
  await speaker(page).click();
  await expect(notice(page)).toContainText("Reconnect it in Model providers");
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(state.reservations).toEqual([]);
  await openVoice(page, isMobile);
  await expect(
    dialog.getByRole("combobox", { name: "Grok connection" }),
  ).toContainText("Grok plan · unavailable");
  await expect(button(dialog, "Save voice")).toBeDisabled();
  expect(state.catalog).not.toContain("xai");
  expect(state.previews).toHaveLength(1);
  expect(state.played).toEqual([]);
  await button(dialog, "Remove voice").click();
  await expect(dialog).toHaveCount(0);
  state.connections = [];
  await page.reload();
  await openVoice(page, isMobile);
  await expect(dialog).toContainText("Connect Grok or Grok API");
  await expect(button(dialog, "Model providers")).toBeVisible();
});

test("@desktop provider polling cannot choose a second billing path in an open editor", async ({
  page,
  context,
}) => {
  await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
  const { state } = await readbackWorkspace(context);
  state.connections = ["grok"];
  await page.goto("/team/avery");
  const dialog = await openVoice(page, false);
  const connection = dialog.getByRole("combobox", { name: "Grok connection" });
  await expectConnection(dialog, "Grok plan · Connected");
  state.connections = ["grok", "xai"];
  await page.clock.fastForward(61_000);
  await expect(connection).toContainText("Choose a connection");
  await connection.click();
  await page.getByRole("option", { name: "Grok plan", exact: true }).click();
  await expect(connection).toHaveText("Grok plan · Connected");
  await dialog.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: "Willow" }).click();

  state.connections = ["xai"];
  await page.clock.fastForward(61_000);
  await expect(connection).toContainText("Grok plan · unavailable");
  await expect(button(dialog, "Save voice")).toBeDisabled();
  expect(state.catalog).not.toContain("xai");
  expect(state.previews).toEqual([]);
  await connection.click();
  await expect(
    page.getByRole("option", { name: "Grok plan · unavailable" }),
  ).toBeDisabled();
  await page
    .getByRole("option", { name: "Grok API · xAI key", exact: true })
    .click();
  await expectConnection(dialog, "Grok API · xAI key · Connected");
  await expect(dialog).toContainText(
    "API usage is billed separately from a Grok plan.",
  );
  await expect(
    dialog.getByRole("combobox", { name: "Voice", exact: true }),
  ).toBeEnabled();
  await expect(button(dialog, "Preview")).toBeDisabled();
  expect(state.catalog.at(-1)).toBe("xai");
  expect(state.played).toEqual([]);
  expect(state.settings).toEqual([]);
});

test("@desktop a newly connected or last remaining provider still needs an explicit choice", async ({
  page,
  context,
}) => {
  await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
  const { state } = await readbackWorkspace(context);
  state.connections = [];
  await page.goto("/team/avery");
  const dialog = await openVoice(page, false);
  await expect(dialog).toContainText("Connect Grok or Grok API");
  const connection = dialog.getByRole("combobox", { name: "Grok connection" });
  for (const choices of [["grok"], ["grok", "xai"], ["xai"]] as const) {
    state.connections = [...choices];
    await page.clock.fastForward(61_000);
    await expect(connection).toContainText("Choose a connection");
    await connection.click();
    await expect(page.getByRole("option")).toHaveCount(choices.length);
    await page.keyboard.press("Escape");
    expect(state.catalog).toEqual([]);
  }
  await expect(button(dialog, "Save voice")).toBeDisabled();
  expect(state.previews).toEqual([]);
});

test("@desktop mute while generating, a late result and a hidden page cannot restart speech", async ({
  page,
  context,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  let release!: () => void;
  state.hold = new Promise((resolve) => {
    release = resolve;
  });
  await page.goto("/team/avery");
  await listen(page);
  state.messages.push(reply("Cancelled while preparing"));
  await expect.poll(() => state.played.length).toBe(1);
  await expect(playback(page)).toHaveText("Preparing Avery");
  await expect(pause(page)).toHaveCount(0);
  await stopListening(page).click();
  release();
  const reads = state.latestReads;
  await expect.poll(() => state.latestReads).toBeGreaterThan(reads);
  await expect(playback(page)).toBeEmpty();
  await expect.poll(() => state.active).toBeNull();
  await listen(page);
  const next = reply("New after restart");
  state.messages.push(next);
  await expect(pause(page)).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect(pause(page)).toHaveCount(0);
  await expect.poll(() => state.active).toBeNull();
  expect(state.played).toHaveLength(2);
  expect(state.played[1]?.messageId).toBe(next.id);
});

test("@desktop @phone resume a browser-blocked start without a premature or duplicate speech call", async ({
  context,
  page,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "xai"));
  // Simulate only the first denied gesture. Decode and play with the real Web Audio implementation.
  await context.addInitScript(() => {
    const resume = AudioContext.prototype.resume;
    AudioContext.prototype.resume = async function () {
      AudioContext.prototype.resume = resume;
      await this.suspend();
      throw new DOMException("Synthetic autoplay denial", "NotAllowedError");
    };
  });
  await page.goto("/team/avery");
  await speaker(page).click();
  const resume = button(actions(page), "Tap to resume");
  const played: string[] = [];
  for (const text of ["Waiting for permission", "Waiting again after reload"]) {
    if (played.length) await page.reload();
    await expect(resume).toBeVisible();
    await expect(stopListening(page)).toHaveAttribute("aria-pressed", "true");
    const pending = reply(text);
    state.messages.push(pending);
    await expect(
      page
        .getByRole("article", { name: "Avery said", exact: true })
        .filter({ hasText: pending.text }),
    ).toBeVisible();
    expect(state.played.map(({ messageId }) => messageId)).toEqual(played);
    await fits(page);
    await resume.click();
    await expect(pause(page)).toBeVisible();
    played.push(pending.id);
    expect(state.played.map(({ messageId }) => messageId)).toEqual(played);
  }
  expect(state.reservations).toHaveLength(2);
  await stopListening(page).click();
});

test("@desktop another window holding the origin lock blocks playback before synthesis", async ({
  page,
  context,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  // Keep the first tab's lock even if Chromium hides that tab while switching to the next.
  await page.goto("/team/avery");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        void navigator.locks.request("everything-readback", async () => {
          resolve();
          await new Promise<void>(() => {});
        });
      }),
  );
  const other = await context.newPage();
  await other.goto("/team/avery");
  await speaker(other).click();
  await expect(notice(other)).toContainText("other tab");
  expect(state.played).toEqual([]);
  expect(state.reservations).toEqual([]);
  const keys = await other.evaluate(() => Object.keys(localStorage));
  expect(keys).not.toContainEqual(
    expect.stringMatching(/^everything-readback-listening:/),
  );
  await page.close();
  // Chromium can finish releasing the closed tab's lock after close() returns.
  await other.bringToFront();
  await other.waitForFunction(async () => {
    const { held } = await navigator.locks.query();
    return (
      document.visibilityState === "visible" &&
      held?.every(({ name }) => name !== "everything-readback")
    );
  });
  await listen(other);
  state.messages.push(reply("Lock released"));
  await expect(pause(other)).toBeVisible();
  expect(state.played).toHaveLength(1);
  await stopListening(other).click();
});

test("@desktop navigation discards pending work, return starts fresh and logout revokes the new listener", async ({
  page,
  context,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  await context.route("**/v1/session/logout", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.goto("/team/avery");
  let release!: () => void;
  state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await listen(page);
  state.messages.push(reply("Leaving the page"));
  await expect.poll(() => state.played.length).toBe(1);
  await page
    .getByRole("navigation", { name: "Workspace", exact: true })
    .getByRole("link", { name: "Your team" })
    .click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(
    page.getByRole("heading", { name: "Your team", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".chat-composer")).toHaveCount(0);
  await expect.poll(() => state.active).toBeNull();
  release();
  state.messages.push(reply("Published before returning"));
  await page.goBack();
  await restored(page);
  expect(state.reservations).toHaveLength(2);
  expect(state.active).toBe(state.reservations[1]!.id);
  expect(state.played).toHaveLength(1);
  await page
    .locator(".desktop-workspace-actions")
    .getByRole("button", { name: "Sign out" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Welcome back." }),
  ).toBeVisible();
  await expect.poll(() => state.active).toBeNull();
  expect(state.revoked).toEqual(state.reservations.map(({ id }) => id));
  await expect(playback(page)).toHaveCount(0);
  // The same route and voice revision belong to a different signed-in account now.
  await context.route("**/v1/session", (route) =>
    route.fulfill({
      json: { profile: { subject: "second-owner", displayName: "Demo owner" } },
    }),
  );
  await page.goto("/team/avery");
  await expect(speaker(page)).toBeEnabled();
  state.messages.push(reply("Another account"));
  await expect(
    page.getByText("Another account", { exact: true }),
  ).toBeVisible();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(state.reservations).toHaveLength(2);
  expect(state.played).toHaveLength(1);
  expect(state.external).toEqual([]);
});

test("@desktop @phone show expressive replies as ordinary Markdown across history, reload and channel posts", async ({
  page,
  context,
}) => {
  const { state, channels } = await readbackWorkspace(context);
  const user = "I wrote [pause] <soft>these words</soft>.";
  const prose =
    "Wait… [pause] <whisper>Did you hear that?</whisper> *leans in* 🌙";
  const example = [
    "<slow>",
    "**Goodnight.** [chuckle] Check [the map](#map).",
    "</slow>",
    "",
    "Examples include `[pause]`, \\[sigh] and [pause](#example).",
    "",
    "~~~text",
    "<whisper>Literal [pause]</whisper>",
    "~~~",
  ].join("\n");
  state.messages = [reply(user, "user"), reply(prose), reply(example)];
  state.older = [
    reply("<slow><soft>Earlier **words**</soft></slow> [breath] stay visible."),
  ];
  await page.goto("/team/avery");
  const mine = page.getByRole("article", { name: "You said" });
  const teammate = page.getByRole("article", { name: "Avery said" });
  const clean = teammate
    .filter({ hasText: "Did you hear" })
    .locator(".chat-markdown");
  const literals = teammate.filter({ hasText: "Goodnight." });
  async function checkMessages() {
    await expect(mine).toContainText(user);
    await expect(clean).toHaveText("Wait… Did you hear that? leans in 🌙");
    await expect(clean.locator("em")).toHaveText("leans in");
    expect(await clean.ariaSnapshot()).not.toMatch(/pause|whisper/);
    await expect(literals.locator(".chat-markdown strong")).toHaveText(
      "Goodnight.",
    );
    await expect(
      literals.getByRole("link", { name: "the map" }),
    ).toHaveAttribute("href", "#map");
    await expect(literals.getByRole("link", { name: "pause" })).toHaveAttribute(
      "href",
      "#example",
    );
    await expect(literals).toContainText(
      "Examples include [pause], [sigh] and pause.",
    );
    await expect(literals.locator('[aria-label="Code block"]')).toHaveText(
      "<whisper>Literal [pause]</whisper>",
    );
    await expect(literals).not.toContainText("[chuckle]");
    await expect(literals).not.toContainText("<slow>");
    await expect(teammate.locator(".chat-message-meta button")).toHaveCount(0);
    await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  }
  await checkMessages();
  await button(page, "Load earlier messages").click();
  const earlier = teammate.filter({ hasText: "Earlier words" });
  await expect(earlier.locator(".chat-markdown")).toHaveText(
    "Earlier words stay visible.",
  );
  await expect(earlier.locator(".chat-markdown strong")).toHaveText("words");
  await fits(page);
  await page.reload();
  await checkMessages();
  const room = channels.create("Night walk");
  room.messages.push(
    message(user),
    message(prose, "Avery"),
    message(example, "Avery"),
  );
  await page.goto("/channels/" + room.channel.id);
  await checkMessages();
  await fits(page);
  expect(state.reservations).toEqual([]);
  expect(state.played).toEqual([]);
  expect(state.external).toEqual([]);
});

test("@desktop @phone the first written turn follows activation, mute and a failed listening attempt", async ({
  page,
  context,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  let release!: () => void;
  state.activationHold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.goto("/team/avery");
  const draft = page.getByRole("textbox", {
    name: "Message Avery",
    exact: true,
  });
  await draft.fill("While listening");
  await speaker(page).click();
  await draft.press("Enter");
  await expect.poll(() => state.renewals.length).toBe(1);
  expect(state.sent).toEqual([]);
  release();
  const id = state.reservations[0]!.id;
  await expect
    .poll(() => state.sent)
    .toEqual([{ text: "While listening", listening: id }]);
  await expect(draft).toHaveValue("");
  await draft.fill("After mute");
  await stopListening(page).click();
  await draft.press("Enter");
  await expect
    .poll(() => state.sent.at(-1))
    .toEqual({ text: "After mute", listening: null });
  expect(state.revoked).toEqual([id]);
  await expect(draft).toHaveValue("");
  state.activationFailed = true;
  await speaker(page).click();
  await expect(notice(page)).toContainText("Listening stopped");
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await draft.fill("Writing still works");
  await draft.press("Enter");
  await expect
    .poll(() => state.sent.at(-1))
    .toEqual({ text: "Writing still works", listening: null });
  state.activationFailed = false;
  await page.reload();
  await expect(speaker(page)).toBeEnabled();
  const reads = state.latestReads;
  await expect.poll(() => state.latestReads).toBeGreaterThan(reads);
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(state.reservations).toHaveLength(2);
  expect(state.played).toEqual([]);
  expect(state.previews).toEqual([]);
  expect(state.external).toEqual([]);
});
