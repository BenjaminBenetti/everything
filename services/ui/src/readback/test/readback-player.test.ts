import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import {
  listeningHeartbeatMs,
  type ListeningTarget,
} from "@everything/conversation-contracts/readback";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import type {
  AudioOutput,
  PlaybackEnvironment,
} from "../interface/playback.js";
import type {
  AudioPart,
  ReadbackClient,
} from "../interface/readback-client.js";
import {
  ReadbackPlayer,
  type PlaybackItem,
} from "../service/readback-player.js";

/** Finish only when the test simulates the end of actual playback. */
class Output implements AudioOutput {
  running = false;
  allow = true;
  playing = false;
  starts = 0;
  closed = false;
  end = () => {};
  async resume() {
    this.running = this.allow;
    return this.running;
  }
  async pause() {
    this.running = false;
  }
  async play(_bytes: ArrayBuffer, signal: AbortSignal, started: () => void) {
    assert.ok(!this.playing && !this.closed);
    this.playing = true;
    this.starts++;
    await new Promise<void>((resolve) => {
      this.end = () => {
        this.playing = false;
        resolve();
      };
      signal.addEventListener("abort", this.end, { once: true });
      started();
    });
  }
  close() {
    this.closed = true;
    this.running = false;
  }
}
function item(messageId: string, name = "A"): PlaybackItem {
  return {
    request: {
      channelId: "public",
      messageId,
      revision: "voice-" + name,
      part: 0,
    },
    name,
  };
}
const audio: AudioPart = { bytes: new ArrayBuffer(1), parts: 1 };
const channel = {
  channelId: "public",
  revision: "group",
  voices: [
    { agentId: "a", revision: "voice-A" },
    { agentId: "b", revision: "voice-B" },
  ],
};
const fresh = async () => {};

/** A synthetic output and a lock that survives idle time between polls. */
function fixture(synthesize?: ReadbackClient["audio"]) {
  const calls: string[] = [];
  const devices: Output[] = [];
  let claimed = false;
  let allow = true;
  let lost = () => {};
  const reserved: ListeningTarget[] = [];
  const renewed: string[] = [];
  const revoked: string[] = [];
  const environment: PlaybackEnvironment = {
    open() {
      const output = new Output();
      output.allow = allow;
      devices.push(output);
      return output;
    },
    async claim(signal, onLost) {
      if (claimed) return false;
      claimed = true;
      lost = onLost;
      signal.addEventListener(
        "abort",
        () => {
          claimed = false;
        },
        { once: true },
      );
      return true;
    },
  };
  const client: Pick<ReadbackClient, "audio" | "reserve" | "renew" | "revoke"> =
    {
      async reserve(target) {
        reserved.push(target);
        return "reservation-" + reserved.length;
      },
      async renew(id) {
        renewed.push(id);
      },
      async revoke(id) {
        revoked.push(id);
      },
      async audio(request, signal) {
        calls.push(
          "messageId" in request
            ? request.messageId + "-" + request.part + "-" + request.revision
            : "preview",
        );
        return synthesize ? synthesize(request, signal) : audio;
      },
    };
  const make = () => new ReadbackPlayer(client, environment);
  return {
    player: make(),
    make,
    devices,
    calls,
    reserved,
    renewed,
    revoked,
    client,
    loseLock: () => lost(),
    block: () => {
      allow = false;
    },
  };
}

test("no work before opt-in, one speaker and part at a time, pause, skip and replay", async () => {
  const { player, devices, calls } = fixture(async (request) => {
    if ("messageId" in request && request.messageId === "empty") return null;
    return {
      ...audio,
      parts: "messageId" in request && request.messageId === "long" ? 3 : 1,
    };
  });
  player.enqueue([item("history")]);
  assert.deepEqual(calls, []);
  player.listen(channel, fresh);
  player.enqueue([item("empty"), item("long"), item("next", "B")]);
  await settle();
  const output = devices[0]!;
  assert.deepEqual(calls, ["empty-0-voice-A", "long-0-voice-A"]);
  assert.equal(player.snapshot().queued, 1);
  player.pause();
  assert.equal(player.snapshot().phase, "paused");
  player.resume();
  await settle();
  assert.equal(player.snapshot().phase, "playing");
  assert.equal(calls.length, 2);
  output.end();
  await settle();
  assert.equal(calls.at(-1), "long-1-voice-A");
  player.skip();
  await settle();
  assert.equal(calls.at(-1), "next-0-voice-B");
  assert.equal(calls.length, 4);
  output.end();
  await settle();
  assert.equal(player.snapshot().mode, "automatic");
  player.play(item("old"));
  await settle();
  assert.equal(calls.at(-1), "old-0-voice-A");
  player.stop();
  assert.equal(output.closed, true);
  assert.equal(output.playing, false);
  assert.equal(player.snapshot().mode, null);
});

