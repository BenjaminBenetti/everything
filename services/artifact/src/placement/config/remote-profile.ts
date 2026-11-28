import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const strict = { additionalProperties: false };
const dns = Type.String({
  pattern: "^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$",
  maxLength: 253,
});
const ns = Type.String({
  pattern: "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
  maxLength: 63,
});
const origin = Type.String({ pattern: "^https://[a-z0-9.-]+(:[0-9]{1,5})?$" });
const secret = Type.String({ minLength: 1, maxLength: 64 * 1024 });
const profile = Type.Object(
  {
    markerUid: Type.String({
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    }),
    label: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$" }),
    server: origin,
    ca: secret,
    token: secret,
    namespace: ns,
    buildNamespace: ns,
    registryNamespace: ns,
    servingSuffix: dns,
    servingTls: Type.Object({ ca: secret, cert: secret, key: secret }, strict),
    architecture: Type.Union([Type.Literal("amd64"), Type.Literal("arm64")]),
    storageClass: Type.String({ pattern: "^([a-z0-9][a-z0-9.-]*)?$" }),
    registry: Type.Object(
      { origin, ca: secret, username: secret, password: secret },
      strict,
    ),
    api: Type.Optional(
      Type.Object(
        {
          apiUrl: origin,
          tokenUrl: Type.String({
            pattern:
              "^https://[a-z0-9.-]+(:[0-9]+)?/auth/realms/[a-zA-Z0-9_-]+/protocol/openid-connect/token$",
          }),
        },
        strict,
      ),
    ),
    database: Type.Optional(
      Type.Object(
        {
          host: dns,
          podHost: dns,
          port: Type.Integer({ minimum: 1, maximum: 65535 }),
          name: Type.String({ pattern: "^[a-z][a-z0-9_]{0,62}$" }),
          username: secret,
          password: secret,
          ca: secret,
        },
        strict,
      ),
    ),
  },
  strict,
);
export type RemoteProfile = Static<typeof profile>;

/** Parse only inert fields from the operator's Secret. Never accept kubeconfig or executable auth. */
export function parseRemoteProfile(bytes: string): RemoteProfile {
  try {
    const value: unknown = JSON.parse(bytes);
    if (
      Value.Check(profile, value) &&
      new Set([value.namespace, value.buildNamespace, value.registryNamespace])
        .size === 3 &&
      [value.server, value.registry.origin].every(
        (address) => new URL(address).origin === address,
      )
    )
      return value;
  } catch {
    /* A parser message may quote a secret. */
  }
  throw new Error("Invalid remote app deployment profile");
}
