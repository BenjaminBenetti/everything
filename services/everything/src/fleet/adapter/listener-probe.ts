import net from "node:net";

/** True when something accepts connections on the unix socket path or loopback port. */
export function accepts(
  target: string | number,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const connection =
      typeof target === "string"
        ? net.connect({ path: target, signal })
        : net.connect({ port: target, host: "127.0.0.1", signal });
    // A full listen queue must not hold up a supervisor shutdown.
    connection.setTimeout(1000, () => connection.destroy());
    connection.once("close", () => resolve(false));
    connection.once("connect", () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", () => resolve(false));
  });
}
