import { lstat, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { MemberScope } from "../../channel/model/channel.js";

const scopeEntry = "everything-channel";
const cursorEntry = "everything-channel-through";
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Resolve only a canonical private pair under the same hidden mount as the direct session. */
async function channelFile(cwd: string, scope: MemberScope, create: boolean) {
  if (!uuid.test(scope.channelId) || !uuid.test(scope.agentId))
    throw new Error("Invalid channel session scope");
  let directory = cwd;
  for (const part of ["", ".pi", "channels"]) {
    directory = path.join(directory, part);
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Unsafe channel session directory");
  }
  const file = path.join(directory, scope.channelId + ".jsonl");
  const info = await lstat(file).catch(missing);
  if (info && (!info.isFile() || info.nlink !== 1))
    throw new Error("Unsafe channel session file");
  return { directory, file, exists: !!info };
}

/** Suppress only absence, never permission or directory errors. */
function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

/** An explicit file and a private scope marker prevent accidental main, fork or cross-channel resume. */
export async function openChannelHistory(cwd: string, scope: MemberScope) {
  const { directory, file, exists } = await channelFile(cwd, scope, true);
  const manager = SessionManager.open(file, directory, cwd);
  const identity = JSON.stringify([
    scope.ownerId,
    scope.agentId,
    scope.channelId,
  ]);
  const entries = manager.getEntries();
  if (exists) {
    const first = entries[0];
    if (
      first?.type !== "custom" ||
      first.customType !== scopeEntry ||
      first.data !== identity ||
      manager.getHeader()?.parentSession
    )
      throw new Error("Channel session does not match this member");
  } else manager.appendCustomEntry(scopeEntry, identity);
  // Pi saves each incoming prompt before inference. Count it even if the turn was interrupted,
  // but ignore a checkpoint left by a failure before the input itself reached the file.
  const input = entries.findLastIndex(
    (entry) => entry.type === "message" && entry.message.role === "user",
  );
  const last = entries.findLast(
    (entry, index) =>
      index < input &&
      entry.type === "custom" &&
      entry.customType === cursorEntry,
  );
  const after =
    last?.type === "custom" &&
    typeof last.data === "string" &&
    uuid.test(last.data)
      ? last.data
      : undefined;
  return {
    manager,
    after,
    /** Precede the next input with its public boundary, outside model-visible messages. */
    begin(through: string) {
      manager.appendCustomEntry(cursorEntry, through);
    },
  };
}

/** Forget only this channel's file, including for a former member who never took a turn. */
export async function forgetChannelHistory(
  cwd: string,
  scope: MemberScope,
): Promise<void> {
  try {
    const { file } = await channelFile(cwd, scope, false);
    await unlink(file);
  } catch (error) {
    missing(error as NodeJS.ErrnoException);
  }
}
