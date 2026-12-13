import { expect, test, type Locator, type Page } from "@playwright/test";
import { liveGateway } from "../../voice/fixture/live-gateway.js";
import { voiceWorkspace } from "../../voice/fixture/voice-workspace.js";

/** Open the real composer in a synthetic conversation, with a record of every submitted message. */
async function open(page: Page, streaming = false) {
  const state = await voiceWorkspace(page.context(), { streaming });
  await page.route("**/v1/settings/teammate-order", (route) =>
    route.fulfill({ json: { teammateIds: [] } }),
  );
  await page.route("**/v1/agents/*/jobs", (route) =>
    route.fulfill({ json: { jobs: [] } }),
  );
  await page.goto("/team/avery");
  const field = page.getByRole("textbox", {
    name: "Message Avery",
    exact: true,
  });
  const list = page.getByRole("listbox", { name: "Emoji suggestions" });
  await expect(field).toBeEnabled();
  await expect(page.locator(".voice-button")).toBeVisible();
  await field.focus();
  return { field, list, state };
}

/** Move the caret or select a range without dispatching a text edit. */
async function select(field: Locator, start: number, end = start) {
  await field.evaluate(
    (input: HTMLTextAreaElement, range) =>
      input.setSelectionRange(range.start, range.end),
    { start, end },
  );
}

/** The active option should be the only selected row, fully visible even in a scrolled menu. */
async function expectActive(field: Locator, list: Locator, name: string) {
  const option = list.getByRole("option", { selected: true });
  await expect(option).toHaveAccessibleName(name);
  await expect(field).toHaveAttribute(
    "aria-activedescendant",
    (await option.getAttribute("id"))!,
  );
  await expect(option).toBeInViewport({ ratio: 1 });
}

test("@desktop @phone choose an emoji in the middle of a message without moving focus or sending", async ({
  page,
  isMobile,
}, info) => {
  const { field, list, state } = await open(page);
  await field.fill("Nice work  today!");
  await select(field, 10);
  const top = (await field.boundingBox())!.y;
  await page.keyboard.type(":hea");
  await expect(list).toBeVisible();
  await expect(field).toHaveAttribute("aria-autocomplete", "list");
  await expect(field).toHaveAttribute(
    "aria-controls",
    (await list.getAttribute("id"))!,
  );
  await expectActive(field, list, ":heart:");
  const option = list.getByRole("option", {
    name: ":heart_eyes:",
    exact: true,
  });
  await expect(option).toContainText("😍");
  const menu = (await list.boundingBox())!;
  expect(menu.y + menu.height).toBeLessThan(top);
  expect((await field.boundingBox())!.y).toBe(top);
  await page.screenshot({ path: info.outputPath("menu.png") });

  if (isMobile) await option.tap();
  else await option.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Nice work 😍 today!");
  await expect(field).toHaveJSProperty("selectionStart", 12);
  await expect(field).toHaveJSProperty("selectionEnd", 12);
  await expect(list).toHaveCount(0);
  await expect(field).not.toHaveAttribute("aria-activedescendant");
  await page.screenshot({ path: info.outputPath("inserted.png") });
  await page.keyboard.type(":WaVe:");
  await expect(field).toHaveValue("Nice work 😍👋 today!");
  await expect(field).toHaveJSProperty("selectionStart", 14);
  expect(state.sends).toEqual([]);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect.poll(() => state.sends).toEqual(["Nice work 😍👋 today!"]);
  await expect(field).toHaveValue("");
});

test("@desktop cycle the menu, insert with Enter and Tab, then send Unicode once", async ({
  page,
}) => {
  const { field, list, state } = await open(page);
  await page.keyboard.type(":sm");
  await expectActive(field, list, ":smile:");
  const last = list.getByRole("option").last();
  await field.press("ArrowUp");
  await expect(last).toHaveAttribute("aria-selected", "true");
  await field.press("ArrowDown");
  await expectActive(field, list, ":smile:");
  await field.press("ArrowDown");
  await expectActive(field, list, ":smiley:");
  await field.press("Enter");
  await expect(field).toHaveValue("😃");
  await page.keyboard.type(":thumbs");
  await expectActive(field, list, ":thumbsup:");
  await field.press("Tab");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("😃👍");
  await page.keyboard.type(
    " :+1::-1::hEaRt::joy::tada::rocket::fire::eyes::woman_technologist:",
  );
  const text = "😃👍 👍👎❤️😂🎉🚀🔥👀👩‍💻";
  await expect(field).toHaveValue(text);
  await expect(list).toHaveCount(0);
  expect(state.sends).toEqual([]);
  const sent = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/messages"),
  );
  await field.press("Enter");
  expect((await sent).postDataJSON()).toEqual({ text });
  await expect(field).toHaveValue("");
  expect(state.sends).toEqual([text]);
});

