import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { setConversationDetails } from "../fixture/conversation-details.js";
import { voiceWorkspace } from "../../voice/fixture/voice-workspace.js";

/** Measurements and screenshots kept as evidence, outside Playwright's cleared output folder. */
const evidence =
  process.env.CHAT_IMAGES_EVIDENCE ??
  fileURLToPath(
    new URL(
      "../../../../../.local/ui-test-results/chat-images-evidence/",
      import.meta.url,
    ),
  );

// ===========================================
// Synthetic images
// ===========================================

/**
 * A deterministic RGB PNG with a dark border and horizontal bands, so cropping, stretching, or
 * enlargement is visible in screenshots as well as in measurements.
 */
function png(
  width: number,
  height: number,
  [red, green, blue]: readonly [number, number, number],
): Buffer {
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const band = Math.floor((y / height) * 8) % 2 === 0;
    for (let x = 0; x < width; x++) {
      const edge = x < 6 || y < 6 || x >= width - 6 || y >= height - 6;
      const offset = y * stride + 1 + x * 3;
      pixels[offset] = edge ? 24 : band ? red : 255 - red / 2;
      pixels[offset + 1] = edge ? 24 : band ? green : 255 - green / 2;
      pixels[offset + 2] = edge ? 24 : band ? blue : 255 - blue / 2;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Workspace files the teammate's Markdown refers to, by the path the image endpoint receives. */
const workspaceFiles = new Map<string, Buffer>([
  ["plots/tall.png", png(600, 2400, [52, 110, 220])],
  ["plots/wide.png", png(3200, 400, [30, 160, 120])],
  ["plots/small.png", png(48, 48, [220, 120, 40])],
  ["/workspace/avery/plots/large.png", png(1600, 1200, [150, 80, 200])],
  ["plots/linked.png", png(800, 300, [200, 60, 90])],
]);

/** Image attachments by ID; `removed` is missing, as after the teammate deletes the file. */
const attachmentFiles = new Map<string, Buffer>([
  ["whiteboard", png(300, 900, [90, 90, 90])],
  ["sticker", png(64, 40, [240, 180, 0])],
]);

/** A history message, as the conversation API returns it. */
interface ChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly attachments: readonly {
    readonly id: string;
    readonly name: string;
    readonly size: number;
    readonly kind: "image";
    readonly mediaType: string;
    readonly path: string;
  }[];
}

/** Attachment metadata for a sent image. */
const sentImage = (id: string, name: string) => ({
  id,
  name,
  size: attachmentFiles.get(id)?.length ?? 1024,
  kind: "image" as const,
  mediaType: "image/png",
  path: `/workspace/avery/attachments/${name}`,
});

const at = (minute: number) =>
  new Date(Date.UTC(2026, 11, 6, 9, minute)).toISOString();

/** One conversation with every kind of message image the history renders. */
const history: ChatMessage[] = [
  {
    id: "m1",
    role: "user",
    text: "Here are the whiteboard photos from this morning.",
    createdAt: at(0),
    attachments: [
      sentImage("whiteboard", "whiteboard-tall.png"),
      sentImage("sticker", "sticker.png"),
      sentImage("removed", "removed.png"),
    ],
  },
  {
    id: "m2",
    role: "assistant",
    text: "This is the tall chart from the report:\n\n![Tall chart](plots/tall.png)\n\nThe spike is at the top.",
    createdAt: at(1),
    attachments: [],
  },
  {
    id: "m3",
    role: "assistant",
    text: "The timeline is very wide:\n\n![Wide timeline](plots/wide.png)\n\nAnd a small status icon: ![Small status icon](plots/small.png)",
    createdAt: at(2),
    attachments: [],
  },
  {
    id: "m4",
    role: "assistant",
    text: "A photo saved by its full path:\n\n![Large photo](</workspace/avery/plots/large.png>)",
    createdAt: at(3),
    attachments: [],
  },
  {
    id: "m5",
    role: "assistant",
    text: "The report links to its source: [![Linked report](plots/linked.png)](https://example.test/report)\n\n![Missing plot](plots/missing.png)\n\nThe raw file is at plots/tall.png if you need it.",
    createdAt: at(4),
    attachments: [],
  },
];

// ===========================================
// Page setup and measurement
// ===========================================

/** Image requests the page made, by path and query, to check the viewer reuses the same address. */
let imageRequests: string[] = [];
/** Requests for anything other than the local UI, which must all be answered by a fixture. */
let externalRequests: string[] = [];
/** This test's measurements, written as evidence after it ends. */
let samples: Record<string, unknown>[] = [];

test.beforeEach(() => {
  imageRequests = [];
  externalRequests = [];
  samples = [];
});

test.afterEach(async ({ page }, info) => {
  await mkdir(evidence, { recursive: true });
  await writeFile(
    path.join(evidence, `${info.project.name}-${slug(info.title)}.json`),
    `${JSON.stringify(
      {
        project: info.project.name,
        title: info.title,
        status: info.status,
        viewport: page.viewportSize(),
        imageRequests,
        externalRequests,
        samples,
      },
      null,
      2,
    )}\n`,
  );
});

/** A file-name-safe form of a test title. */
function slug(title: string): string {
  return title
    .replace(/^(@\w+ )+/, "")
    .replace(/[^a-z0-9]+/gi, "-")
    .slice(0, 60);
}

/** Save a screenshot of the page as evidence. */
async function capture(page: Page, name: string): Promise<void> {
  await mkdir(evidence, { recursive: true });
  await page.screenshot({
    path: path.join(evidence, `${test.info().project.name}-${name}.png`),
    // Show dialogs as they settle, not part way through fading in.
    animations: "disabled",
  });
}

/** Refuse every request that would leave the machine; registered first, so fixtures answer first. */
async function blockExternal(context: BrowserContext): Promise<void> {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "localhost") return route.fallback();
    externalRequests.push(`${url.origin}${url.pathname} (blocked)`);
    return route.abort("blockedbyclient");
  });
}

