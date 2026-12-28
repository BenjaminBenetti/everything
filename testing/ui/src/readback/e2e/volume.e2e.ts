import { expect, test, type Page } from "@playwright/test";
import {
  readbackWorkspace,
  reply,
  setting,
} from "../fixture/readback-workspace.js";

const speaker = (page: Page) => page.locator(".readback-toggle");
const volume = (page: Page) =>
  page.getByRole("slider", { name: "Readback volume", exact: true });
const touch = {
  pointerId: 7,
  pointerType: "touch",
  isPrimary: true,
  button: 0,
};

/** Hold without a native menu, then deliver the extra events some touch browsers generate. */
async function holdSpeaker(page: Page) {
  const button = speaker(page);
  await button.dispatchEvent("pointerdown", { ...touch, buttons: 1 });
  await expect(volume(page)).toBeVisible();
  await button.dispatchEvent("contextmenu");
  await button.dispatchEvent("pointerup", touch);
  await button.dispatchEvent("click", { detail: 1 });
  await expect(volume(page)).toBeFocused();
}

test("@desktop right-click and keyboard volume leave the draft and listening alone", async ({
  page,
  context,
}) => {
  const { state, channels } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  await page.goto("/team/avery");
  const draft = page.getByRole("textbox", { name: "Message Avery" });
  const button = speaker(page);
  const slider = volume(page);
  await draft.fill("Keep this draft");
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute(
    "title",
    /Right-click.*long-press.*Shift\+F10/,
  );
  await expect(button).toHaveAccessibleDescription(/Shift\+F10/);
  await button.click({ button: "right" });
  await expect(slider).toBeFocused();
  await expect(slider).toHaveValue("100");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await slider.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "0%");
  await slider.press("End");
  await slider.press("ArrowLeft");
  await expect(slider).toHaveValue("99");
  await slider.press("Enter");
  await slider.press("Space");
  await slider.press("Escape");
  await expect(slider).toBeHidden();
  await expect(button).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Hold to record a message" }),
  ).toBeFocused();
  await button.press("Shift+F10");
  await expect(slider).toBeFocused();
  await expect(slider).toHaveAttribute("aria-valuetext", "99%");
  await draft.focus();
  await expect(slider).toBeHidden();
  await button.press("ContextMenu");
  await expect(slider).toBeFocused();
  await draft.click();
  await expect(slider).toBeHidden();
  await expect(draft).toHaveValue("Keep this draft");
  await expect(button).toHaveAttribute("aria-pressed", "false");

  const room = channels.create("Trail plans");
  await page.goto("/channels/" + room.channel.id);
  await button.click({ button: "right" });
  await expect(slider).toHaveValue("99");
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(slider).toBeHidden();
  await expect(button).toHaveAttribute("aria-pressed", "false");
  expect(channels.state.sends).toBe(0);
  expect(state.sent).toEqual([]);
  expect(state.reservations).toEqual([]);
  expect(state.previews).toEqual([]);
  expect(state.played).toEqual([]);
  expect(state.external).toEqual([]);
});

test("@phone a hold fits above the speaker at 320px and the next tap still toggles", async ({
  page,
  context,
}) => {
  const { state, channels } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  const room = channels.create("Trail plans");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/channels/" + room.channel.id);
  const button = speaker(page);
  await expect(button).toBeEnabled();
  await button.tap({ trial: true });
  const before = await button.boundingBox();
  await button.dispatchEvent("pointerdown", touch);
  await button.dispatchEvent("pointermove", { ...touch, clientX: 24 });
  await button.dispatchEvent("pointerup", touch);
  await button.dispatchEvent("click", { detail: 1 });
  await button.dispatchEvent("pointerdown", touch);
  await button.dispatchEvent("pointercancel", touch);
  await expect(volume(page)).toBeHidden();
  await holdSpeaker(page);
  const panel = page.locator(".readback-volume");
  await expect(panel).toBeInViewport({ ratio: 1 });
  const box = await panel.boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(before!.y);
  expect(await button.boundingBox()).toEqual(before);
  await expect(button).toHaveAttribute("aria-pressed", "false");
  expect(state.reservations).toEqual([]);
  await button.tap();
  await expect(volume(page)).toBeHidden();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => state.active).not.toBeNull();
  await button.tap();
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => state.active).toBeNull();
  expect(state.reservations).toHaveLength(1);
  expect(state.played).toEqual([]);
  expect(channels.state.sends).toBe(0);
});

test("@desktop @phone live and paused gain changes keep one reply and reload restores volume and listening without replay", async ({
  page,
  context,
  isMobile,
}) => {
  const { state } = await readbackWorkspace(context);
  state.settings.push(setting("avery", "grok"));
  state.seconds = 20;
  // Observe the real Web Audio graph while the fixture supplies only silent MP3 frames.
  await context.addInitScript(() => {
    const gains: GainNode[] = [];
    const create = AudioContext.prototype.createGain;
    AudioContext.prototype.createGain = function () {
      const node = create.call(this);
      gains.push(node);
      return node;
    };
    Object.defineProperty(window, "readbackGains", {
      get: () => gains.map((node) => node.gain.value),
    });
  });
  const gains = () => page.evaluate(() => Reflect.get(window, "readbackGains"));
  const button = speaker(page);
  const slider = volume(page);
  const open = () =>
    isMobile ? holdSpeaker(page) : button.click({ button: "right" });
  await page.goto("/team/avery");
  await expect(button).toBeEnabled();
  await button.press("Enter");
  await expect(page.locator(".readback-status")).toContainText(
    "Reading new replies",
  );
  const active = state.active;
  state.messages.push(reply("Keep reading this reply."));
  const pause = page.getByRole("button", { name: "Pause playback" });
  await expect(pause).toBeVisible();
  await open();
  await slider.press("Home");
  await expect.poll(gains).toEqual([0]);
  await expect(page.locator(".readback-volume")).toContainText(
    "Listening stays on",
  );
  await slider.fill("25");
  await expect.poll(gains).toEqual([0.25]);
  await expect(pause).toBeVisible();
  await pause.click();
  const resume = page.getByRole("button", { name: "Resume playback" });
  await expect(resume).toBeVisible();
  await open();
  await slider.fill("50");
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(pause).toBeVisible();
  await expect.poll(gains).toEqual([0.5]);
  await expect(button).toHaveAttribute("aria-pressed", "true");
  expect(state.active).toBe(active);
  expect(state.revoked).toEqual([]);
  expect(state.sent).toEqual([]);
  expect(state.previews).toEqual([]);
  expect(state.played).toHaveLength(1);

  await page.reload();
  await expect(button).toBeEnabled();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".readback-status")).toContainText(
    /Reading new replies|Tap to resume/,
  );
  await open();
  await expect(slider).toHaveValue("50");
  expect(await gains()).toEqual([0.5]);
  expect(state.reservations).toHaveLength(2);
  expect(state.active).toBe(state.reservations[1]!.id);
  expect(state.active).not.toBe(active);
  expect(state.played).toHaveLength(1);
  expect(state.external).toEqual([]);
});
