import { randomUUID } from "node:crypto";
import type { BrowserContext } from "@playwright/test";
import { activityWorkspace } from "../../conversation/fixture/teammate-activity.js";

/** A saved public post, with a historical name and avatar independent of current membership. */
export function message(text: string, name?: string) {
  return {
    id: randomUUID(),
    createdAt: "2026-10-12T10:05:00Z",
    text,
    sender: name
      ? {
          id: name.toLowerCase(),
          name,
          avatarId: name === "Avery" ? "avatar-03" : "avatar-26",
        }
      : null,
  };
}

/** Mutable server responses shared between the pages in a single synthetic account. */
export async function channelWorkspace(context: BrowserContext) {
  await activityWorkspace(context);
  const state = { failNextPost: false, sends: 0, stops: 0 };
  const channels = new Map<string, ReturnType<typeof record>>();
  /** Start with an empty, idle public history. */
  function record(
    name: string,
    memberIds = ["avery", "blake"],
    followUpLimit = 128,
  ) {
    return {
      channel: {
        id: randomUUID(),
        createdAt: "2026-10-12T10:00:00Z",
        revision: randomUUID(),
        name,
        memberIds,
        followUpLimit,
      },
      messages: [] as ReturnType<typeof message>[],
      activity: {
        status: "idle",
        round: 0,
        workingIds: [] as string[],
        failedIds: [] as string[],
      },
    };
  }
  /** Seed a channel or handle an explicit create request. */
  function create(name: string, memberIds?: string[], followUpLimit?: number) {
    const item = record(name, memberIds, followUpLimit);
    channels.set(item.channel.id, item);
    return item;
  }
  await context.route(/\/v1\/channels(?:\/.*)?$/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const [, , , id, action] = url.pathname.split("/");
    const method = request.method();
    const body = request.postDataJSON();
    if (!id) {
      if (method === "POST")
        return route.fulfill({
          status: 201,
          json: create(body.name, body.memberIds, body.followUpLimit).channel,
        });
      return route.fulfill({
        json: { channels: [...channels.values()].map((item) => item.channel) },
      });
    }
    const item = channels.get(id);
    if (!item)
      return route.fulfill({
        status: 404,
        json: { code: "CHANNEL_NOT_FOUND" },
      });
    if (action === "messages") {
      if (method === "POST") {
        state.sends++;
        if (body.revision !== item.channel.revision)
          return route.fulfill({
            status: 409,
            json: { code: "CHANNEL_CHANGED" },
          });
        if (state.failNextPost) {
          state.failNextPost = false;
          return route.fulfill({
            status: 503,
            json: { code: "UNAVAILABLE", message: "private error detail" },
          });
        }
        const post = message(body.text);
        item.messages.push(
          post,
          message("I can draft the **outline**.", "Avery"),
          message("I’ll review it with Avery.", "Blake"),
        );
        item.activity = {
          status: "running",
          round: 1,
          workingIds: ["avery"],
          failedIds: [],
        };
        return route.fulfill({ status: 202, json: { messageId: post.id } });
      }
      const before = url.searchParams.get("before");
      const end = before
        ? item.messages.findIndex((post) => post.id === before)
        : item.messages.length;
      const start = Math.max(0, end - 100);
      return route.fulfill({
        json: {
          ...item,
          messages: item.messages.slice(start, end),
          nextCursor: start ? item.messages[start]!.id : null,
        },
      });
    }
    if (action === "stop" && method === "POST") {
      state.stops++;
      item.activity = { ...item.activity, status: "stopped", workingIds: [] };
      return route.fulfill({ status: 204 });
    }
    if (
      (body?.revision ?? url.searchParams.get("revision")) !==
      item.channel.revision
    )
      return route.fulfill({ status: 409, json: { code: "CHANNEL_CHANGED" } });
    if (method === "DELETE") {
      channels.delete(id);
      return route.fulfill({ status: 204 });
    }
    if (method === "PUT") {
      Object.assign(item.channel, body, { revision: randomUUID() });
      item.activity = { ...item.activity, status: "idle", workingIds: [] };
      return route.fulfill({ json: item.channel });
    }
    return route.fulfill({ status: 405 });
  });
  return { state, channels, create };
}