/**
 * Serve the synthetic images and the linked page. Registered after the workspace's catch-all API
 * route, because the most recently registered matching route answers first.
 */
async function serveImages(context: BrowserContext): Promise<void> {
  await context.route("https://example.test/report", (route) => {
    externalRequests.push("https://example.test/report (fixture)");
    return route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Linked report</title><p>Synthetic report",
    });
  });
  await context.route(/\/v1\/agents\/avery\/workspace-image\?/, (route) => {
    const url = new URL(route.request().url());
    imageRequests.push(`${url.pathname}${url.search}`);
    const bytes = workspaceFiles.get(url.searchParams.get("path") ?? "");
    return bytes
      ? route.fulfill({ body: bytes, contentType: "image/png" })
      : route.fulfill({
          status: 404,
          json: { code: "NOT_FOUND", message: "Not found" },
        });
  });
  await context.route(
    /\/v1\/agents\/avery\/attachments\/[^/]+\/content$/,
    (route) => {
      const url = new URL(route.request().url());
      imageRequests.push(url.pathname);
      const bytes = attachmentFiles.get(url.pathname.split("/").at(-2)!);
      return bytes
        ? route.fulfill({ body: bytes, contentType: "image/png" })
        : route.fulfill({
            status: 404,
            json: { code: "NOT_FOUND", message: "Not found" },
          });
    },
  );
}

/** The history's images that load, by their text alternatives. */
const availableImages = [
  "whiteboard-tall.png",
  "sticker.png",
  "Tall chart",
  "Wide timeline",
  "Small status icon",
  "Large photo",
  "Linked report",
];

/**
 * Open Avery's conversation over the image history with every API route mocked, and wait until
 * every image has loaded or shown that it is unavailable.
 */