test("@phone keep the active option visible in a short narrow viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const { field, list, state } = await open(page);
  await page.keyboard.type(":s");
  await expectActive(field, list, ":smile:");
  await field.press("ArrowUp");
  const last = list.getByRole("option").last();
  await expect(last).toHaveAttribute("aria-selected", "true");
  // The visible viewport can shrink as the phone keyboard comes up.
  await page.setViewportSize({ width: 320, height: 320 });
  await expect
    .poll(() => list.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await expect(last).toBeInViewport({ ratio: 1 });
  const box = (await list.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(box.y + box.height).toBeLessThan((await field.boundingBox())!.y);
  expect(
    await list.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBe(0);
  await field.press("ArrowDown");
  await expectActive(field, list, ":smile:");
  await field.press("ArrowUp");
  await expect(last).toBeInViewport({ ratio: 1 });
  await last.tap();
  await expect(field).toBeFocused();
  await expect(list).toHaveCount(0);
  expect(state.sends).toEqual([]);
});

test("@desktop Escape, no matches and Shift+Enter leave the draft editable", async ({
  page,
}) => {
  const { field, list, state } = await open(page);
  await page.keyboard.type(":rock");
  await expect(list).toBeVisible();
  await field.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(field).toHaveValue(":rock");
  await field.press("Shift+Enter");
  await page.keyboard.type(":joy");
  await expect(list).toBeVisible();
  await field.press("Shift+Enter");
  await page.keyboard.type(":joyzzz");
  await expect(list).toHaveCount(0);
  await field.press("Backspace");
  await field.press("Backspace");
  await field.press("Backspace");
  await expectActive(field, list, ":joy:");
  await field.press("Escape");
  await field.press("ArrowLeft");
  await page.keyboard.type("Q");
  await expect(list).toHaveCount(0);
  await page.keyboard.type(" :unknown_name:");
  await expect(list).toHaveCount(0);
  expect(state.sends).toEqual([]);
  await field.press("Enter");
  await expect
    .poll(() => state.sends)
    .toEqual([":rock\n:joy\n:joQ :unknown_name:y"]);
});

test("@desktop leave pasted logs, code, selections and IME input alone", async ({
  page,
}) => {
  const { field, list, state } = await open(page);
  const log =
    "12:30 word:smile: https://example.org/:fire: `use :joy:` \\:rocket:";
  await page.keyboard.type(log);
  await expect(field).toHaveValue(log);
  const pasted = "Test :smile: :tada: :hea";
  await field.fill(pasted);
  await field.press("Control+a");
  await field.press("Control+c");
  await field.fill("");
  await field.press("Control+v");
  await expect(field).toHaveValue(pasted);
  await expect(list).toHaveCount(0);

  await field.fill(":heartSELECTED");
  await select(field, 6, 14);
  await page.keyboard.type(":");
  await expect(field).toHaveValue(":heart:");
  await page.keyboard.type(" :sm");
  await expect(list).toBeVisible();
  await field.press("Shift+ArrowLeft");
  await expect(list).toHaveCount(0);
  await expect(field).toHaveJSProperty("selectionStart", 10);
  await expect(field).toHaveJSProperty("selectionEnd", 11);

  await field.fill("");
  await page.keyboard.type(":sm");
  await expect(list).toBeVisible();
  await field.dispatchEvent("compositionstart");
  await expect(list).toHaveCount(0);
  await page.keyboard.type("ile:");
  await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await field.dispatchEvent("compositionend");
  await field.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await expect(field).toHaveValue(":smile:");
  await expect(list).toHaveCount(0);
  await page.keyboard.type(" :tada:");
  await expect(field).toHaveValue(":smile: 🎉");
  expect(state.sends).toEqual([]);
});

test("@desktop undo and redo preserve the literal shortcode and never reopen the menu", async ({
  page,
}) => {
  const { field, list, state } = await open(page);
  await page.keyboard.type("Ship it :rocket:");
  await expect(field).toHaveValue("Ship it 🚀");
  await field.press("Control+z");
  await expect(field).toHaveValue("Ship it :rocket:");
  await expect(list).toHaveCount(0);
  await field.press("Control+Shift+z");
  await expect(field).toHaveValue("Ship it 🚀");
  expect(state.sends).toEqual([]);
});

test("@desktop fall back to a range edit when native insertion is unavailable", async ({
  page,
}) => {
  const { field, state } = await open(page);
  await page.evaluate(() => {
    Object.defineProperty(document, "execCommand", { value: undefined });
  });
  await field.fill("Good  news");
  await select(field, 5);
  await page.keyboard.type(":tada::wav");
  await field.press("Enter");
  await expect(field).toHaveValue("Good 🎉👋 news");
  await expect(field).toHaveJSProperty("selectionStart", 9);
  await expect(field).toHaveJSProperty("selectionEnd", 9);
  expect(state.sends).toEqual([]);
});

test("@desktop never split a long emoji when the draft is full", async ({
  page,
}) => {
  const { field, list } = await open(page);
  const max = await field.evaluate(
    (input: HTMLTextAreaElement) => input.maxLength,
  );
  // The subdivision flag has more UTF-16 units than its shortcode.
  const prefix = "x".repeat(max - ":wales:".length - 1) + " ";
  await field.fill(prefix);
  await page.keyboard.type(":wales");
  await expect(list.getByRole("option", { name: ":wales:" })).toHaveCount(0);
  await page.keyboard.type(":");
  expect(await field.inputValue()).toBe(prefix + ":wales:");
  await field.fill(prefix);
  await page.keyboard.type(":female");
  await list.getByRole("option", { name: ":female-technologist:" }).click();
  expect(await field.inputValue()).toBe(prefix + "👩‍💻");
});

test("@desktop retain emoji on failure and edits made while a retry is sending", async ({
  page,
}) => {
  const { field, state } = await open(page);
  let fail = true;
  let finish!: () => void;
  const retry = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/v1/agents/avery/messages", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    if (fail) {
      fail = false;
      return route.fulfill({ status: 503, json: { message: "Try again" } });
    }
    await retry;
    return route.fallback();
  });
  await page.keyboard.type("Hello :wave:");
  await field.press("Enter");
  await expect(page.locator(".chat-error")).toBeVisible();
  await expect(field).toHaveValue("Hello 👋");
  await field.press("Enter");
  const send = page.getByRole("button", { name: "Send message" });
  await expect(send).toBeDisabled();
  await page.keyboard.type(" :smil");
  await field.press("Enter");
  await expect(field).toHaveValue("Hello 👋 😄");
  finish();
  await expect.poll(() => state.sends).toEqual(["Hello 👋"]);
  await expect(send).toBeEnabled();
  await expect(field).toHaveValue("Hello 👋 😄");
});

