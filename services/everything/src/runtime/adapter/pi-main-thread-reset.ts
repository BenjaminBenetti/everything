import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readFile,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { MainThreadReset } from "../../conversation/interface/main-thread-reset.js";
import type {
  MessageRepository,
  MessageScope,
} from "../../conversation/interface/message-repository.js";
import type { WorkspaceReconciler } from "../../workspace/service/workspace-reconciler.js";

/** Pi only resumes .jsonl files. The pending file contains a new header, never a transcript. */
const pending = ".main-reset";

/**
 * Replace only the main session's entries, including compactions. Its ID and path anchor the
 * existing fork tree. No provider, model, workspace tool or fork needs to be opened to reset it.
 */
export class PiMainThreadReset implements MainThreadReset {
  // ===========================================
  // Construction
  // ===========================================

  /** Use the same workspace maintenance fence as teammate removal. */
  constructor(
    private readonly workspaces: Pick<
      WorkspaceReconciler,
      "directory" | "withWrite"
    >,
    private readonly messages: Pick<MessageRepository, "reset" | "isEmpty">,
  ) {}

  // ===========================================
  // Reset and recovery
  // ===========================================

  /** Stage under the database lock, then atomically replace the main transcript after commit. */
  async reset(
    scope: MessageScope,
    lastMessageId: string | null,
    release: (sessionId?: string) => Promise<void>,
  ): Promise<void> {
    await this.withSessions(scope, async (directory, cwd) => {
      if (directory) await this.resolvePending(scope, directory, cwd);
      let target: string | undefined;
      await this.messages.reset(scope, lastMessageId, async () => {
        const main = directory && (await this.current(directory, cwd));
        await release(main?.id);
        if (!directory || !main) return;
        target = main.target;
        await this.stage(directory, cwd, main);
      });
      if (directory && target) {
        await rename(`${directory.path}/${pending}`, target);
        await directory.handle.sync();
      }
    });
  }

  /** No new turn may start between committing a reset and installing its empty history. */
  async recover(scope: MessageScope): Promise<void> {
    const cwd = this.workspaces.directory(scope.agentId);
    if (!(await exists(path.join(cwd, ".pi", "sessions", pending)))) return;
    await this.withSessions(scope, async (directory) => {
      if (!directory) throw new Error("Missing session directory");
      await this.resolvePending(scope, directory, cwd);
    });
  }

  /**
   * A crash or connection loss can leave the commit result unknown. No message can be appended
   * until recovery under the teammate lock. Retained messages mean rollback. For an already
   * empty chat the only change to finish is clearing any private context.
   */
  private async resolvePending(
    scope: MessageScope,
    directory: SessionDirectory,
    cwd: string,
  ): Promise<void> {
    const file = `${directory.path}/${pending}`;
    const info = await exists(file);
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1 || info.size > 8192)
      throw new Error("Invalid pending session");
    const main = await this.current(directory, cwd);
    const header = JSON.parse(await readFile(file, "utf8"));
    if (
      !main ||
      header.type !== "session" ||
      header.id !== main.id ||
      header.cwd !== cwd
    )
      throw new Error("Pending session does not match the main thread");
    if (await this.messages.isEmpty(scope)) await rename(file, main.target);
    else await unlink(file);
    await directory.handle.sync();
  }

  // ===========================================
  // Native history
  // ===========================================

  /** Publish only a complete, durable header. A failed write must not become a recovery marker. */
  private async stage(
    directory: SessionDirectory,
    cwd: string,
    main: MainSession,
  ) {
    const header = SessionManager.inMemory(cwd, { id: main.id }).getHeader();
    const temporary = `${directory.path}/${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(header) + "\n");
      await file.sync();
      // Pi resumes by modification time. Even after clock skew, never fall back to another file.
      if ((await file.stat()).mtimeMs <= main.latestOther)
        throw new Error("Ambiguous main session");
      await rename(temporary, `${directory.path}/${pending}`);
      await directory.handle.sync();
    } catch (error) {
      await unlink(temporary).catch(missing);
      throw error;
    } finally {
      await file.close();
    }
  }

  /** Use Pi's resume rule and fail closed if an existing session cannot be identified. */
  private async current(
    directory: SessionDirectory,
    cwd: string,
  ): Promise<MainSession | undefined> {
    const histories = new Map<string, number>();
    for (const name of await readdir(directory.path)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(directory.path, name);
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1)
        throw new Error("Invalid session file");
      histories.set(file, info.mtimeMs);
    }
    if (!histories.size) return;
    const main = SessionManager.continueRecent(cwd, directory.path);
    const target = main.getSessionFile();
    if (!target || !histories.delete(target))
      throw new Error("Unable to identify the main session");
    return {
      id: main.getSessionId(),
      target,
      latestOther: Math.max(...histories.values()),
    };
  }

  /** Hold each parent open and refuse links. A never-used teammate may have no session folder. */
  private withSessions(
    scope: MessageScope,
    work: (
      directory: SessionDirectory | undefined,
      cwd: string,
    ) => Promise<void>,
  ): Promise<void> {
    return this.workspaces.withWrite(scope.agentId, async () => {
      const cwd = this.workspaces.directory(scope.agentId);
      const handles: FileHandle[] = [];
      try {
        let folder = cwd;
        for (const part of ["", ".pi", "sessions"]) {
          const handle = await open(
            path.join(folder, part),
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          ).catch(missing);
          if (!handle) return await work(undefined, cwd);
          handles.push(handle);
          folder = `/proc/self/fd/${handle.fd}`;
        }
        await work({ path: folder, handle: handles.at(-1)! }, cwd);
      } finally {
        for (const handle of handles.reverse()) await handle.close();
      }
    });
  }
}

/** A directory held through the whole transaction, even if a name changes underneath it. */
interface SessionDirectory {
  readonly path: string;
  readonly handle: FileHandle;
}

/** The chosen native history and the newest other file Pi could otherwise resume. */
interface MainSession {
  readonly id: string;
  readonly target: string;
  readonly latestOther: number;
}

/** Treat only absence as a fresh workspace. */
function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

/** Inspect a pending header without following links. */
function exists(file: string) {
  return lstat(file).catch(missing);
}
