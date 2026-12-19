import assert from "node:assert/strict";
import {
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PiSubagentArchives } from "../../subagent/adapter/pi-subagent-archives.js";
import { PiForkHistory } from "../adapter/pi-fork-history.js";
import { PiMainThreadReset } from "../adapter/pi-main-thread-reset.js";
import { fixture, response } from "./compaction-fixtures.js";

const scope = { ownerId: "owner", agentId: "teammate" };

/** A single isolated teammate folder with a recording maintenance gate. */
function workspace(cwd: string) {
  return {
    directory(id: string) {
      assert.equal(id, scope.agentId);
      return cwd;
    },
    async withWrite(id: string, work: () => Promise<void>) {
      assert.equal(id, scope.agentId);
      await work();
    },
  };
}

test("reset removes native main messages and compaction, keeps forks reachable and prompts from fresh context after restart", async (context) => {
  const f = await fixture(
    context,
    "off",
    undefined,
    () => response("Done"),
    "OLD_MAIN_INPUT",
  );
  const main = f.manager();
  const cwd = main.getCwd();
  const files = workspace(cwd);
  const notes = path.join(cwd, "notes.md");
  await writeFile(notes, "Keep me");
  main.appendCompaction("OLD_CHECKPOINT", null, 123);
  const forks = new PiForkHistory(cwd, path.join(cwd, ".pi"), main);
  const fork = forks.fork("main", true);
  fork.appendMessage({
    role: "user",
    content: "Private task",
    timestamp: Date.now(),
  });
  const forkBytes = await readFile(fork.getSessionFile()!);
  const archives = new PiSubagentArchives(files);
  const before = await (
    await archives.open(scope)
  ).messages(fork.getSessionId());
  assert.equal(before.messages.at(-1)?.text, "Private task");
  await f.reopen();
  assert.match(JSON.stringify(f.entries()), /OLD_CHECKPOINT/);
  const reset = new PiMainThreadReset(files, {
    reset: async (_scope, _last, prepare) => prepare(),
    isEmpty: async () => true,
  });
  await reset.reset(scope, "last", () => f.session.dispose());
  assert.equal(f.requests.length, 1, "reset needs no provider");
  assert.deepEqual(f.entries(), []);
  assert.equal(await readFile(notes, "utf8"), "Keep me");
  assert.deepEqual(await readFile(fork.getSessionFile()!), forkBytes);
  assert.deepEqual(
    await (await archives.open(scope)).messages(fork.getSessionId()),
    before,
  );
  await f.reopen();
  assert.deepEqual(f.session.subagents?.messages(fork.getSessionId()), before);
  await f.session.prompt("FRESH_INPUT");
  const first = JSON.stringify(f.requests[1]!.input);
  assert.match(first, /FRESH_INPUT/);
  assert.doesNotMatch(first, /OLD_MAIN_INPUT|OLD_CHECKPOINT|Private task/);
  await f.reopen();
  await f.session.prompt("FOLLOW_UP");
  const next = JSON.stringify(f.requests[2]!.input);
  assert.match(next, /FRESH_INPUT/);
  assert.doesNotMatch(next, /OLD_MAIN_INPUT|OLD_CHECKPOINT/);
});

for (const committed of [true, false]) {
  test(`an interrupted reset resolves the ${committed ? "commit" : "rollback"} before reopening Pi`, async (context) => {
    const cwd = await mkdtemp(path.join(tmpdir(), "reset-recovery-"));
    context.after(() => rm(cwd, { recursive: true, force: true }));
    const dir = path.join(cwd, ".pi", "sessions");
    const main = SessionManager.create(cwd, dir);
    main.appendMessage({
      role: "user",
      content: "Original context",
      timestamp: Date.now(),
    });
    new PiForkHistory(cwd, path.join(cwd, ".pi"), main).fork("main");
    const previous = await readFile(main.getSessionFile()!);
    const storage = {
      reset: async (
        _scope: typeof scope,
        _last: string | null,
        prepare: () => Promise<void>,
      ) => {
        await prepare();
        throw new Error("connection lost");
      },
      isEmpty: async () => committed,
    };
    await assert.rejects(
      new PiMainThreadReset(workspace(cwd), storage).reset(
        scope,
        "last",
        async () => {},
      ),
      /connection lost/,
    );
    assert.deepEqual(await readFile(main.getSessionFile()!), previous);
    const restarted = new PiMainThreadReset(workspace(cwd), storage);
    await restarted.recover(scope);
    await restarted.recover(scope);
    assert.equal((await readdir(dir)).length, 1);
    const opened = SessionManager.continueRecent(cwd, dir);
    assert.equal(opened.getSessionId(), main.getSessionId());
    assert.equal(
      opened.buildSessionContext().messages.length,
      committed ? 0 : 1,
    );
    if (!committed)
      assert.deepEqual(await readFile(main.getSessionFile()!), previous);
  });
}

test("a never-used chat needs no workspace and a linked session directory cannot redirect a reset", async (context) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "reset-links-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const reset = new PiMainThreadReset(workspace(cwd), {
    reset: async (_scope, _last, prepare) => prepare(),
    isEmpty: async () => true,
  });
  await reset.reset(scope, null, async () => {});
  assert.deepEqual(await readdir(cwd), []);
  await symlink(cwd, path.join(cwd, ".pi"));
  await assert.rejects(reset.reset(scope, null, async () => {}));
  assert.deepEqual(await readdir(cwd), [".pi"]);
});

test("only the most recent native main is replaced and another history cannot become a fallback", async (context) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "reset-native-"));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, ".pi", "sessions");
  const create = (text: string) => {
    const session = SessionManager.create(cwd, dir);
    session.appendMessage({
      role: "user",
      content: text,
      timestamp: Date.now(),
    });
    return session.getSessionFile()!;
  };
  const other = create("Unrelated history");
  const main = create("Latest history");
  const original = await readFile(main);
  const previous = await readFile(other);
  const reset = new PiMainThreadReset(workspace(cwd), {
    reset: async (_scope, _last, prepare) => prepare(),
    isEmpty: async () => true,
  });
  const future = new Date(Date.now() + 60_000);
  const later = new Date(future.getTime() + 60_000);
  await utimes(other, future, future);
  await utimes(main, later, later);
  await assert.rejects(
    reset.reset(scope, "last", async () => {}),
    /Ambiguous/,
  );
  assert.deepEqual(await readFile(main), original);
  assert.equal((await readdir(dir)).length, 2);
  await utimes(other, 1, 1);
  await reset.reset(scope, "last", async () => {});
  const resumed = SessionManager.continueRecent(cwd, dir);
  assert.equal(resumed.getSessionFile(), main);
  assert.deepEqual(resumed.getEntries(), []);
  assert.deepEqual(await readFile(other), previous);
  await link(other, path.join(dir, "linked.jsonl"));
  await assert.rejects(
    reset.reset(scope, null, async () => {}),
    /Invalid session file/,
  );
  assert.deepEqual(await readFile(other), previous);
});