async function open(page: Page): Promise<void> {
  const context = page.context();
  await blockExternal(context);
  await voiceWorkspace(context);
  await serveImages(context);
  // Unrelated cards the workspace fixture leaves unanswered, so screenshots show a settled page.
  await context.route("**/v1/settings/teammate-order", (route) =>
    route.fulfill({ json: { teammateIds: [] } }),
  );
  await context.route("**/v1/agents/*/jobs", (route) =>
    route.fulfill({ json: { jobs: [] } }),
  );
  await context.route(/\/v1\/agents\/[^/]+\/messages(?:\?.*)?$/, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { messages: history, nextCursor: null } })
      : route.fallback(),
  );
  await page.goto("/team/avery");
  await expect(page.locator(".chat-message")).toHaveCount(history.length);
  for (const alt of availableImages) await loaded(inline(page, alt));
  for (const [message, notice] of [
    ["m5", "Missing plot (image unavailable)"],
    ["m1", "No longer in your teammate’s workspace"],
  ] as const) {
    await page
      .locator(`[data-message-id="${message}"]`)
      .evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(page.getByText(notice, { exact: true })).toBeVisible();
  }
}

/** An inline message image by its text alternative. */
const inline = (page: Page, alt: string): Locator =>
  page.locator(".chat-message").getByRole("img", { name: alt, exact: true });

/** The control that opens an image in the viewer. */
const opener = (page: Page, alt: string): Locator =>
  page
    .locator(".chat-message")
    .getByRole("button", { name: `View ${alt} full screen`, exact: true });

/** The open image viewer. */
const viewer = (page: Page): Locator =>
  page.getByRole("dialog").and(page.locator(".image-viewer"));

/** Wait two frames, so layout, resize observers, and scrolling from the last change have run. */
async function frames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

/** Bring an image into the history's view and wait until it has decoded. */
async function loaded(image: Locator): Promise<void> {
  await image.evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  await expect
    .poll(() =>
      image.evaluate(
        (element) =>
          (element as HTMLImageElement).complete &&
          (element as HTMLImageElement).naturalWidth > 0,
      ),
    )
    .toBe(true);
}

/** How one inline image is laid out against its message, the history, and the window. */
interface InlineSample {
  readonly step: string;
  readonly alt: string;
  readonly natural: { width: number; height: number };
  /** The image's own pixels on screen, inside any border. */
  readonly rendered: { width: number; height: number };
  /** The image's border box, which its size limits apply to. */
  readonly box: { width: number; height: number };
  /** The message content the image sits in. */
  readonly contentWidth: number;
  readonly history: {
    clientWidth: number;
    clientHeight: number;
    scrollWidth: number;
  };
  readonly window: { width: number; height: number; scrollWidth: number };
  readonly computedMaxHeight: string;
}

/** Measure an inline image after the last change has been laid out. */
async function measureInline(
  page: Page,
  alt: string,
  step: string,
): Promise<InlineSample> {
  const image = inline(page, alt);
  await loaded(image);
  await frames(page);
  const sample = await image.evaluate((element, step): InlineSample => {
    const picture = element as HTMLImageElement;
    const history = document.querySelector<HTMLElement>(".chat-history")!;
    const rect = picture.getBoundingClientRect();
    const style = getComputedStyle(picture);
    const edges = (...sides: string[]) =>
      sides.reduce(
        (sum, side) => sum + parseFloat(style.getPropertyValue(side)),
        0,
      );
    const content = picture
      .closest(".chat-markdown, .chat-sent-image")!
      .getBoundingClientRect();
    return {
      step,
      alt: picture.alt,
      natural: { width: picture.naturalWidth, height: picture.naturalHeight },
      rendered: {
        width:
          rect.width -
          edges(
            "border-left-width",
            "border-right-width",
            "padding-left",
            "padding-right",
          ),
        height:
          rect.height -
          edges(
            "border-top-width",
            "border-bottom-width",
            "padding-top",
            "padding-bottom",
          ),
      },
      box: { width: rect.width, height: rect.height },
      contentWidth: content.width,
      history: {
        clientWidth: history.clientWidth,
        clientHeight: history.clientHeight,
        scrollWidth: history.scrollWidth,
      },
      window: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
      },
      computedMaxHeight: getComputedStyle(picture).maxHeight,
    };
  }, step);
  samples.push({ kind: "inline", ...sample });
  return sample;
}

