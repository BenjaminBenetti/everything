import { readFile } from "node:fs/promises";
import { RemoteRegistryReader } from "../adapter/remote-registry.js";
import { remoteStaticServer } from "../factory/remote-static-server.js";

/** The remote serving process receives only its remote registry reader and its CA. */
async function main(): Promise<void> {
  const read = (name: string) =>
    readFile("/var/run/app-registry/" + name, "utf8");
  const origin = process.env.APP_REGISTRY_ORIGIN ?? "";
  if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw new Error();
  const registry = new RemoteRegistryReader({
    origin,
    ca: await read("ca"),
    username: await read("username"),
    password: await read("password"),
  });
  const app = remoteStaticServer(registry);
  process.once("SIGTERM", () => {
    void app.close();
  });
  await app.listen({ host: "127.0.0.1", port: 8080 });
}

main().catch(() => {
  console.error("The remote static server could not start.");
  process.exitCode = 1;
});
