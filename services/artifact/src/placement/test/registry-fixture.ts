import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:https";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export const sha = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** Generate a disposable loopback identity. No machine trust store or management credentials are read. */
export async function loopbackTls(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "app-target-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-keyout",
      "key",
      "-out",
      "cert",
    ],
    { cwd: root, stdio: "ignore" },
  );
  return {
    key: await readFile(path.join(root, "key"), "utf8"),
    cert: await readFile(path.join(root, "cert"), "utf8"),
  };
}

/** Narrow implementation of the Distribution requests made by the adapters, backed by synthetic memory. */
export async function registryFixture(t: TestContext) {
  const tls = await loopbackTls(t);
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, Buffer>();
  const username = "fixture";
  const password = randomUUID();
  const podUid = randomUUID();
  const readerPassword = randomUUID();
  const readerAuth =
    "Basic " + Buffer.from("reader:" + readerPassword).toString("base64");
  const auth =
    "Basic " + Buffer.from(username + ":" + password).toString("base64");
  const server = createServer(tls, async (req, res) => {
    const url = new URL(req.url!, "https://fixture.invalid");
    let code = 404;
    let bytes: Buffer | undefined;
    if (
      req.headers.authorization !== auth &&
      req.headers.authorization !== readerAuth
    )
      code = 401;
    else if (
      url.pathname === "/_everything/reader" ||
      url.pathname === "/_everything/publisher"
    ) {
      code =
        url.pathname.endsWith("publisher") &&
        req.headers.authorization === readerAuth
          ? 401
          : 200;
      if (code === 200) bytes = Buffer.from(podUid);
    } else if (url.pathname === "/v2/") code = 200;
    else if (url.pathname.includes("/blobs/uploads/")) {
      if (req.method === "POST") {
        res.setHeader(
          "location",
          url.pathname + randomUUID() + "?state=fixture",
        );
        code = 202;
      } else if (
        req.method === "PUT" &&
        url.searchParams.get("state") === "fixture"
      ) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const digest = "sha256:" + sha(body);
        if (digest === url.searchParams.get("digest")) {
          blobs.set(url.pathname.split("/uploads/")[0] + "/" + digest, body);
          code = 201;
        } else code = 400;
      }
    } else if (url.pathname.includes("/blobs/")) {
      bytes = blobs.get(url.pathname);
      if (bytes) code = 200;
    } else if (url.pathname.includes("/manifests/") && req.method === "PUT") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const digest = "sha256:" + sha(body);
      res.setHeader("docker-content-digest", digest);
      manifests.set(url.pathname, body);
      manifests.set(
        url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) + digest,
        body,
      );
      code = 201;
    } else if (manifests.has(url.pathname)) {
      bytes = manifests.get(url.pathname)!;
      res.setHeader("docker-content-digest", "sha256:" + sha(bytes));
      code = 200;
    }
    res.writeHead(code);
    res.end(bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const origin = "https://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    access: { origin, username, password, ca: tls.cert },
    reader: {
      origin,
      username: "reader",
      password: readerPassword,
      ca: tls.cert,
    },
    podUid,
    blobs,
    manifests,
  };
}
