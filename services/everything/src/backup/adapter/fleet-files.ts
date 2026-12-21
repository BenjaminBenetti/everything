import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  rm,
  rmdir,
  statfs,
  type FileHandle,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { FleetInventory, localFleetPath } from "../model/fleet-files.js";

const block = 64 * 1024;
const readOnly =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const endDirectory = Buffer.from([0]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// ===========================================
// Read-only traversal and private socket transfer
// ===========================================

/** Read only a small decision or legacy document. Never decode files in the live Fleet tree. */
export async function readFleetDocument(
  path: string,
  limit: number,
): Promise<unknown> {
  const file = await open(path, readOnly);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit)
      throw new Error("Invalid Fleet document.");
    const buffer = Buffer.alloc(info.size + 1);
    if ((await file.read(buffer)).bytesRead !== info.size)
      throw new Error("Fleet document changed during transfer.");
    return JSON.parse(decoder.decode(buffer.subarray(0, info.size)));
  } finally {
    await file.close();
  }
}

/** Linux keeps the opened directory pinned while its children are checked and opened. */
function pinned(dir: FileHandle) {
  return "/proc/self/fd/" + dir.fd;
}

/** An identical device number alone wouldn't detect a nested bind mount. */
async function mount(file: FileHandle) {
  const info = await readFile("/proc/self/fdinfo/" + file.fd, "utf8");
  const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
  if (!id) throw new Error("Cannot identify the Fleet filesystem.");
  return id;
}

/** The decision, both generations and the live folder must support same-mount atomic rename. */
export async function fleetMount(path: string) {
  const dir = await open(path, readOnly | constants.O_DIRECTORY);
  try {
    return await mount(dir);
  } finally {
    await dir.close();
  }
}

