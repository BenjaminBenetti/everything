import { createHash } from "node:crypto";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArtifactFile } from "@everything/artifact-contracts";
import { imageRepository } from "../../cluster/model/cluster-names.js";
import type { ContentStore } from "../../content/interface/content-store.js";
import { archiveSource } from "../../content/service/source-archive.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

export interface RegistryAccess {
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  readonly ca: string;
}

interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
}

const manifestType = "application/vnd.oci.image.manifest.v1+json";
const digestPattern = /^sha256:[0-9a-f]{64}$/;

/** Talk only to the pinned registry, including on upload continuation requests. */
export class RemoteRegistryReader {
  constructor(protected readonly access: RegistryAccess) {}

  /** Refuse an anonymously accessible registry before using the dedicated account. */
  async verify(): Promise<void> {
    await this.call("GET", "/v2/", [401], undefined, {}, false);
    await this.call("GET", "/v2/", [200]);
  }

  /** Authenticate this account and tie the TLS endpoint to a ready Pod observed in the chosen cluster. */
  async verifyInstallation(
    readyPods: ReadonlySet<string>,
    publisher: boolean,
  ): Promise<void> {
    await this.verify();
    const response = await this.call(
      "GET",
      publisher ? "/_everything/publisher" : "/_everything/reader",
      [200],
      undefined,
      {},
      true,
      true,
    );
    let uid = "";
    for await (const chunk of response) {
      uid += chunk.toString();
      if (uid.length > 64) {
        response.destroy();
        break;
      }
    }
    if (!readyPods.has(uid.trim()))
      throw new DeploymentTargetError(
        "The registry endpoint does not belong to a ready pod on the selected remote cluster.",
      );
    if (!publisher)
      await this.call("GET", "/_everything/publisher", [401, 403]);
  }

  /** Look up the digest by tag or confirm a particular immutable manifest exists. */
  async digest(repository: string, tag: string): Promise<string> {
    const response = await this.call(
      "HEAD",
      `/v2/${repository}/manifests/${tag}`,
      [200],
      undefined,
      {
        accept: [
          manifestType,
          "application/vnd.oci.image.index.v1+json",
          "application/vnd.docker.distribution.manifest.v2+json",
          "application/vnd.docker.distribution.manifest.list.v2+json",
        ].join(", "),
      },
    );
    return this.digestHeader(response);
  }

  /** The viewer host admits and resolves the path before asking for this exact blob. */
  open(id: string, hash: string): Promise<Readable> {
    if (!/^[0-9a-f]{64}$/.test(hash))
      throw new Error("Invalid content address");
    return this.call(
      "GET",
      `/v2/${imageRepository(id)}/site/blobs/sha256:${hash}`,
      [200],
      undefined,
      {},
      true,
      true,
    );
  }

  protected digestHeader(response: IncomingMessage): string {
    const digest = response.headers["docker-content-digest"];
    if (typeof digest !== "string" || !digestPattern.test(digest))
      throw new DeploymentTargetError(
        "The remote registry did not confirm an immutable digest.",
      );
    return digest;
  }

  protected async call(
    method: string,
    path: string,
    expected: number[],
    body?: Readable,
    headers = {},
    authenticate = true,
    stream = false,
  ): Promise<IncomingMessage> {
    let response: IncomingMessage;
    try {
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
          this.access.origin + path,
          {
            method,
            ca: this.access.ca,
            rejectUnauthorized: true,
            headers,
            ...(authenticate
              ? { auth: this.access.username + ":" + this.access.password }
              : {}),
            signal: AbortSignal.timeout(body || stream ? 300_000 : 10_000),
          },
          resolve,
        );
        req.on("error", reject);
        if (body) void pipeline(body, req).catch(reject);
        else req.end();
      });
    } catch {
      throw new DeploymentTargetError(
        "Check private connectivity and the TLS certificate for the remote registry.",
      );
    }
    if (!expected.includes(response.statusCode ?? 0)) {
      response.destroy();
      throw new DeploymentTargetError(
        [401, 403].includes(response.statusCode ?? 0)
          ? "Check the remote registry account and its repository permissions."
          : "Check the remote registry configuration, authentication requirement and stored image.",
      );
    }
    if (!stream) response.resume();
    return response;
  }
}

