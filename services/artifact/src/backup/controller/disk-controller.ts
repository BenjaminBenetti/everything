import type { FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { Type, type Static } from "typebox";
import type { AppWriterGate } from "../adapter/app-writer-gate.js";
import type { DiskControl } from "../adapter/disk-control.js";
import { backupUuid } from "../model/secret-address.js";

const id = Type.String({ pattern: "^[a-f0-9]{32}$" });
const lease = Type.Object(
  { id, replaced: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);
const command = Type.Object(
  {
    id,
    app: Type.String({ pattern: backupUuid.source }),
    gi: Type.Integer({ minimum: 1, maximum: 50 }),
    mode: Type.Union([
      Type.Literal("populate"),
      Type.Literal("capture"),
      Type.Literal("retire"),
    ]),
    anchor: Type.Optional(Type.String({ maxLength: 128, minLength: 1 })),
  },
  { additionalProperties: false },
);
export interface DiskEndpoint {
  token: string;
  disks: DiskControl;
  writers: AppWriterGate;
}

export async function diskController(app: FastifyInstance, s: DiskEndpoint) {
  const want = Buffer.from("Bearer " + s.token);
  app.addHook("onRequest", async (r, w) => {
    const raw = Buffer.from(r.headers.authorization ?? "");
    if (raw.length !== want.length || !timingSafeEqual(raw, want))
      return w.code(403).send();
  });
  app.post("/probe", async () => ({ version: 1 }));
  for (const op of ["pause", "resume", "list"] as const)
    app.post<{ Body: Static<typeof lease> }>(
      "/" + op,
      { schema: { body: lease } },
      async (r, w) => {
        try {
          if (op === "list") return { disks: await s.disks.list(r.body.id) };
          if (op === "pause") await s.writers.pause(r.body.id);
          else await s.writers.resume(r.body.id, r.body.replaced === true);
          return {};
        } catch {
          return w.code(409).send();
        }
      },
    );
  for (const op of ["open", "close", "commit", "abort"] as const)
    app.post<{ Body: Static<typeof command> }>(
      "/" + op,
      { schema: { body: command } },
      async (r, w) => {
        try {
          if (op === "open") return await s.disks.open(r.body);
          if (op === "close") await s.disks.close(r.body);
          else await s.disks.resolve(r.body, op === "commit");
          return {};
        } catch {
          return w.code(409).send();
        }
      },
    );
}