test("cancel suppressed late requests, a replaced preview and microphone activity cannot restart audio", async () => {
  let release!: (value: AudioPart) => void;
  let signal!: AbortSignal;
  const { player, calls, devices } = fixture(async (_request, current) => {
    signal = current;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  let confirmed = false;
  player.play({
    request: { provider: "xai", voiceId: "voice" },
    onPreview: () => {
      confirmed = true;
    },
  });
  await settle();
  player.stop();
  assert.ok(signal.aborted);
  release(audio);
  await settle();
  assert.equal(devices[0]?.starts, 0);
  assert.equal(confirmed, false);
  player.listen(channel, fresh);
  player.enqueue([item("A"), item("B")]);
  await settle();
  player.microphone(true);
  assert.ok(signal.aborted);
  release(audio);
  player.play(item("blocked"));
  await settle();
  assert.deepEqual(calls, ["preview", "A-0-voice-A"]);
  assert.equal(devices[1]?.starts, 0);
  player.microphone(false);
  assert.equal(player.snapshot().mode, null);
});

test("a blocked gesture, second tab and bounded backlog never pay for inaccessible audio", async () => {
  const { player, make, block, calls, devices } = fixture();
  block();
  let confirmed = 0;
  player.listen(channel, fresh, () => confirmed++);
  player.enqueue([item("A")]);
  const other = make();
  other.play(item("B"));
  await settle();
  assert.equal(player.snapshot().phase, "blocked");
  assert.equal(confirmed, 0);
  assert.match(other.snapshot().notice, /tab/);
  assert.deepEqual(calls, []);
  devices[0]!.allow = true;
  player.resume();
  await settle();
  assert.equal(confirmed, 1);
  assert.deepEqual(calls, ["A-0-voice-A"]);
  player.enqueue(Array.from({ length: 21 }, (_, i) => item(String(i))));
  assert.match(player.snapshot().notice, /Too many/);
  assert.ok(devices[0]?.closed);
  other.play(item("C"));
  await settle();
  assert.equal(other.snapshot().phase, "blocked");
  other.stop();
});

test("speech errors end the queue without retry, untrusted diagnostics or automatic fallback", async () => {
  const { player, calls } = fixture(async () => {
    throw new HttpRequestError(403, "PRIVATE", "READBACK_ACCESS");
  });
  player.listen(channel, fresh);
  player.enqueue([item("1"), item("2")]);
  await settle();
  assert.deepEqual(calls, ["1-0-voice-A"]);
  assert.match(player.snapshot().notice, /plan/);
  assert.doesNotMatch(player.snapshot().notice, /PRIVATE/);
  assert.equal(player.snapshot().mode, null);
});

test("a reset cancels only the matching direct chat, including its baseline, pending audio and replay", async () => {
  const { player, calls, devices } = fixture();
  player.listen({ agentId: "a", revision: "r" }, fresh);
  player.resetConversation("b");
  assert.equal(player.snapshot().mode, "automatic");
  player.resetConversation("a");
  player.enqueue([item("late")]);
  await settle();
  assert.deepEqual(calls, []);
  player.play({
    name: "A",
    request: { agentId: "a", messageId: "message", part: 0, revision: "r" },
  });
  await settle();
  player.resetConversation("a");
  assert.equal(player.snapshot().mode, null);
  assert.ok(devices[1]?.closed);
  player.listen(channel, fresh);
  player.enqueue([item("channel")]);
  await settle();
  player.resetConversation("a");
  assert.equal(player.snapshot().phase, "playing");
  player.stop();
});

test("a suspended output between parts waits for a gesture before paying again", async () => {
  const { player, calls, devices } = fixture(async () => ({
    ...audio,
    parts: 2,
  }));
  player.play(item("long"));
  await settle();
  const device = devices[0]!;
  device.running = false;
  device.end();
  await settle();
  assert.equal(player.snapshot().phase, "blocked");
  assert.deepEqual(calls, ["long-0-voice-A"]);
  player.resume();
  await settle();
  assert.deepEqual(calls, ["long-0-voice-A", "long-1-voice-A"]);
  device.end();
  await settle();
  assert.equal(player.snapshot().mode, null);
});

test("only automatic listening after the baseline and Web Lock activates cues, even across pause", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { player, make, reserved, renewed, revoked, devices, loseLock, calls } =
    fixture();
  player.play({
    request: { provider: "grok", voiceId: "sample" },
    onPreview() {},
  });
  await settle();
  player.play(item("manual"));
  await settle();
  assert.deepEqual(reserved, []);
  let release!: () => void;
  const baseline = new Promise<void>((resolve) => {
    release = resolve;
  });
  let confirmed = 0;
  player.listen(
    channel,
    () => baseline,
    () => confirmed++,
  );
  player.enqueue([item("first")]);
  const other = make();
  other.listen(channel, fresh);
  const order: string[] = [];
  const send = player.beforeSend().then(() => order.push("sent"));
  await settle();
  assert.deepEqual(order, []);
  assert.match(other.snapshot().notice, /tab/);
  assert.deepEqual(reserved, []);
  assert.equal(confirmed, 0);
  assert.equal(calls.length, 2);
  release();
  await send;
  await settle();
  assert.deepEqual(reserved, [channel]);
  assert.deepEqual(renewed, ["reservation-1"]);
  assert.equal(confirmed, 1);
  assert.deepEqual(order, ["sent"]);
  assert.equal(calls.length, 3);
  player.pause();
  context.mock.timers.tick(listeningHeartbeatMs);
  await settle();
  assert.equal(player.snapshot().phase, "paused");
  assert.deepEqual(renewed, ["reservation-1", "reservation-1"]);
  assert.equal(confirmed, 1);
  loseLock();
  assert.ok(devices[2]!.closed);
  assert.equal(player.snapshot().mode, null);
  assert.deepEqual(revoked, ["reservation-1"]);
  context.mock.timers.tick(3 * listeningHeartbeatMs);
  await settle();
  assert.equal(renewed.length, 2);
  assert.equal(calls.length, 3);
});

test("a cancelled activation cannot renew, replace or revoke a new chat's listener", async () => {
  const { player, client, renewed, revoked } = fixture();
  let release!: (id: string) => void;
  const pending = new Promise<string>((resolve) => {
    release = resolve;
  });
  const reserve = client.reserve;
  client.reserve = async () => pending;
  let confirmed = false;
  player.listen(channel, fresh, () => {
    confirmed = true;
  });
  await settle();
  player.stop();
  client.reserve = reserve;
  player.listen({ agentId: "a", revision: "r" }, fresh);
  await player.beforeSend();
  release("late");
  await settle();
  assert.deepEqual(revoked, ["late"]);
  assert.equal(confirmed, false);
  assert.deepEqual(renewed, ["reservation-1"]);
  assert.equal(player.snapshot().mode, "automatic");
  player.resetConversation("a");
  assert.deepEqual(revoked, ["late", "reservation-1"]);
});

test("mute interrupts a pending PUT and orders the next turn after the matching DELETE", async () => {
  const { player, client, calls } = fixture();
  let activated!: () => void;
  let muted!: () => void;
  let signal!: AbortSignal;
  client.renew = async (_id, current) => {
    signal = current;
    await new Promise<void>((resolve) => {
      activated = resolve;
    });
  };
  client.revoke = async () =>
    new Promise<void>((resolve) => {
      muted = resolve;
    });
  player.listen(channel, fresh);
  player.enqueue([item("new")]);
  let sent = false;
  const send = player.beforeSend().then(() => {
    sent = true;
  });
  await settle();
  assert.equal(sent, false);
  player.microphone(true);
  assert.ok(signal.aborted);
  activated();
  await settle();
  assert.equal(sent, false);
  muted();
  await send;
  assert.equal(sent, true);
  assert.equal(player.snapshot().mode, null);
  assert.deepEqual(calls, []);
});

test("a failed or stalled lease reports the interruption and releases written sends without paying or retrying", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { player, client, calls, revoked, renewed } = fixture();
  player.listen(channel, () => new Promise<void>(() => {}));
  const send = player.beforeSend();
  context.mock.timers.tick(5000);
  await send;
  assert.match(player.snapshot().notice, /Listening stopped/);
  assert.deepEqual(renewed, []);
  player.listen(channel, fresh);
  await player.beforeSend();
  client.renew = async () => {
    throw new Error("PRIVATE");
  };
  context.mock.timers.tick(listeningHeartbeatMs);
  await settle();
  assert.deepEqual(revoked, ["reservation-1"]);
  assert.equal(player.snapshot().mode, null);
  assert.match(player.snapshot().notice, /Listening stopped/);
  assert.doesNotMatch(player.snapshot().notice, /PRIVATE/);
  let confirmed = false;
  player.listen(channel, fresh, () => {
    confirmed = true;
  });
  player.enqueue([item("silent")]);
  await player.beforeSend();
  assert.equal(player.snapshot().mode, null);
  assert.deepEqual(revoked, ["reservation-1", "reservation-2"]);
  assert.equal(confirmed, false);
  assert.deepEqual(calls, []);
});

test("a lost DELETE remains bounded across a second cancelled activation and never blocks written chat", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { player, client, renewed, calls } = fixture();
  let signal!: AbortSignal;
  client.revoke = async (_id, current) => {
    signal = current;
    await new Promise<void>(() => {});
  };
  player.listen(channel, fresh);
  await player.beforeSend();
  player.stop();
  player.listen(channel, fresh);
  player.stop();
  let sent = false;
  const send = player.beforeSend().then(() => {
    sent = true;
  });
  await settle();
  assert.equal(sent, false);
  context.mock.timers.tick(1_000);
  await send;
  assert.ok(signal.aborted);
  assert.deepEqual(renewed, ["reservation-1"]);
  assert.deepEqual(calls, []);
});