/** An inline image fits half the visible history and its message, unenlarged and unstretched. */
function expectInlineFits(sample: InlineSample, cap = Infinity): void {
  const { natural, rendered, box, history } = sample;
  const label = `${sample.step}: ${sample.alt}`;
  expect(box.height, label).toBeLessThanOrEqual(
    Math.min(history.clientHeight / 2, cap) + 0.5,
  );
  expect(box.width, label).toBeLessThanOrEqual(sample.contentWidth + 0.5);
  expect(rendered.width, label).toBeLessThanOrEqual(natural.width + 0.5);
  expect(rendered.height, label).toBeLessThanOrEqual(natural.height + 0.5);
  const ratio = natural.width / natural.height;
  expect(
    Math.abs(rendered.width / rendered.height - ratio) / ratio,
    label,
  ).toBeLessThan(0.02);
  expect(history.scrollWidth, label).toBeLessThanOrEqual(history.clientWidth);
  expect(sample.window.scrollWidth, label).toBeLessThanOrEqual(
    sample.window.width,
  );
}

/** The tall chart reaches exactly half of the history's visible height, not of the window. */
async function expectTallCap(page: Page, step: string): Promise<InlineSample> {
  const sample = await measureInline(page, "Tall chart", step);
  expectInlineFits(sample);
  expect(
    Math.abs(sample.box.height - sample.history.clientHeight / 2),
    step,
  ).toBeLessThanOrEqual(1);
  expect(sample.box.height, step).toBeLessThan(sample.window.height / 2);
  return sample;
}

/** How the open viewer and its image are laid out. */
interface ViewerSample {
  readonly step: string;
  readonly window: { width: number; height: number };
  readonly dialog: {
    left: number;
    top: number;
    width: number;
    height: number;
    scrollWidth: number;
    clientWidth: number;
    scrollHeight: number;
    clientHeight: number;
  };
  readonly stage: { left: number; top: number; right: number; bottom: number };
  readonly image: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
    src: string;
  };
  readonly documentScroll: { width: number; height: number };
  /** The dialog's aria-modal value. */
  readonly modal: string | null;
  /** Whether the page's navigation behind the viewer is hidden from assistive technology. */
  readonly backgroundHidden: boolean;
}

/** Whether the page's skip link, outside every live region, is hidden from assistive technology. */
const backgroundHidden = (page: Page): Promise<boolean> =>
  page.evaluate(
    () =>
      !!document
        .querySelector("a[href='#workspace-content']")
        ?.closest("[aria-hidden='true']"),
  );

/** Measure the open viewer after it has been laid out. */
async function measureViewer(page: Page, step: string): Promise<ViewerSample> {
  const dialog = viewer(page);
  await expect(dialog).toBeVisible();
  const image = dialog.locator(".image-viewer-stage img");
  await expect
    .poll(() =>
      image.evaluate(
        (element) =>
          (element as HTMLImageElement).complete &&
          (element as HTMLImageElement).naturalWidth > 0,
      ),
    )
    .toBe(true);
  await frames(page);
  const sample = await dialog.evaluate((element, step): ViewerSample => {
    const box = element.getBoundingClientRect();
    const stage = element
      .querySelector(".image-viewer-stage")!
      .getBoundingClientRect();
    const picture = element.querySelector<HTMLImageElement>(
      ".image-viewer-stage img",
    )!;
    const rect = picture.getBoundingClientRect();
    return {
      step,
      window: { width: window.innerWidth, height: window.innerHeight },
      dialog: {
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      },
      stage: {
        left: stage.left,
        top: stage.top,
        right: stage.right,
        bottom: stage.bottom,
      },
      image: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        naturalWidth: picture.naturalWidth,
        naturalHeight: picture.naturalHeight,
        src: picture.getAttribute("src") ?? "",
      },
      documentScroll: {
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      },
      modal: element.getAttribute("aria-modal"),
      backgroundHidden: !!document
        .querySelector("a[href='#workspace-content']")
        ?.closest("[aria-hidden='true']"),
    };
  }, step);
  samples.push({ kind: "viewer", ...sample });
  return sample;
}

