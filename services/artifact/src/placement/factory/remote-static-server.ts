import { createHash } from "node:crypto";
import Fastify from "fastify";
import { Value } from "typebox/value";
import {
  artifactSlugPattern,
  type ArtifactFile,
} from "@everything/artifact-contracts";
import { fileListSchema } from "../../content/schema/content-request.js";
import { resolveStaticFile } from "../../viewing/service/static-site.js";
import { explain, sendFile } from "../../viewing/service/artifact-serving.js";
import { hostMessages } from "../../viewing/presenter/host-pages.js";
import type { RemoteRegistryReader } from "../adapter/remote-registry.js";

/** Remote sidecar, bound to loopback behind the gateway that authenticates the viewer host. */
export function remoteStaticServer(
  registry: Pick<RemoteRegistryReader, "open">,
) {
  const app = Fastify({ logger: false });
  const cache = new Map<string, ReadonlyMap<string, ArtifactFile>>();
  app.setErrorHandler((_error, _request, reply) =>
    explain(reply, 502, hostMessages.unreachable),
  );
  app.get("/*", async (request, reply) => {
    const id = request.headers["x-site-id"];
    const hash = request.headers["x-site-index"];
    const slug = request.headers["x-site-slug"];
    if (
      typeof id !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      typeof slug !== "string" ||
      slug.length > 63 ||
      !new RegExp(artifactSlugPattern).test(slug) ||
      typeof hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(hash)
    )
      return explain(reply, 404, hostMessages.notFound);
    const key = id + "/" + hash;
    let index = cache.get(key);
    if (!index) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of await registry.open(id, hash)) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024)
          throw new Error("Static index exceeds the publish limit");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (createHash("sha256").update(bytes).digest("hex") !== hash)
        throw new Error("Static index digest mismatch");
      const files: unknown = JSON.parse(bytes.toString());
      if (!Value.Check(fileListSchema, files))
        throw new Error("Invalid static index");
      index = new Map(files.map((file) => [file.path, file]));
      cache.set(key, index);
      if (cache.size > 32) cache.delete(cache.keys().next().value!);
    }
    const split = request.url.indexOf("?");
    let path: string;
    try {
      path = decodeURIComponent(
        request.url.slice(0, split < 0 ? undefined : split),
      );
    } catch {
      return explain(reply, 404, hostMessages.notFound);
    }
    const result = resolveStaticFile(index, slug, path);
    if (result.kind === "missing")
      return explain(reply, 404, hostMessages.notFound);
    if (result.kind === "redirect")
      return reply.redirect(
        result.location + (split < 0 ? "" : request.url.slice(split)),
        308,
      );
    return sendFile(
      request,
      reply,
      { open: (digest) => registry.open(id, digest) },
      result.file,
      result.status,
    );
  });
  return app;
}