/** Publish immutable static snapshots and mountable source images to the same remote registry. */
export class RemoteRegistry extends RemoteRegistryReader {
  constructor(
    access: RegistryAccess,
    private readonly content: Pick<ContentStore, "open">,
    private readonly architecture: string,
  ) {
    super(access);
  }
  /** Anchor all files of the static revision in an OCI artifact manifest for registry GC. */
  async publish(
    id: string,
    revision: number,
    files: readonly ArtifactFile[],
  ): Promise<string> {
    const repository = imageRepository(id) + "/site";
    const layers: Descriptor[] = [];
    for (const file of files) {
      const layer = {
        mediaType: "application/octet-stream",
        digest: "sha256:" + file.sha256,
        size: file.size,
      };
      await this.blob(repository, layer, () => this.content.open(file.sha256));
      layers.push(layer);
    }
    const config = await this.jsonBlob(
      repository,
      "application/vnd.everything.static.index.v1+json",
      files,
    );
    await this.manifest(repository, "revision-" + revision, {
      config,
      layers,
      artifactType: "application/vnd.everything.static.v1",
    });
    return config.digest.slice(7);
  }

  /** Package source as a scratch OCI image for a read-only Kubernetes image volume. */
  async sourceImage(
    id: string,
    build: number,
    files: readonly ArtifactFile[],
  ): Promise<string> {
    const repository = imageRepository(id) + "/source";
    const archive = () => Readable.from(archiveSource(files, this.content));
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of archive()) {
      hash.update(chunk);
      size += chunk.length;
    }
    const layer = {
      mediaType: "application/vnd.oci.image.layer.v1.tar",
      digest: "sha256:" + hash.digest("hex"),
      size,
    };
    await this.blob(repository, layer, archive);
    const config = await this.jsonBlob(
      repository,
      "application/vnd.oci.image.config.v1+json",
      {
        os: "linux",
        architecture: this.architecture,
        rootfs: { type: "layers", diff_ids: [layer.digest] },
        config: {},
      },
    );
    const digest = await this.manifest(repository, "build-" + build, {
      config,
      layers: [layer],
    });
    return new URL(this.access.origin).host + "/" + repository + "@" + digest;
  }

  private async jsonBlob(
    repository: string,
    mediaType: string,
    value: unknown,
  ): Promise<Descriptor> {
    const bytes = Buffer.from(JSON.stringify(value));
    const descriptor = {
      mediaType,
      digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    };
    await this.blob(repository, descriptor, () => Readable.from([bytes]));
    return descriptor;
  }

  private async blob(
    repository: string,
    descriptor: Descriptor,
    open: () => Readable | Promise<Readable>,
  ): Promise<void> {
    const base = `/v2/${repository}/blobs/`;
    const existing = await this.call(
      "HEAD",
      base + descriptor.digest,
      [200, 404],
    );
    if (existing.statusCode === 200) return;
    const start = await this.call("POST", base + "uploads/", [202]);
    const location = new URL(
      start.headers.location ?? "",
      this.access.origin + base + "uploads/",
    );
    if (
      !start.headers.location ||
      location.origin !== this.access.origin ||
      location.username ||
      location.password ||
      !location.pathname.startsWith(base + "uploads/")
    )
      throw new DeploymentTargetError(
        "The remote registry returned an invalid upload location.",
      );
    location.searchParams.set("digest", descriptor.digest);
    await this.call(
      "PUT",
      location.pathname + location.search,
      [201],
      await open(),
      {
        "content-type": "application/octet-stream",
        "content-length": String(descriptor.size),
      },
    );
  }

  private async manifest(
    repository: string,
    tag: string,
    fields: object,
  ): Promise<string> {
    const bytes = Buffer.from(
      JSON.stringify({ schemaVersion: 2, mediaType: manifestType, ...fields }),
    );
    const response = await this.call(
      "PUT",
      `/v2/${repository}/manifests/${tag}`,
      [201],
      Readable.from([bytes]),
      {
        "content-type": manifestType,
        "content-length": String(bytes.length),
      },
    );
    const digest = this.digestHeader(response);
    if (digest !== "sha256:" + createHash("sha256").update(bytes).digest("hex"))
      throw new DeploymentTargetError(
        "The remote registry reported a different manifest digest.",
      );
    return digest;
  }
}
