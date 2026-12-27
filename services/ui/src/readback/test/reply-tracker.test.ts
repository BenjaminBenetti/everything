import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@everything/conversation-contracts";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import { ReplyTracker } from "../model/reply-tracker.js";

/** All timestamps deliberately tie. Insertion order is the order of the latest page. */
const createdAt = "2026-12-27T00:00:00Z";
function dm(id: string, role: ChatMessage["role"] = "assistant"): ChatMessage {
  return { id, role, createdAt, text: "Only in history", attachments: [] };
}
function post(id: string, name?: string): ChannelMessage {
  return {
    id,
    createdAt,
    text: "Published",
    sender: name ? { id: name, name, avatarId: "avatar-01" } : null,
  };
}

test("deduplicate polls and skip history, prepended older pages, backfill and user posts", () => {
  const history = [dm("old"), dm("existing")];
  const tracker = new ReplyTracker(history, "teammate");
  assert.deepEqual(tracker.append(history), []);
  assert.deepEqual(tracker.append([dm("earlier"), ...history]), []);
  const page = [
    dm("old"),
    dm("backfill"),
    dm("existing"),
    dm("user", "user"),
    dm("first"),
    dm("second"),
  ];
  assert.deepEqual(tracker.append(page), [
    { agentId: "teammate", messageId: "first" },
    { agentId: "teammate", messageId: "second" },
  ]);
  assert.deepEqual(tracker.append(page), []);
  assert.deepEqual(tracker.append([dm("second"), dm("third"), dm("third")]), [
    { agentId: "teammate", messageId: "third" },
  ]);
  assert.equal(tracker.append([]), null);
});

test("an empty baseline can receive several channel speakers, a replaced log forces a fresh opt-in", () => {
  const tracker = new ReplyTracker([]);
  const posts = [
    post("prompt"),
    post("1", "A"),
    post("2", "B"),
    post("3", "A"),
  ];
  assert.deepEqual(tracker.append(posts), [
    { agentId: "A", messageId: "1" },
    { agentId: "B", messageId: "2" },
    { agentId: "A", messageId: "3" },
  ]);
  assert.deepEqual(
    tracker.append([post("2", "B"), post("3", "A"), post("u")]),
    [],
  );
  assert.equal(tracker.append([post("reset", "A")]), null);
  assert.deepEqual(new ReplyTracker(posts).append(posts), []);
});