test("@desktop paste and drop files while completing an emoji and send their IDs with the text", async ({
  page,
}) => {
  const { field, list, state } = await open(page);
  await page.route("**/v1/agents/avery/attachments", (route) => {
    if (route.request().method() !== "POST")
      return route.fulfill({ json: { attachments: [] } });
    const { name, size } = route.request().postDataJSON();
    return route.fulfill({
      json: {
        id: name,
        name,
        size,
        received: size,
        status: "ready",
        kind: "file",
        mediaType: "text/plain",
        path: name,
      },
    });
  });
  await page.keyboard.type("Notes :ro");
  await expect(list).toBeVisible();
  await field.evaluate((input) => {
    const pasted = new DataTransfer();
    pasted.items.add(new File(["one"], "first.txt"));
    input.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: pasted,
        bubbles: true,
        cancelable: true,
      }),
    );
    const dropped = new DataTransfer();
    dropped.items.add(new File(["two"], "second.txt"));
    input.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer: dropped,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(list).toHaveCount(0);
  await expect(
    page.getByRole("listitem", { name: /ready to send/ }),
  ).toHaveCount(2);
  await page.keyboard.type("c");
  await field.press("Tab");
  await expect(field).toHaveValue("Notes 🚀");
  expect(state.sends).toEqual([]);
  const sent = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/messages"),
  );
  await field.press("Enter");
  expect((await sent).postDataJSON()).toEqual({
    text: "Notes 🚀",
    attachmentIds: ["first.txt", "second.txt"],
  });
});

test("@desktop Space hold owns provisional shortcodes until dictation is cancelled", async ({
  page,
}) => {
  const gateway = await liveGateway(page.context());
  const { field, list, state } = await open(page, true);
  await page.keyboard.type(":wave: :sm");
  await expect(list).toBeVisible();
  await page.keyboard.down(" ");
  await expect(page.locator(".voice-button")).toHaveAttribute(
    "data-state",
    "recording",
  );
  await expect.poll(() => gateway.frames).toBeGreaterThan(0);
  gateway.partial(":heart: :joy");
  await expect(field).toHaveValue("👋 :sm :heart: :joy");
  await expect(list).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.up(" ");
  await expect(field).toHaveValue("👋 :sm");
  await expect(list).toHaveCount(0);
  await page.keyboard.type("ile:");
  await expect(field).toHaveValue("👋 😄");
  expect(state.sends).toEqual([]);
});
