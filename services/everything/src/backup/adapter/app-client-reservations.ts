import { request } from "node:http";

/** One app's reservation of a scoped client, as the artifact service records it. Never archived. */
export interface AppClientReservation {
  readonly keycloakId: string | null;
  readonly appId: string;
  readonly ownerId: string;
  readonly state: "pending" | "active" | "revoked" | "deleting";
}

/** Every reservation, and whether the installation has adopted scoped app clients at all. */
export interface ReservationInventory {
  readonly adopted: boolean;
  readonly reservations: readonly AppClientReservation[];
}

/** Where the realm owner learns the installation's reservations. */
export interface ReservationSource {
  inventory(): Promise<ReservationInventory>;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const states = new Set(["pending", "active", "revoked", "deleting"]);
const maxReservations = 4096;
const maxBytes = 2 << 20;

/**
 * Check an inventory exactly: known fields only, UUIDs, owners as the artifact service stores them,
 * known states, one reservation per app and per Keycloak ID, and no Keycloak ID missing except on a
 * deletion record.
 */
export function reservationInventory(value: unknown): ReservationInventory {
  const doc = value as ReservationInventory;
  if (
    typeof doc !== "object" ||
    doc === null ||
    Object.keys(doc).sort().join() !== "adopted,reservations" ||
    typeof doc.adopted !== "boolean" ||
    !Array.isArray(doc.reservations) ||
    doc.reservations.length > maxReservations ||
    (!doc.adopted && doc.reservations.length)
  )
    throw new Error("Unsupported app client reservations.");
  const apps = new Set<string>(),
    ids = new Set<string>();
  for (const r of doc.reservations) {
    if (
      typeof r !== "object" ||
      r === null ||
      Object.keys(r).sort().join() !== "appId,keycloakId,ownerId,state" ||
      typeof r.appId !== "string" ||
      !uuid.test(r.appId) ||
      apps.has(r.appId) ||
      typeof r.ownerId !== "string" ||
      !r.ownerId.trim() ||
      r.ownerId.length > 255 ||
      !states.has(r.state) ||
      (r.keycloakId === null
        ? r.state !== "deleting"
        : typeof r.keycloakId !== "string" ||
          !uuid.test(r.keycloakId) ||
          ids.has(r.keycloakId))
    )
      throw new Error("Unsupported app client reservations.");
    apps.add(r.appId);
    if (r.keycloakId) ids.add(r.keycloakId);
  }
  return doc;
}

/**
 * Asks the artifact service's backup owner, over the chart-owned Unix socket only the backup owners'
 * containers mount, for the installation's app client reservations. One fixed request, no input.
 */
export class ReservationPeer implements ReservationSource {
  constructor(private readonly socket: string) {}

  inventory(): Promise<ReservationInventory> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socket,
          method: "POST",
          path: "/reservations",
          headers: { "content-length": "0" },
          timeout: 15000,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error("App client reservations are unavailable."));
            return;
          }
          const parts: Buffer[] = [];
          let size = 0;
          res.on("data", (part: Buffer) => {
            size += part.length;
            if (size > maxBytes) {
              req.destroy();
              reject(new Error("App client reservations are too large."));
              return;
            }
            parts.push(part);
          });
          res.on("end", () => {
            try {
              resolve(
                reservationInventory(
                  JSON.parse(Buffer.concat(parts).toString("utf8")),
                ),
              );
            } catch (error) {
              reject(error);
            }
          });
          res.on("error", reject);
        },
      );
      req.on("timeout", () =>
        req.destroy(new Error("App client reservations timed out.")),
      );
      req.on("error", reject);
      req.end();
    });
  }
}
