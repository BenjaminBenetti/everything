import type { FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { type Static } from "typebox";
import { SessionCipher } from "@everything/security/session-cipher";
import type { NamedSecrets } from "../interface/named-secrets.js";
import { location } from "../model/secret-address.js";
import { readSecret, replaceSecret } from "../schema/named-secret-schema.js";

export interface SecretEndpoint {
  store: NamedSecrets;
  token: string;
  cipher: SessionCipher;
}

/** The internal port exposes only these typed operations to the release backup identity. Values
 * crossing the in-cluster HTTP channel stay sealed and bound to their derived Kubernetes name. */
export async function namedSecretController(
  app: FastifyInstance,
  endpoint: SecretEndpoint,
) {
  const expected = Buffer.from("Bearer " + endpoint.token);
  app.addHook("onRequest", async (req, reply) => {
    const raw = Buffer.from(req.headers.authorization ?? "");
    if (raw.length !== expected.length || !timingSafeEqual(raw, expected))
      return reply.code(403).send();
  });
  app.post("/probe", async () => ({ version: 1 }));
  app.post<{ Body: Static<typeof readSecret> }>(
    "/read",
    { schema: { body: readSecret } },
    async (req, reply) => {
      try {
        const { address } = req.body;
        const current = await endpoint.store.read(address);
        return {
          sealed: await endpoint.cipher.seal(
            JSON.stringify({ name: location(address).name, current }),
          ),
        };
      } catch {
        return reply.code(409).send();
      }
    },
  );
  app.post<{ Body: Static<typeof replaceSecret> }>(
    "/replace",
    { schema: { body: replaceSecret } },
    async (req, reply) => {
      try {
        const { address, previous, sealed } = req.body;
        let next = null;
        if (sealed !== null) {
          const opened = JSON.parse(await endpoint.cipher.open(sealed));
          if (opened.name !== location(address).name || !opened.next)
            throw new Error("Unexpected grant address.");
          next = opened.next;
        }
        await endpoint.store.replace(address, previous, next);
        return {};
      } catch {
        return reply.code(409).send();
      }
    },
  );
}