/**
 * The viewer covers the window without scrolling and shows the whole image inside its stage, at
 * its own shape, filling the stage only when the image is larger than it.
 */
function expectViewerContains(sample: ViewerSample): void {
  const { dialog, stage, image, window: view } = sample;
  const label = sample.step;
  expect(dialog.left, label).toBe(0);
  expect(dialog.top, label).toBe(0);
  expect(Math.abs(dialog.width - view.width), label).toBeLessThanOrEqual(1);
  expect(Math.abs(dialog.height - view.height), label).toBeLessThanOrEqual(1);
  expect(dialog.scrollHeight, label).toBeLessThanOrEqual(dialog.clientHeight);
  expect(dialog.scrollWidth, label).toBeLessThanOrEqual(dialog.clientWidth);
  expect(sample.documentScroll.width, label).toBeLessThanOrEqual(view.width);
  expect(sample.documentScroll.height, label).toBeLessThanOrEqual(view.height);
  expect(image.left, label).toBeGreaterThanOrEqual(stage.left - 0.5);
  expect(image.top, label).toBeGreaterThanOrEqual(stage.top - 0.5);
  expect(image.right, label).toBeLessThanOrEqual(stage.right + 0.5);
  expect(image.bottom, label).toBeLessThanOrEqual(stage.bottom + 0.5);
  expect(image.top, label).toBeGreaterThanOrEqual(0);
  expect(image.bottom, label).toBeLessThanOrEqual(view.height);
  expect(image.width, label).toBeLessThanOrEqual(image.naturalWidth + 0.5);
  expect(image.height, label).toBeLessThanOrEqual(image.naturalHeight + 0.5);
  const ratio = image.naturalWidth / image.naturalHeight;
  expect(
    Math.abs(image.width / image.height - ratio) / ratio,
    label,
  ).toBeLessThan(0.02);
  const fitsUnscaled =
    image.naturalWidth <= stage.right - stage.left + 0.5 &&
    image.naturalHeight <= stage.bottom - stage.top + 0.5;
  if (fitsUnscaled) {
    expect(Math.abs(image.width - image.naturalWidth), label).toBeLessThan(1);
  } else {
    // Scaled down only as far as needed: it meets the stage on one side.
    expect(
      Math.min(
        Math.abs(image.width - (stage.right - stage.left)),
        Math.abs(image.height - (stage.bottom - stage.top)),
      ),
      label,
    ).toBeLessThanOrEqual(1);
  }
  // The rest of the page is inert to assistive technology while the viewer is open: Radix hides it,
  // except live regions such as the message log, which aria-modal covers.
  expect(sample.modal, label).toBe("true");
  expect(sample.backgroundHidden, label).toBe(true);
}

// ===========================================
// Inline layout
// ===========================================