/** Sync the directory entry changes that make a replacement durable. */
export async function syncFleetDirectory(path: string) {
  const dir = await open(path, readOnly | constants.O_DIRECTORY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** Sort within bounded listings for a stable review digest. Never open excluded live subtrees. */
export async function fleetNames(
  directory: string,
  live: boolean,
  parent = "",
  inventory = new FleetInventory(),
) {
  const names: string[] = [];
  let count = 0;
  // Decode the original bytes strictly. Replacing an invalid byte could select another file.
  for await (const entry of await opendir(directory, { encoding: "hex" })) {
    if (++count > 500_000) throw new Error("Invalid Fleet directory.");
    const name = decoder.decode(Buffer.from(entry.name, "hex"));
    if (live && (entry.isSocket() || localFleetPath(parent, name))) continue;
    names.push(inventory.path(parent, name));
  }
  return names.sort();
}

/**
 * Frame each component as a byte-length, a signed file size (-1 for a directory), then the
 * UTF-8 name and contents. A zero length ends a directory. Only the socket uses this framing.
 * The encrypted archive contains ordinary files and directories, handled by the existing codec.
 */
async function* directory(
  dir: FileHandle,
  parent: string,
  live: boolean,
  inventory: FleetInventory,
  rootMount: string,
): AsyncGenerator<Buffer> {
  for (const relative of await fleetNames(
    pinned(dir),
    live,
    parent,
    inventory,
  )) {
    const name = basename(relative);
    const path = join(pinned(dir), name);
    const entry = await lstat(path);
    if (!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1))
      throw new Error("Unsupported Fleet link or special file.");
    const size = entry.isDirectory() ? -1 : entry.size;
    inventory.add(size);
    const file = await open(
      path,
      readOnly | (size === -1 ? constants.O_DIRECTORY : 0),
    );
    try {
      const before = await file.stat();
      if (
        before.dev !== entry.dev ||
        before.ino !== entry.ino ||
        // Directories on a volume with fsGroup can inherit setgid. Never transfer that mode.
        before.mode & (size === -1 ? 0o5000 : 0o7000) ||
        (size >= 0 && (before.nlink !== 1 || before.size !== size)) ||
        (await mount(file)) !== rootMount
      )
        throw new Error("The Fleet file changed or crossed a mount.");
      const header = Buffer.alloc(9 + Buffer.byteLength(name));
      header.writeUInt8(header.length - 9);
      header.writeBigInt64BE(BigInt(size), 1);
      header.write(name, 9);
      yield header;
      if (size === -1) {
        yield* directory(file, relative, live, inventory, rootMount);
      } else {
        for (let left = size; left > 0;) {
          const data = Buffer.allocUnsafe(Math.min(block, left));
          const { bytesRead } = await file.read(data);
          if (!bytesRead) throw new Error("Truncated Fleet file.");
          left -= bytesRead;
          yield data.subarray(0, bytesRead);
        }
        const after = await file.stat();
        if (
          after.size !== size ||
          after.ctimeMs !== before.ctimeMs ||
          after.nlink !== 1
        )
          throw new Error("The Fleet file changed during transfer.");
      }
    } finally {
      await file.close();
    }
  }
  yield endDirectory;
}

/** An installation which hasn't used Fleet yet has a valid empty snapshot. */
export async function* fleetFiles(
  root: string,
  live: boolean,
  inventory = new FleetInventory(),
) {
  let dir;
  try {
    dir = await open(root, readOnly | constants.O_DIRECTORY);
  } catch (error) {
    if (!live || (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw error;
    yield endDirectory;
    return;
  }
  try {
    yield* directory(dir, "", live, inventory, await mount(dir));
  } finally {
    await dir.close();
  }
}

/** Hash exactly the transferable names and bytes. Daemon logs, discovery and mtimes don't vote. */
export async function inspectFleet(root: string, live: boolean) {
  const hash = createHash("sha256");
  const inventory = new FleetInventory();
  for await (const block of fleetFiles(root, live, inventory))
    hash.update(block);
  return { revision: hash.digest("hex"), totals: inventory.totals };
}

// ===========================================
// Receive into an unpublished, new directory
// ===========================================

/** Read exact, bounded chunks regardless of how the Unix socket splits a member. */
class Reader {
  private rest: Buffer = Buffer.alloc(0);
  private readonly source: AsyncIterator<Buffer>;
  constructor(input: AsyncIterable<Buffer>) {
    this.source = input[Symbol.asyncIterator]();
  }

  async take(size: number) {
    const result = Buffer.allocUnsafe(size);
    let at = 0;
    while (at < size) {
      if (!this.rest.length) {
        const part = await this.source.next();
        if (part.done) throw new Error("Truncated Fleet transfer.");
        this.rest = part.value;
      }
      const used = this.rest.copy(result, at);
      this.rest = this.rest.subarray(used);
      at += used;
    }
    return result;
  }

  async finish() {
    if (this.rest.length || !(await this.source.next()).done)
      throw new Error("Unexpected Fleet transfer suffix.");
  }

  async cancel() {
    await this.source.return?.();
  }
}

/** Clear a PVC's inherited setgid bit as well as any group access before publishing a tree. */
export async function createFleetDirectory(path: string) {
  await mkdir(path, { mode: 0o700 });
  try {
    await chmod(path, 0o700);
  } catch (error) {
    await rmdir(path);
    throw error;
  }
}

/** Newly created parent directories contain no links. No input mode or ownership is installed. */
async function receive(
  input: Reader,
  target: string,
  parent: string,
  inventory: FleetInventory,
) {
  for (;;) {
    const length = (await input.take(1)).readUInt8();
    if (!length) break;
    const size = Number((await input.take(8)).readBigInt64BE());
    const name = decoder.decode(await input.take(length));
    const relative = inventory.path(parent, name);
    inventory.add(size);
    const path = join(target, name);
    const space = await statfs(target);
    if (space.bavail * space.bsize < size + (64 << 20))
      throw new Error("Insufficient space for Fleet files.");
    if (size === -1) {
      await createFleetDirectory(path);
      await receive(input, path, relative, inventory);
    } else {
      const file = await open(path, "wx", 0o600);
      try {
        for (let left = size; left > 0; left -= block)
          await file.writeFile(await input.take(Math.min(block, left)));
        await file.sync();
      } finally {
        await file.close();
      }
    }
  }
  await syncFleetDirectory(target);
}

/** A failed or interrupted copy can never be mistaken for a complete tree. */
export async function receiveFleet(
  input: AsyncIterable<Buffer>,
  target: string,
) {
  const reader = new Reader(input);
  await createFleetDirectory(target);
  try {
    await receive(reader, target, "", new FleetInventory());
    await reader.finish();
  } catch (error) {
    await reader.cancel().catch(() => {});
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}
