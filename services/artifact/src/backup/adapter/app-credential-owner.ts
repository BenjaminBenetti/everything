import { createHash, hkdfSync } from "node:crypto";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SessionCipher } from "@everything/security/session-cipher";
import { records, writeRecord } from "@everything/persistence/backup-records";
import type { OwnerTransfer } from "@everything/persistence/backup-owner";
import {
  isAppApiKey,
  matchesAppApiKey,
} from "../../capability/model/app-api-key.js";
import type { NamedSecrets } from "../interface/named-secrets.js";
import {
  location,
  maxSecretStoreBytes,
  type Receipt,
  type SecretAddress,
  type SecretBinding,
  type SecretValue,
  valueLabels,
} from "../model/secret-address.js";
import { projectionSecrets } from "./secret-inventory.js";

export function portableAppCipher(text: string | undefined) {
  if (!text) return undefined;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length !== 32 || bytes.toString("base64url") !== text)
    throw new Error("Invalid recovery key.");
  const derived = Buffer.from(
    hkdfSync(
      "sha256",
      bytes,
      Buffer.alloc(0),
      "Everything portable app capability values v1",
      32,
    ),
  );
  try {
    return new SessionCipher(derived.toString("base64"));
  } finally {
    bytes.fill(0);
    derived.fill(0);
  }
}
function validate(binding: SecretBinding, value: SecretValue | null) {
  if (!value) throw new Error("A required app credential is missing.");
  valueLabels(value);
  if (binding.address.kind === "webhook") {
    if (
      value.valueId !== null ||
      !isAppApiKey(value.value) ||
      !matchesAppApiKey(value.value, binding.hash!)
    )
      throw new Error("Webhook value and verifier disagree.");
  } else if (value.valueId !== binding.valueId)
    throw new Error("Grant value and version identity disagree.");
}
async function syncDirectory(dir: string) {
  const f = await open(dir, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
async function remove(path: string) {
  try {
    await unlink(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
interface Change {
  address: SecretAddress;
  previous: Receipt | null;
  next: SecretValue | null;
}

/** The portable projection and recovery journal contain only authenticated sealed values. A
 * positive stage vote makes no Kubernetes change. Commit replays named, guarded operations. */
export class AppCredentialOwner implements OwnerTransfer {
  constructor(
    private readonly secrets: NamedSecrets,
    private readonly live: () => Promise<Map<string, SecretBinding>>,
    private readonly journal: string,
    private readonly local: SessionCipher,
    private readonly portable: SessionCipher | undefined,
  ) {}
  async inspect() {
    const hash = createHash("sha256"),
      totals = { files: 0, directories: 1, bytes: 0 };
    for (const [name, binding] of await this.live()) {
      const v = await this.secrets.read(binding.address);
      validate(binding, v);
      const data = JSON.stringify([
        name,
        binding.owner,
        v!.uid,
        v!.version,
        v!.valueId,
        v!.value,
      ]);
      hash.update(createHash("sha256").update(data).digest());
      totals.files++;
      totals.bytes += Buffer.byteLength(v!.value);
      if (totals.bytes > maxSecretStoreBytes)
        throw new Error("App credentials exceed the supported size.");
    }
    return { revision: hash.digest("hex"), totals };
  }
  async capture(directory: string) {
    if (!this.portable) throw new Error("Missing recovery key.");
    const bindings = await projectionSecrets(
      join(dirname(directory), "artifacts"),
    );
    await mkdir(directory, { mode: 0o700 });
    const f = await open(join(directory, "values"), "wx", 0o600);
    try {
      let bytes = 0;
      for (const [name, binding] of bindings) {
        const v = await this.secrets.read(binding.address);
        validate(binding, v);
        const sealed = await this.portable.seal(
          JSON.stringify({
            name,
            owner: binding.owner,
            value: v!.value,
            valueId: v!.valueId,
          }),
        );
        bytes += Buffer.byteLength(sealed);
        if (bytes > maxSecretStoreBytes)
          throw new Error("App credentials exceed backup limits.");
        await writeRecord(f, sealed);
      }
      await f.sync();
    } finally {
      await f.close();
    }
  }
  async stage(
    directory: string,
    decision: { validate: true } | { id: string },
  ) {
    if (!this.portable || (await readdir(directory)).join() !== "values")
      throw new Error("Invalid app credential projection.");
    const wanted = await projectionSecrets(
        join(dirname(directory), "artifacts"),
      ),
      old = await this.live();
    const id = "id" in decision ? decision.id : undefined;
    if (id && !/^[0-9a-f]{32}$/.test(id))
      throw new Error("Invalid activation ID.");
    if (id) await mkdir(this.journal, { recursive: true, mode: 0o700 });
    const f = id
      ? await open(join(this.journal, id + ".pending"), "wx", 0o600)
      : undefined;
    const input = records(join(directory, "values"));
    let bytes = 0;
    const plan = async (binding: SecretBinding, next: SecretValue | null) => {
      const name = location(binding.address).name,
        prior = old.get(name);
      if (prior && prior.owner !== binding.owner)
        throw new Error("Destination app credential owner differs.");
      const cur = await this.secrets.read(binding.address);
      if (prior) validate(prior, cur);
      if (cur && !prior)
        throw new Error("Existing Secret has no destination catalog binding.");
      if (
        cur &&
        next &&
        cur.value === next.value &&
        cur.valueId === next.valueId
      )
        return;
      const change: Change = {
        address: binding.address,
        previous: cur ? { uid: cur.uid, version: cur.version } : null,
        next,
      };
      if (f)
        await writeRecord(
          f,
          await this.local.seal(JSON.stringify({ id, change })),
        );
    };
    try {
      for (const [name, binding] of wanted) {
        const row = await input.next();
        if (row.done) throw new Error("Missing portable credential.");
        bytes += Buffer.byteLength(row.value);
        if (bytes > maxSecretStoreBytes)
          throw new Error("App credentials exceed backup limits.");
        const v = JSON.parse(await this.portable.open(row.value));
        if (v.name !== name || v.owner !== binding.owner)
          throw new Error("Credential belongs to another app.");
        validate(binding, v);
        await plan(binding, { value: v.value, valueId: v.valueId });
      }
      if (!(await input.next()).done)
        throw new Error("Unexpected portable credential.");
      for (const [name, binding] of old)
        if (!wanted.has(name)) await plan(binding, null);
      if (f) await f.sync();
    } finally {
      await input.return(undefined);
      await f?.close();
    }
    if (id) {
      await rename(join(this.journal, id + ".pending"), join(this.journal, id));
      await syncDirectory(this.journal);
    }
    return undefined;
  }
  async resolve(id: string, commit: boolean) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid activation ID.");
    await mkdir(this.journal, { recursive: true, mode: 0o700 });
    const file = join(this.journal, id);
    if (commit) {
      const input = records(file);
      try {
        // Detect an already-finished decision only while opening the journal. A missing peer
        // resource while applying an operation must never be mistaken for successful recovery.
        let row;
        try {
          row = await input.next();
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
          throw e;
        }
        while (!row.done) {
          const doc = JSON.parse(await this.local.open(row.value));
          if (doc.id !== id) throw new Error("Wrong credential decision.");
          const op: Change = doc.change;
          await this.secrets.replace(op.address, op.previous, op.next);
          row = await input.next();
        }
      } finally {
        await input.return(undefined);
      }
    }
    await remove(file);
    await remove(file + ".pending");
    await syncDirectory(this.journal);
  }
}