test("@desktop @phone message images stay within half the visible history and keep their shape through resizes", async ({
  page,
}) => {
  await open(page);
  const project = test.info().project.name;

  for (const alt of [
    "Tall chart",
    "Wide timeline",
    "Small status icon",
    "Large photo",
    "Linked report",
  ])
    expectInlineFits(await measureInline(page, alt, "initial"));
  for (const alt of ["whiteboard-tall.png", "sticker.png"])
    expectInlineFits(await measureInline(page, alt, "initial"), 220);

  // Small images are never enlarged, in messages or as attachment previews.
  const small = await measureInline(page, "Small status icon", "small");
  expect(small.rendered).toEqual({ width: 48, height: 48 });
  const sticker = await measureInline(page, "sticker.png", "sticker");
  expect(sticker.rendered).toEqual({ width: 64, height: 40 });
  // The very wide timeline is limited by the message width instead.
  const wide = await measureInline(page, "Wide timeline", "wide");
  expect(Math.abs(wide.box.width - wide.contentWidth)).toBeLessThan(1);

  await expectTallCap(page, "initial");
  await capture(page, "inline-tall");
  await inline(page, "Wide timeline").evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  await capture(page, "inline-wide-small");
  await inline(page, "whiteboard-tall.png").evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  await capture(page, "inline-attachments");

  // A taller draft leaves less of the history visible, and the images follow it.
  const before = await expectTallCap(page, "empty draft");
  const composer = page.getByRole("textbox", {
    name: "Message Avery",
    exact: true,
  });
  await composer.fill(
    Array.from({ length: 8 }, (_, line) => `Draft line ${line + 1}`).join("\n"),
  );
  const drafted = await expectTallCap(page, "tall draft");
  expect(drafted.history.clientHeight).toBeLessThan(
    before.history.clientHeight,
  );
  expect(drafted.rendered.height).toBeLessThan(before.rendered.height);
  await capture(page, "inline-tall-draft");
  await composer.fill("");

  const sizes =
    project === "desktop"
      ? [
          { width: 1280, height: 640, name: "short-desktop" },
          { width: 1440, height: 420, name: "very-short-desktop" },
          { width: 1024, height: 768, name: "tablet" },
          { width: 720, height: 900, name: "half-screen-split" },
          { width: 560, height: 480, name: "small-window" },
          { width: 1440, height: 960, name: "restored" },
        ]
      : [
          { width: 320, height: 568, name: "small-phone" },
          { width: 390, height: 420, name: "keyboard-height" },
          { width: 664, height: 390, name: "landscape" },
          { width: 390, height: 664, name: "restored" },
        ];
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expectTallCap(page, size.name);
    for (const alt of ["Wide timeline", "Large photo", "whiteboard-tall.png"])
      expectInlineFits(
        await measureInline(page, alt, size.name),
        alt.endsWith(".png") ? 220 : Infinity,
      );
    await inline(page, "Tall chart").evaluate((element) =>
      element.scrollIntoView({ block: "center" }),
    );
    await capture(page, `resize-${size.name}`);
  }

  if (project === "desktop") {
    // The tablet layout's details panel shares the height with the history.
    await page.setViewportSize({ width: 1024, height: 768 });
    const collapsed = await expectTallCap(page, "details collapsed");
    await setConversationDetails(page, true);
    const expanded = await expectTallCap(page, "details expanded");
    expect(expanded.history.clientHeight).toBeLessThan(
      collapsed.history.clientHeight,
    );
    await inline(page, "Tall chart").evaluate((element) =>
      element.scrollIntoView({ block: "center" }),
    );
    await capture(page, "inline-details-expanded");
    await setConversationDetails(page, false);
  }
});

// ===========================================
// Full-screen viewer
// ===========================================

