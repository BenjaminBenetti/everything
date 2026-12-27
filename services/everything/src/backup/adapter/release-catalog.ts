import { PostgresCatalog } from "@everything/persistence/backup";
import { Not, type DataSource } from "typeorm";
import { SessionEntity } from "../../session/schema/session-entity.js";
import { hkdfSync } from "node:crypto";
import { SessionCipher } from "@everything/security/session-cipher";
import { transferKey, transferProvider } from "./portable-credentials.js";

function portableCipher(text: string) {
  const root = Buffer.from(text, "base64url");
  if (root.length !== 32 || root.toString("base64url") !== text)
    throw new Error("Invalid key.");
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      root,
      Buffer.alloc(0),
      "Everything portable catalog fields v1",
      32,
    ),
  );
  try {
    return new SessionCipher(key.toString("base64"));
  } finally {
    root.fill(0);
    key.fill(0);
  }
}

/** Trusted policy shared by isolated transfers and the release-owned PostgreSQL endpoint. */
export function releaseCatalog(
  db: DataSource,
  release: boolean,
  operation: string,
  text: string | undefined,
  installationKey: string,
  localSession?: string,
) {
  const local = new SessionCipher(installationKey);
  const portable = text ? portableCipher(text) : undefined;
  if (["capture", "stage", "validate"].includes(operation) && !portable)
    throw new Error("Missing portable key.");
  const source = operation === "capture" ? local : portable!;
  const target = operation === "capture" ? portable! : local;
  return new PostgresCatalog(
    db,
    {
      migrations: "everything_migrations",
      exclude: ["browser_sessions"],
      tableAdditions: [
        {
          migration: "ReadbackRewrite1794096000000",
          tables: ["agent_readback_rewrite"],
        },
        {
          migration: "AgentReadback1794009600000",
          tables: ["agent_readback"],
        },
        {
          migration: "Channels1793923200000",
          tables: ["channels", "channel_members", "channel_messages"],
        },
      ],
      ...(localSession
        ? {
            localReset: {
              table: "browser_sessions",
              async clearOthers(runner) {
                await runner.manager
                  .getRepository(SessionEntity)
                  .delete({ tokenHash: Not(localSession) });
              },
            },
          }
        : {}),
      tables: [
        { name: "agents" },
        { name: "messages", sequence: "sequence" },
        {
          name: "attachments",
          // An unfinished upload has no published message attachment or durable file contract.
          savedRecord: (doc) => JSON.parse(doc).status !== "uploading",
        },
        { name: "general_settings" },
        { name: "workspace_interactions" },
        { name: "updates", sequence: "sequence" },
        { name: "agent_jobs" },
        { name: "agent_job_runs" },
        { name: "channels" },
        { name: "channel_members" },
        { name: "channel_messages", sequence: "sequence" },
        { name: "agent_readback" },
        { name: "agent_readback_rewrite" },
        {
          name: "keys",
          transform: async (doc) =>
            JSON.stringify(await transferKey(JSON.parse(doc), source, target)),
        },
        {
          name: "provider_connections",
          transform: async (doc) =>
            JSON.stringify(
              await transferProvider(JSON.parse(doc), source, target),
            ),
        },
      ],
    },
    release ? "everything" : undefined,
  );
}
