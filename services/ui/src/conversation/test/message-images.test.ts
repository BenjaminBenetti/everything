import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageAttachment } from "@everything/conversation-contracts/attachment";
import { HttpAttachmentClient } from "../adapter/http-attachment-client.js";
import { ConversationProvider } from "../component/conversation-provider.js";
import { MessageAttachments } from "../component/message-attachments.js";
import { MessageMarkdown } from "../component/message-markdown.js";
import type { ConversationClient } from "../interface/conversation-client.js";

const agentId = "11111111-1111-4111-8111-111111111111";

/** Exercise the production Markdown parser and image components. */
const markdown = (text: string) =>
  renderToStaticMarkup(createElement(MessageMarkdown, { text, agentId }));

/** Count the controls that open an image in the full-screen viewer. */
const viewerControls = (html: string) =>
  (html.match(/aria-haspopup="dialog"/g) ?? []).length;

test("message images open in the viewer from a labeled button around the unchanged image", () => {
  const html = markdown(
    "![Quarterly chart](plots/chart.png)\n\n![](https://example.test/a.png)",
  );
  assert.equal(viewerControls(html), 2);
  assert.match(
    html,
    /<button type="button" class="chat-image-button" aria-label="View Quarterly chart full screen" aria-haspopup="dialog"><img [^>]*src="\/v1\/agents\/11111111-1111-4111-8111-111111111111\/workspace-image\?path=plots%2Fchart.png"/,
  );
  assert.ok(html.includes('aria-label="View image full screen"'));
  // The viewer is mounted only while open, so the conversation never renders a dialog up front.
  assert.ok(!html.includes('role="dialog"'));
  assert.equal((html.match(/referrerPolicy="no-referrer"/g) ?? []).length, 2);
});

test("an image the message made a link keeps following that link instead of opening the viewer", () => {
  const html = markdown(
    "[![Report](plots/chart.png)](https://example.test/report)",
  );
  assert.equal(viewerControls(html), 0);
  assert.match(
    html,
    /<a href="https:\/\/example.test\/report" target="_blank" rel="noopener noreferrer"><img [^>]*alt="Report"/,
  );
  // A link whose unsafe destination was removed is plain text, so its image stays viewable.
  const unsafe = markdown("[![Chart](plots/chart.png)](javascript:alert(1))");
  assert.ok(!unsafe.includes("<a "));
  assert.equal(viewerControls(unsafe), 1);
});

test("unavailable images, plain paths, links, code, and raw HTML never become viewer controls", () => {
  const html = markdown(
    '![Missing](../secret.png)\n\nplots/plain.png\n\n[Download](plots/link.png)\n\n`![Inline](plots/code.png)`\n\n<img src="plots/html.png">',
  );
  assert.equal(viewerControls(html), 0);
  assert.ok(html.includes("Missing (image unavailable)"));
  assert.ok(!html.includes("<img"));
});

test("image attachments open in the viewer yet stay links to their file; other files still download", () => {
  const attachments: MessageAttachment[] = [
    {
      id: "image-1",
      name: "whiteboard.webp",
      size: 2048,
      kind: "image",
      mediaType: "image/webp",
      path: "/workspace/whiteboard.webp",
    },
    {
      id: "notes-1",
      name: "notes.txt",
      size: 12,
      kind: "text",
      mediaType: "text/plain",
      path: "/workspace/notes.txt",
    },
  ];
  const html = renderToStaticMarkup(
    createElement(ConversationProvider, {
      client: {} as ConversationClient,
      attachments: new HttpAttachmentClient({} as never),
      children: createElement(MessageAttachments, { agentId, attachments }),
    }),
  );
  const content = `/v1/agents/${agentId}/attachments/image-1/content`;
  assert.equal(viewerControls(html), 1);
  assert.ok(
    html.includes(
      `<a class="chat-image-link" href="${content}" target="_blank" rel="noopener noreferrer" aria-label="View whiteboard.webp full screen" aria-haspopup="dialog"><img src="${content}" alt="whiteboard.webp"`,
    ),
  );
  assert.ok(html.includes('download="notes.txt"'));
  assert.ok(!html.includes('role="dialog"'));
});