test("@desktop @phone the viewer shows the whole image full screen, keeps focus inside, and returns it on close", async ({
  page,
}) => {
  await open(page);
  const project = test.info().project.name;
  const close = viewer(page).getByRole("button", {
    name: "Close dialog",
    exact: true,
  });
  const newTab = viewer(page).getByRole("link", {
    name: "Open in new tab",
    exact: true,
  });

  // A click opens the tall chart; focus starts on Close and stays inside the viewer.
  const tall = opener(page, "Tall chart");
  await expect(tall).toHaveAttribute("aria-haspopup", "dialog");
  const inlineSource = await inline(page, "Tall chart").getAttribute("src");
  await tall.click();
  await expect(viewer(page)).toHaveAccessibleName("Tall chart");
  await expect(viewer(page)).toHaveAccessibleDescription(
    /sized to fit your screen/,
  );
  await expect(close).toBeFocused();
  const tallView = await measureViewer(page, "tall");
  expectViewerContains(tallView);
  // The viewer shows the same authorized address the message loaded, and links to it.
  expect(tallView.image.src).toBe(inlineSource);
  await expect(newTab).toHaveAttribute("href", inlineSource!);
  await expect(newTab).toHaveAttribute("target", "_blank");
  await expect(newTab).toHaveAttribute("rel", "noopener noreferrer");
  await capture(page, "viewer-tall");
  await page.keyboard.press("Tab");
  await expect(newTab).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(newTab).toBeFocused();

  // The conversation behind the viewer doesn't scroll while it is open.
  if (project === "desktop") {
    const scrollTop = () =>
      page.locator(".chat-history").evaluate((element) => element.scrollTop);
    const top = await scrollTop();
    await page.mouse.move(
      tallView.window.width / 2,
      tallView.window.height / 2,
    );
    await page.mouse.wheel(0, 800);
    await frames(page);
    expect(await scrollTop()).toBe(top);
  }

  // Escape closes it and returns focus to the image that opened it.
  await page.keyboard.press("Escape");
  await expect(viewer(page)).toHaveCount(0);
  await expect(tall).toBeFocused();
  expect(await backgroundHidden(page)).toBe(false);

  // The keyboard opens the wide timeline; Close returns focus to it.
  const wide = opener(page, "Wide timeline");
  await wide.focus();
  await page.keyboard.press("Enter");
  await expect(viewer(page)).toHaveAccessibleName("Wide timeline");
  expectViewerContains(await measureViewer(page, "wide"));
  await capture(page, "viewer-wide");
  await expect(close).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(viewer(page)).toHaveCount(0);
  await expect(wide).toBeFocused();

  // A click on the image itself keeps the viewer open; a click beside it closes it.
  await page.keyboard.press("Space");
  await expect(viewer(page)).toHaveAccessibleName("Wide timeline");
  const reopened = await measureViewer(page, "wide reopened");
  await viewer(page).locator(".image-viewer-stage img").click();
  await expect(viewer(page)).toBeVisible();
  await page.mouse.click(
    (reopened.stage.left + reopened.stage.right) / 2,
    reopened.stage.top + 4,
  );
  await expect(viewer(page)).toHaveCount(0);
  await expect(wide).toBeFocused();

  // Small images stay at their own size in the viewer too.
  await opener(page, "Small status icon").click();
  const smallView = await measureViewer(page, "small");
  expectViewerContains(smallView);
  expect(smallView.image.width).toBe(48);
  expect(smallView.image.height).toBe(48);
  await capture(page, "viewer-small");
  await close.click();
  await expect(opener(page, "Small status icon")).toBeFocused();

  // The whole image stays contained on a very small screen and after a resize while open.
  await opener(page, "Large photo").click();
  expectViewerContains(await measureViewer(page, "large"));
  await page.setViewportSize(
    project === "desktop"
      ? { width: 600, height: 420 }
      : { width: 320, height: 480 },
  );
  expectViewerContains(await measureViewer(page, "large resized"));
  await capture(page, "viewer-large-resized");
  await page.keyboard.press("Escape");
  await expect(opener(page, "Large photo")).toBeFocused();
});

// ===========================================
// Links, attachments, and unavailable images
// ===========================================

/** Each teammate avatar's rendered size, and whether a message image rule could reach it. */
function avatarLayout(
  page: Page,
): Promise<{ width: number; height: number; inImageRule: boolean }[]> {
  return page.locator(".teammate-avatar").evaluateAll((avatars) =>
    avatars.map((avatar) => {
      const rect = avatar.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
        inImageRule: !!avatar.closest(
          ".chat-markdown, .chat-sent-image, .image-viewer, [aria-haspopup='dialog']",
        ),
      };
    }),
  );
}

