import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

/** One PostgreSQL JSON record at a time. Length framing bounds a damaged or oversized record
 * before allocating memory, including a file with no newline. PostgreSQL produces the JSON text. */
export const maxRecordBytes = 16 * 1024 * 1024;

export async function writeRecord(
  file: FileHandle,
  record: string,
): Promise<void> {
  const data = Buffer.from(record);
  if (!data.length || data.length > maxRecordBytes)
    throw new Error("Unsupported backup record size.");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  await file.writeFile(length);
  await file.writeFile(data);
}

async function readInto(
  file: FileHandle,
  target: Buffer,
  allowEnd: boolean,
): Promise<boolean> {
  let done = 0;
  while (done < target.length) {
    const { bytesRead } = await file.read(
      target,
      done,
      target.length - done,
      null,
    );
    if (bytesRead === 0) {
      if (allowEnd && done === 0) return false;
      throw new Error("Truncated database backup.");
    }
    done += bytesRead;
  }
  return true;
}

/** Stream from a regular file within the validated, private archive projection. */
export async function* records(path: string): AsyncGenerator<string> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await file.stat()).isFile())
      throw new Error("Expected regular record file.");
    const size = Buffer.alloc(4);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (await readInto(file, size, true)) {
      const n = size.readUInt32BE();
      if (n < 1 || n > maxRecordBytes)
        throw new Error("Unsupported backup record size.");
      const data = Buffer.alloc(n);
      await readInto(file, data, false);
      yield decoder.decode(data);
    }
  } finally {
    await file.close();
  }
}
