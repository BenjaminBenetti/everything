import { SessionCipher } from "@everything/security/session-cipher";
import type { NamedSecrets } from "../interface/named-secrets.js";
import {
  location,
  type Receipt,
  type SecretAddress,
  type SecretValue,
  type CurrentSecret,
} from "../model/secret-address.js";

/** Release-owned client. The composition root supplies the service address and installation key. */
export class PeerNamedSecrets implements NamedSecrets {
  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly cipher: SessionCipher,
  ) {}
  private async request(op: string, input: unknown) {
    const response = await fetch(
      this.origin + "/internal/backup/v1/credentials/" + op,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + this.token,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("The app credential owner declined the request.");
    }
    const pieces: Uint8Array[] = [];
    let bytes = 0;
    if (!response.body) throw new Error("Incomplete response.");
    for await (const part of response.body) {
      bytes += part.length;
      if (bytes > 800000) throw new Error("App credential response too large.");
      pieces.push(part);
    }
    return JSON.parse(Buffer.concat(pieces).toString("utf8"));
  }
  async probe() {
    const response = await this.request("probe", {});
    if (response.version !== 1)
      throw new Error("App credential owner unavailable.");
  }
  async read(address: SecretAddress): Promise<CurrentSecret | null> {
    const response = await this.request("read", { address });
    const decoded = JSON.parse(await this.cipher.open(response.sealed));
    if (
      decoded.name !== location(address).name ||
      !Object.hasOwn(decoded, "current")
    )
      throw new Error("App credential address mismatch.");
    return decoded.current;
  }
  async replace(
    address: SecretAddress,
    previous: Receipt | null,
    next: SecretValue | null,
  ) {
    const sealed =
      next === null
        ? null
        : await this.cipher.seal(
            JSON.stringify({ name: location(address).name, next }),
          );
    await this.request("replace", { address, previous, sealed });
  }
}
