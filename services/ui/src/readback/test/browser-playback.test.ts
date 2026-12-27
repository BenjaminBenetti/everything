import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { browserPlayback } from "../adapter/browser-playback.js";
import { readbackVolume } from "../adapter/readback-volume.js";

test("Web Audio discards a stale decode and releases a suspended buffer even without an ended event", async (context) => {
  const events: string[] = [];
  let finish!: () => void;
  const decoding = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const page = { hidden: false };
  const volume = { gain: { value: 0 }, connect() {}, disconnect() {} };
  class Device {
    state = "suspended";
    createGain() {
      return volume;
    }
    async resume() {
      this.state = "running";
    }
    async suspend() {
      this.state = "suspended";
    }
    async close() {
      events.push("closed");
    }
    async decodeAudioData() {
      await decoding;
      return {};
    }
    createBufferSource() {
      return {
        connect(destination: unknown) {
          assert.equal(destination, volume);
          events.push("connected");
        },
        start() {
          events.push("started");
        },
        stop() {
          events.push("stopped");
        },
        disconnect() {
          events.push("disconnected");
        },
      };
    }
  }
  // Replace only the browser globals for this test. No output device or microphone is opened.
  for (const [name, value] of Object.entries({
    document: page,
    AudioContext: Device,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }

  const output = browserPlayback.open(() => {});
  assert.equal(volume.gain.value, 1);
  assert.ok(await output.resume());
  const bytes = new ArrayBuffer(1);
  const never = () => assert.fail("Stale audio cannot start");
  const stale = new AbortController();
  const result = output.play(bytes, stale.signal, never);
  stale.abort();
  finish();
  await assert.rejects(result, { name: "AbortError" });
  const active = new AbortController();
  page.hidden = true;
  await assert.rejects(output.play(bytes, active.signal, never), /hidden/);
  assert.equal(events.length, 0);

  page.hidden = false;
  const playback = output.play(bytes, active.signal, () =>
    events.push("ready"),
  );
  await settle();
  await output.pause();
  assert.equal(output.running, false);
  active.abort();
  await playback;
  output.close();
  assert.deepEqual(events, [
    "connected",
    "started",
    "ready",
    "stopped",
    "disconnected",
    "closed",
  ]);
});

test("the same output ramps live volume, resumes at the paused choice and stops following after close", async (context) => {
  const changes: unknown[] = [];
  const destination = {};
  const gain = {
    value: 0,
    cancelScheduledValues(time: number) {
      changes.push(["cancel", time]);
    },
    setValueAtTime(value: number, time: number) {
      changes.push(["set", value, time]);
      this.value = value;
    },
    linearRampToValueAtTime(value: number, time: number) {
      changes.push(["ramp", value, time]);
      this.value = value;
    },
  };
  class Device {
    state = "running";
    currentTime = 2;
    destination = destination;
    createGain() {
      return {
        gain,
        connect(target: unknown) {
          assert.equal(target, destination);
          changes.push("connected");
        },
        disconnect() {
          changes.push("disconnected");
        },
      };
    }
    async suspend() {
      this.state = "suspended";
    }
    async resume() {
      this.state = "running";
    }
    async close() {}
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", {
    configurable: true,
    value: Device,
  });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "AudioContext", previous);
    else Reflect.deleteProperty(globalThis, "AudioContext");
    readbackVolume.set(100);
  });

  readbackVolume.set(75);
  const output = browserPlayback.open(() => {});
  assert.equal(gain.value, 0.75);
  readbackVolume.set(0);
  await output.pause();
  readbackVolume.set(38);
  assert.equal(output.running, false);
  assert.ok(await output.resume());
  assert.equal(gain.value, 0.38);
  output.close();
  readbackVolume.set(50);
  assert.deepEqual(changes, [
    "connected",
    ["cancel", 2],
    ["set", 0.75, 2],
    ["ramp", 0, 2.015],
    ["cancel", 2],
    ["set", 0.38, 2],
    "disconnected",
  ]);
  const next = browserPlayback.open(() => {});
  assert.equal(gain.value, 0.5);
  next.close();
});

test("losing a held Web Lock reports cancellation once, while a normal release or hidden tab stays quiet", async (context) => {
  const page = { hidden: false };
  let lost = 0;
  let requests = 0;
  let steal!: () => void;
  const locks = {
    request(
      name: string,
      options: LockOptions,
      acquire: (lock: object) => Promise<void>,
    ) {
      assert.equal(name, "everything-readback");
      assert.equal(options.ifAvailable, true);
      requests++;
      return Promise.race([
        acquire({}),
        new Promise<void>((_, reject) => {
          steal = () => reject(new Error("Lost lock"));
        }),
      ]);
    },
  };
  for (const [name, value] of Object.entries({
    document: page,
    navigator: { locks },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const onLost = () => {
    lost++;
  };
  const first = new AbortController();
  assert.equal(await browserPlayback.claim(first.signal, onLost), true);
  steal();
  await settle();
  assert.equal(lost, 1);
  first.abort();
  const second = new AbortController();
  assert.equal(await browserPlayback.claim(second.signal, onLost), true);
  second.abort();
  await settle();
  page.hidden = true;
  assert.equal(
    await browserPlayback.claim(new AbortController().signal, onLost),
    false,
  );
  assert.equal(requests, 2);
  assert.equal(lost, 1);
});
