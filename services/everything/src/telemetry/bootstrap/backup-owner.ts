import { RetainedOwner, observeServer } from "../backup/retained-owner.js";
const token = process.env.BACKUP_OBSERVE_TOKEN;
if (!token || token.length !== 64)
  throw new Error("Missing telemetry backup capability.");
observeServer(
  new RetainedOwner("/data", "/run/observe-control/private/owner.sock"),
  token,
).listen(8096, "0.0.0.0");
