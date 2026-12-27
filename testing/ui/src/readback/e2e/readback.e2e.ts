import { expect, test, type Page } from "@playwright/test";
import { message } from "../../channel/fixture/channel-workspace.js";
import { settled } from "../../conversation/fixture/teammate-activity.js";
import {
  readbackWorkspace,
  reply,
  setting,
} from "../fixture/readback-workspace.js";

const speaker = (page: Page) =>
  page.getByRole("button", { name: "Read new replies aloud with Grok" });
const stopListening = (page: Page) =>
  page.getByRole("button", { name: "Stop reading new replies" });
const playback = (page: Page) =>
  page.getByRole("group", { name: "Reply playback" });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

/** Check actual sizing, including the scrollable dialog viewport and narrow identity rows. */
async function fits(page: Page) {
  await settled(page);
  expect(
    await page.evaluate(() =>
      [
        document.documentElement,
        ...document.querySelectorAll<HTMLElement>(
          ".chat-mobile-header,.channel-head,.chat-footer,.dialog-body,.readback-dialog,.readback-bar,.chat-page,.channel-chat",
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

test("@desktop @phone edit a Claude teammate's Grok voice, preview, preserve drafts and replay", async ({
  page,
  context,
  isMobile,
}, info) => {
  const { state } = await readbackWorkspace(context);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/team/avery");
  const draft = page.getByRole("textbox", {
    name: "Message Avery",
    exact: true,
  });
  await expect(speaker(page)).toBeEnabled();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect(
    page.getByRole("article", { name: "You said" }).getByRole("button"),
  ).toHaveCount(0);
  const original = page.getByRole("article", { name: "Avery said" });
  await expect(original.locator("em")).toHaveText("waves");
  await fits(page);
  await page.screenshot({ path: info.outputPath("chat-controls.png") });
  await draft.fill("Keep this draft");
  if (isMobile) await button(page, "Details").click();
  await expect(page.locator(".chat-teammate-card")).toContainText("Claude");
  await button(page, "Edit Avery").click();
  const name = page.getByRole("textbox", { name: "Teammate name" });
  await name.fill("Unsaved name");
  const row = page.getByRole("button", { name: /^Voice/ });
  await row.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Voice", exact: true });
  await expect(dialog).toContainText("API charges");
  const skip = dialog.getByRole("switch", { name: "Skip actions" });
  await expect(skip).toBeChecked();
  const connection = dialog.getByRole("combobox", { name: "Grok connection" });
  await expect(connection).toContainText("Choose a connection");
  expect(state.catalog).toEqual([]);
  await connection.click();
  await page.getByRole("option", { name: "Grok sign-in" }).click();
  const voice = dialog.getByRole("combobox", { name: "Voice", exact: true });
  await voice.click();
  await page.getByRole("option", { name: /Harbor/ }).click();
  await expect(button(page, "Save voice")).toBeDisabled();
  expect(state.played).toEqual([]);
  expect(state.previews).toEqual([]);
  await skip.focus();
  await page.keyboard.press("Space");
  await expect(skip).not.toBeChecked();
  await fits(page);
  await page.screenshot({ path: info.outputPath("voice-setup.png") });
  await button(page, "Preview").click();
  await expect(button(page, "Save voice")).toBeEnabled();
  expect(state.previews).toEqual([
    { provider: "grok", voiceId: "demo.custom-1" },
  ]);
  await button(page, "Stop preview").click();
  await button(page, "Save voice").click();
  await expect(name).toHaveValue("Unsaved name");
  await expect(row).toContainText("Harbor");
  expect(state.profileWrites).toBe(0);
  expect(state.settings[0]).toMatchObject({
    agentId: "avery",
    provider: "grok",
    voiceId: "demo.custom-1",
    skipActions: false,
  });
  await button(page, "Cancel").click();
  if (isMobile) await button(page, "Details").click();
  await expect(draft).toHaveValue("Keep this draft");
  expect(state.played).toEqual([]);
  expect(state.previews).toHaveLength(1);
  await button(page, "Load earlier messages").click();
  const earlier = page
    .getByRole("article")
    .filter({ hasText: "An earlier reply." });
  await earlier
    .getByRole("button", { name: "Read this reply aloud with Grok" })
    .click();
  await button(page, "Pause playback").focus();
  await page.keyboard.press("Enter");
  await expect(button(page, "Resume playback")).toBeFocused();
  await fits(page);
  await page.screenshot({ path: info.outputPath("manual-playback.png") });
  await button(page, "Resume playback").click();
  await button(page, "Stop playback").click();
  expect(state.played).toEqual([
    {
      agentId: "avery",
      messageId: state.older[0]!.id,
      part: 0,
      revision: state.settings[0]!.revision,
    },
  ]);
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  expect(state.reservations).toEqual([]);
  expect(state.external).toEqual([]);
  expect(errors).toEqual([]);
});

test("@desktop @phone listen after a fresh baseline, skip, stop for dictation, reset and reload", async ({
  page,
  context,
}, info) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  state.seconds = 8;
  await page.goto("/team/avery");
  await expect(speaker(page)).toBeEnabled();
  expect(state.catalog).toEqual([]);
  expect(state.played).toEqual([]);
  state.messages.push(reply("Already saved before listening"));
  await speaker(page).click();
  await expect(stopListening(page)).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Already saved before listening")).toBeVisible();
  await button(page, "Load earlier messages").click();
  await expect(page.getByText("An earlier reply.")).toBeVisible();
  expect(state.played).toEqual([]);
  const one = reply("First reply"),
    two = reply("Second reply");
  state.messages.push(reply("A user post", "user"), one, two);
  await expect(button(page, "Pause playback")).toBeVisible();
  await expect(playback(page)).toContainText("1 queued");
  expect(state.reservations).toEqual([
    {
      id: state.active,
      target: { agentId: "avery", revision: state.settings[0]!.revision },
    },
  ]);
  await fits(page);
  await page.screenshot({ path: info.outputPath("automatic-playback.png") });
  expect(state.played.map((item) => item.messageId)).toEqual([one.id]);
  await button(page, "Skip reply").click();
  await expect
    .poll(() => state.played.map((item) => item.messageId))
    .toEqual([one.id, two.id]);
  await expect(button(page, "Pause playback")).toBeVisible();
  const mic = button(page, "Hold to record a message");
  await mic.focus();
  await page.keyboard.down("Space");
  await expect(playback(page)).toHaveCount(0);
  await page.keyboard.up("Space");
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => state.active).toBeNull();
  await page.reload();
  await expect(speaker(page)).toBeEnabled();
  expect(state.played).toHaveLength(2);
  await speaker(page).click();
  await expect(playback(page)).toContainText("Reading new replies with Grok");
  state.messages.length = 0;
  await expect(
    page.getByRole("heading", { name: "Talk with Avery" }),
  ).toBeVisible();
  await expect(playback(page)).toHaveCount(0);
  await expect
    .poll(() => state.revoked)
    .toEqual(state.reservations.map(({ id }) => id));
  expect(state.played).toHaveLength(2);
  expect(state.external).toEqual([]);
});

test("@desktop @phone channel voices use actual senders in order, with no implicit voice for others", async ({
  page,
  context,
}, info) => {
  const { state, channels } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"), setting("blake", "xai", 1));
  const room = channels.create("Trail plans");
  room.messages.push(message("Old public reply", "Avery"));
  await page.goto("/channels/" + room.channel.id);
  await speaker(page).click();
  const roster = page.getByRole("dialog", { name: "Channel voices" });
  expect(state.reservations).toEqual([]);
  await expect(roster).toContainText("Harbor · Grok sign-in");
  await expect(roster).toContainText("Willow · Grok API");
  await fits(page);
  await page.screenshot({ path: info.outputPath("channel-voices.png") });
  const baseline = page.waitForResponse((response) =>
    response.url().endsWith("/channels/" + room.channel.id + "/messages"),
  );
  await button(page, "Read new replies").click();
  await baseline;
  await expect(stopListening(page)).toBeVisible();
  expect(state.played).toEqual([]);
  const draft = page.getByRole("textbox", { name: "Message Trail plans" });
  await draft.fill("Plan the walk");
  await draft.press("Enter");
  await expect(button(page, "Pause playback")).toBeVisible();
  await expect(playback(page)).toContainText("Avery");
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
  await page.screenshot({ path: info.outputPath("channel-playback.png") });
  // Let the native ended event advance one speaker without a second gesture.
  await expect(playback(page)).toContainText("Blake", { timeout: 10000 });
  expect(state.played).toEqual(
    state.settings.map((voice, index) => ({
      channelId: room.channel.id,
      messageId: room.messages[index + 2]!.id,
      part: 0,
      revision: voice.revision,
    })),
  );
  await stopListening(page).click();
  await expect(playback(page)).toHaveCount(0);
  await expect.poll(() => state.active).toBeNull();
  state.settings.pop();
  await page.reload();
  await speaker(page).click();
  await expect(roster.getByRole("button", { name: /Blake/ })).toContainText(
    "Set up voice",
  );
  expect(state.played).toHaveLength(2);
  expect(state.external).toEqual([]);
});

test("@desktop @phone unsupported plan and disconnect never fall through to the other connection", async ({
  page,
  context,
}) => {
  const { state } = await readbackWorkspace(context);
  state.connections = ["grok"];
  state.failure = "READBACK_ACCESS";
  await page.goto("/team/avery");
  await speaker(page).click();
  const dialog = page.getByRole("dialog", { name: "Voice", exact: true });
  await expect(
    dialog.getByRole("combobox", { name: "Grok connection" }),
  ).toContainText("Grok sign-in");
  await dialog.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: "Willow" }).click();
  await button(page, "Preview").click();
  await expect(dialog.getByRole("alert")).toContainText("Check your plan");
  await expect(dialog).not.toContainText("HIDDEN UPSTREAM CONTENT");
  await expect(button(page, "Save voice")).toBeDisabled();
  expect(state.previews).toEqual([{ provider: "grok", voiceId: "demo_2" }]);
  state.settings.push(setting("avery", "grok"));
  state.connections = ["xai"];
  await page.reload();
  await speaker(page).click();
  await expect(
    dialog.getByRole("combobox", { name: "Grok connection" }),
  ).toContainText("Grok sign-in · unavailable");
  expect(state.catalog).not.toContain("xai");
  expect(state.previews).toHaveLength(1);
  expect(state.played).toEqual([]);
  await button(page, "Remove voice").click();
  await expect(dialog).toHaveCount(0);
  state.connections = [];
  await page.reload();
  await speaker(page).click();
  await expect(dialog).toContainText("Connect Grok or Grok API");
  await expect(button(page, "Model providers")).toBeVisible();
});

test("@desktop provider polling cannot choose a second billing path in an open editor", async ({
  page,
  context,
}) => {
  await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
  const { state } = await readbackWorkspace(context);
  state.connections = ["grok"];
  await page.goto("/team/avery");
  await speaker(page).click();
  const dialog = page.getByRole("dialog", { name: "Voice", exact: true });
  const connection = dialog.getByRole("combobox", { name: "Grok connection" });
  await expect(connection).toContainText("Grok sign-in");
  state.connections = ["grok", "xai"];
  await page.clock.fastForward(61_000);
  await expect(connection).toContainText("Choose a connection");
  await connection.click();
  await page.getByRole("option", { name: "Grok sign-in" }).click();
  await dialog.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: "Willow" }).click();

  state.connections = ["xai"];
  await page.clock.fastForward(61_000);
  await expect(connection).toContainText("Grok sign-in · unavailable");
  await expect(button(page, "Save voice")).toBeDisabled();
  expect(state.catalog).not.toContain("xai");
  expect(state.previews).toEqual([]);
  await connection.click();
  await page.getByRole("option", { name: /Grok API/ }).click();
  await expect(
    dialog.getByRole("combobox", { name: "Voice", exact: true }),
  ).toBeEnabled();
  await expect(button(page, "Preview")).toBeDisabled();
  expect(state.catalog.at(-1)).toBe("xai");
  expect(state.played).toEqual([]);
  expect(state.settings).toEqual([]);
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
  const old = button(page, "Read this reply aloud with Grok");
  await old.click();
  await expect.poll(() => state.played.length).toBe(1);
  await button(page, "Stop playback").click();
  release();
  const reads = state.latestReads;
  await expect.poll(() => state.latestReads).toBeGreaterThan(reads);
  await expect(playback(page)).toHaveCount(0);
  await old.click();
  await expect(button(page, "Pause playback")).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(playback(page)).toHaveCount(0);
  expect(state.played).toHaveLength(2);
});

