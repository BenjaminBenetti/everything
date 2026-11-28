// Synthetic Service DNS and TCP endpoints for the unmodified stock coordinator. Only the
// coordinator uses this private NSS map. The host's DNS, network files and mounts stay local.
import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import { once } from "node:events";
import { access, mkdir, writeFile, rename, utimes } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
export async function stockNetwork(dir) {
  const wrapper = process.env.FIXTURE_NSS_WRAPPER;
  assert.ok(
    wrapper && isAbsolute(wrapper),
    "Provide a private libnss_wrapper.so for fixture Service DNS.",
  );
  await access(wrapper);
  const hosts = join(dir, "service-hosts"),
    peers = join(dir, "peers");
  await mkdir(peers, { mode: 0o700 });
  const records = new Map(),
    servers = [];
  let serial = Math.floor(Date.now() / 1000);
  async function publish(name, ip) {
    records.set(name, ip);
    const path = hosts + ".next";
    await writeFile(
      path,
      [...records].map(([name, ip]) => ip + " " + name + "\n").join(""),
    );
    await utimes(path, ++serial, serial);
    await rename(path, hosts);
  }
  return {
    async route(name, port, url, key, token) {
      const address = "127.0.0." + (servers.length + 20);
      const target = new URL(url);
      assert.equal(target.hostname, "127.0.0.1");
      const server = createServer((inbound) => {
        const outbound = connect(Number(target.port), target.hostname);
        inbound.on("error", () => outbound.destroy());
        outbound.on("error", () => inbound.destroy());
        inbound.on("close", () => outbound.destroy());
        inbound.pipe(outbound).pipe(inbound);
      });
      server.listen(port, address);
      await once(server, "listening");
      servers.push(server);
      await publish(name, address);
      if (key) {
        await mkdir(join(peers, key), { mode: 0o700 });
        await writeFile(join(peers, key, "token"), token, { mode: 0o600 });
      }
      return address;
    },
    publish,
    env: {
      NSS_WRAPPER_HOSTS: hosts,
      LD_PRELOAD: wrapper,
      GODEBUG: "netdns=cgo",
      BACKUP_PEER_DIRECTORY: peers,
    },
    close: () =>
      Promise.all(
        servers.map((s) => new Promise((resolve) => s.close(resolve))),
      ),
  };
}