test("@desktop @phone linked images, attachment links, unavailable images, and other page images keep their behavior", async ({
  page,
  context,
}) => {
  await open(page);
  const project = test.info().project.name;
  const avatarsBefore = await avatarLayout(page);

  // An image the message made a link follows that link in a new tab instead of opening the viewer.
  const linked = inline(page, "Linked report");
  await expect(opener(page, "Linked report")).toHaveCount(0);
  await expect(
    page.locator(".chat-message a[href='https://example.test/report']"),
  ).toHaveAttribute("rel", "noopener noreferrer");
  const report = context.waitForEvent("page");
  await linked.click();
  const reportPage = await report;
  await expect(reportPage).toHaveURL("https://example.test/report");
  await reportPage.close();
  await expect(viewer(page)).toHaveCount(0);

  // An image attachment stays a link to its file: a plain click opens the viewer...
  const attachment = page
    .locator(".chat-message")
    .getByRole("link", { name: "View whiteboard-tall.png full screen" });
  const content = "/v1/agents/avery/attachments/whiteboard/content";
  await expect(attachment).toHaveAttribute("href", content);
  await expect(attachment).toHaveAttribute("target", "_blank");
  await expect(attachment).toHaveAttribute("aria-haspopup", "dialog");
  await attachment.click();
  await expect(viewer(page)).toHaveAccessibleName("whiteboard-tall.png");
  const attachmentView = await measureViewer(page, "attachment");
  expectViewerContains(attachmentView);
  expect(attachmentView.image.src).toBe(content);
  await capture(page, "viewer-attachment");
  await page.keyboard.press("Escape");
  await expect(attachment).toBeFocused();

  // ...while modified and middle clicks still open the file in a new tab.
  if (project === "desktop") {
    for (const click of [
      () => attachment.click({ modifiers: ["ControlOrMeta"] }),
      () => attachment.click({ button: "middle" }),
    ]) {
      const tab = context.waitForEvent("page");
      await click();
      const opened = await tab;
      await expect(opened).toHaveURL(new RegExp(`${content}$`));
      await opened.close();
      await expect(viewer(page)).toHaveCount(0);
    }
  }

  // Unavailable images keep their messages and offer no viewer.
  await expect(
    page.getByText("Missing plot (image unavailable)", { exact: true }),
  ).toBeVisible();
  await expect(opener(page, "Missing plot")).toHaveCount(0);
  await expect(
    page.getByText("No longer in your teammate’s workspace", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "View removed.png full screen" }),
  ).toHaveCount(0);

  // A plain path stays text, and only message images became viewer controls.
  await expect(
    page.getByText("The raw file is at plots/tall.png if you need it."),
  ).toBeVisible();
  await expect(
    page.locator(".chat-message [aria-haspopup='dialog']"),
  ).toHaveCount(6);
  // Teammate avatars sit outside every message image rule and keep their size after viewing.
  const avatars = await avatarLayout(page);
  expect(avatars.length).toBeGreaterThan(0);
  for (const avatar of avatars) expect(avatar.inImageRule).toBe(false);
  expect(avatars).toEqual(avatarsBefore);

  // Every image request was one of the message's own addresses; nothing left the machine.
  const allowed = new Set([
    ...[...workspaceFiles.keys(), "plots/missing.png"].map(
      (file) =>
        `/v1/agents/avery/workspace-image?${new URLSearchParams({ path: file })}`,
    ),
    ...["whiteboard", "sticker", "removed"].map(
      (id) => `/v1/agents/avery/attachments/${id}/content`,
    ),
  ]);
  for (const request of imageRequests) expect(allowed).toContain(request);
  for (const request of externalRequests)
    expect(request).toBe("https://example.test/report (fixture)");
});
