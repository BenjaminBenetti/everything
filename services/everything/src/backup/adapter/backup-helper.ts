import { isBackupStore } from "@everything/settings-contracts/backup";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import type { FastifyReply } from "fastify";
import {
  BackupOperatorRequired,
  BackupRequestRejected,
  BackupSpaceRequired,
  BackupStateChanged,
  BackupUnavailable,
} from "../error/backup-errors.js";

type Command =
  | "status"
  | "export"
  | "import"
  | "part"
  | "prepare"
  | "replace"
  | "cancel"
  | "download";

/** The helper accepts only the server-generated session binding over a deployment-owned Unix socket. */
export class BackupHelper {
  constructor(private readonly socket: string) {}

  /** Forward bounded commands and stream the authorized download with ordinary HTTP backpressure. */
  async send(
    command: Command,
    session: string,
    reply: FastifyReply,
    body?: Buffer | object,
    offset?: string,
  ) {
    const data = Buffer.isBuffer(body)
      ? body
      : body
        ? Buffer.from(JSON.stringify(body))
        : undefined;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          path: "/" + command,
          method: "POST",
          agent: false,
          headers: {
            "X-Backup-Session": session,
            "Content-Length": data?.length ?? 0,
            ...(offset !== undefined ? { "X-Backup-Offset": offset } : {}),
          },
        },
        resolve,
      );
      req.once("error", () => reject(new BackupUnavailable()));
      req.setTimeout(30_000, () => req.destroy());
      req.end(data);
    });
    if (response.statusCode === 204) {
      response.resume();
      return reply.code(204).send();
    }
    if (response.statusCode === 200 && command === "download") {
      return reply
        .header("Content-Disposition", 'attachment; filename="everything.evb"')
        .type("application/octet-stream")
        .send(response);
    }
    if (response.statusCode === 200 && command === "status") {
      return reply.type("application/json").send(response);
    }
    const store = response.headers["x-backup-store"];
    if (
      response.statusCode === 503 &&
      command === "status" &&
      isBackupStore(store)
    ) {
      reply.header("X-Backup-Store", store);
    }
    response.destroy();
    if (response.statusCode === 400) throw new BackupRequestRejected();
    if (response.statusCode === 403) throw new BackupOperatorRequired();
    if (response.statusCode === 409) throw new BackupStateChanged();
    if (response.statusCode === 507) throw new BackupSpaceRequired();
    throw new BackupUnavailable();
  }
}
