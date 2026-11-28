import type { ChildProcess } from "node:child_process";
interface WorkspaceReconciliation {
  park(): Promise<void>;
}
const request = "park-workspace-controller";
const parked = "workspace-controller-parked";

/** A Kubernetes mutation already submitted by the controller may outlive its local HTTP
 * client. Acknowledge only once that controller has stopped submitting and settled its writes. */
export function superviseWorkspaceWrites() {
  let controller: WorkspaceReconciliation | undefined;
  let held = false;
  process.on("message", async (message) => {
    if (message !== request) return;
    held = true;
    try {
      await controller?.park();
      process.send?.(parked);
    } catch {
      process.send?.("workspace-controller-unavailable");
    }
  });
  return async (owner: WorkspaceReconciliation) => {
    controller = owner;
    if (held) await controller.park();
  };
}

/** Bound only ordinary workspace-controller writes. Pi, long-running tools, websocket
 * streams and jobs have no part in this acknowledgement. */
export function parkWorkspaceWrites(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      child.off("message", reply);
      child.off("exit", exited);
      if (ok) resolve();
      else reject(new Error("Teammate workspace changes have not settled."));
    };
    const reply = (message: unknown) => finish(message === parked);
    const exited = () => finish(false);
    const timer = setTimeout(() => finish(false), 8000);
    child.once("message", reply);
    child.once("exit", exited);
    if (!child.connected) return finish(false);
    child.send(request, (error) => {
      if (error) finish(false);
    });
  });
}