test("@desktop @phone resume a browser-blocked start without a premature or duplicate speech call", async ({
  context,
  page,
}, info) => {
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
  await button(page, "Read this reply aloud with Grok").click();
  await expect(button(page, "Tap to resume")).toBeVisible();
  expect(state.played).toEqual([]);
  await fits(page);
  await page.screenshot({ path: info.outputPath("resume-gesture.png") });
  await button(page, "Tap to resume").click();
  await expect(button(page, "Pause playback")).toBeVisible();
  expect(state.played).toHaveLength(1);
  await button(page, "Stop playback").click();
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
  await button(other, "Read this reply aloud with Grok").click();
  await expect(playback(other)).toContainText("other tab");
  expect(state.played).toEqual([]);
  await page.close();
  await button(other, "Read this reply aloud with Grok").click();
  await expect(button(other, "Pause playback")).toBeVisible();
  expect(state.played).toHaveLength(1);
  await button(other, "Stop playback").click();
});

test("@desktop in-app navigation and logout discard pending work and local listening", async ({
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
  await button(page, "Read this reply aloud with Grok").click();
  await expect.poll(() => state.played.length).toBe(1);
  await page
    .getByRole("navigation", { name: "Workspace", exact: true })
    .getByRole("link", { name: "Your team" })
    .click();
  await expect(page).toHaveURL(/\/team$/);
  release();
  await page.goBack();
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await expect(playback(page)).toHaveCount(0);
  await speaker(page).click();
  await expect(playback(page)).toContainText("Reading new replies with Grok");
  await page
    .locator(".desktop-workspace-actions")
    .getByRole("button", { name: "Sign out" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Welcome back." }),
  ).toBeVisible();
  expect(state.active).toBeNull();
  expect(state.revoked).toEqual(state.reservations.map(({ id }) => id));
  await expect(playback(page)).toHaveCount(0);
  expect(state.played).toHaveLength(1);
  expect(state.external).toEqual([]);
});

test("@desktop @phone show expressive replies as ordinary Markdown across history, reload and channel posts", async ({
  page,
  context,
}, info) => {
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
    await expect(
      literals.getByRole("button", { name: "Read this reply aloud with Grok" }),
    ).toHaveAttribute("aria-pressed", "false");
  }
  await checkMessages();
  await button(page, "Load earlier messages").click();
  const earlier = teammate.filter({ hasText: "Earlier words" });
  await expect(earlier.locator(".chat-markdown")).toHaveText(
    "Earlier words stay visible.",
  );
  await expect(earlier.locator(".chat-markdown strong")).toHaveText("words");
  await fits(page);
  await page.screenshot({ path: info.outputPath("cue-markdown.png") });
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
  await expect(playback(page).getByRole("status")).toContainText(
    "Listening stopped",
  );
  await expect(speaker(page)).toHaveAttribute("aria-pressed", "false");
  await draft.fill("Writing still works");
  await draft.press("Enter");
  await expect
    .poll(() => state.sent.at(-1))
    .toEqual({ text: "Writing still works", listening: null });
  expect(state.played).toEqual([]);
  expect(state.previews).toEqual([]);
  expect(state.external).toEqual([]);
});
