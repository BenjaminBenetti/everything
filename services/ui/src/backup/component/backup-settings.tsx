import { useEffect, useRef, useState } from "react";
import { Button } from "@everything/ui/button";
import {
  backupLimits,
  type BackupStatus,
} from "@everything/settings-contracts/backup";
import {
  backupRequest,
  generateRecoveryKey,
  readBackupStatus,
} from "../adapter/backup-requests.js";

const groups: Record<string, string> = {
  runtime: "Active work on this installation",
  "workspace-runtime": "Teammate workspace writers",
  everything: "Workspace records",
  workspaces: "Teammate and shared files",
  artifacts: "App records",
  content: "App source files",
  images: "App images",
  "app-disks": "App disks",
  "app-databases": "App databases",
  credentials: "Saved keys and app credentials",
  realm: "Accounts and app identities",
  "fleet-definitions": "Fleet definitions and settings",
  telemetry: "Retained telemetry",
};
const steps: Partial<Record<BackupStatus["phase"], string>> = {
  exporting: "Saving and compressing a local snapshot…",
  checking: "Checking integrity, compatibility and free space…",
  cancelling: "Discarding the staged files…",
  restoring: "Restoring the reviewed snapshot…",
  restored: "Restore complete.",
  failed:
    "The backup operation failed. Check the recovery key, file and storage configuration before retrying.",
  "restored-cleanup-required":
    "Restore complete. The operator needs to clear the private staging area.",
  "cleanup-required": "The operator needs to check the private staging area.",
  "recovery-required": "The operator needs to recover the interrupted restore.",
};
const failures: Record<NonNullable<BackupStatus["reason"]>, string> = {
  version:
    "This installation can read Everything backup format 1. Check the file version.",
  integrity:
    "The recovery key or the file could not be verified. Check both and retry.",
  space: "There is too little free space in the private staging area.",
  timeout: "The backup operation exceeded the installation’s time limit.",
  activation: "Restore failed. The installation completed its recovery check.",
  storage:
    "The operator needs to review the storage inventory and destination bindings.",
};
function bytes(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + " KiB";
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + " MiB";
  return (n / 1024 ** 3).toFixed(1) + " GiB";
}

function BackupLimits() {
  return (
    <details>
      <summary>Backup limits and compatibility</summary>
      <p>
        Format 1 supports one encrypted file up to 64 GiB, with up to 128 GiB of
        file data and 500,000 entries. The installation needs room for staging
        and a previous copy. Each protected storage phase has a 10-minute
        deadline.
      </p>
      <p>
        Hosted app storage supports up to 100,000 content or image references
        and 256 app disks of up to 50 GiB each. App databases support ordinary
        tables, primary keys, B-tree indexes, typed defaults and owned
        sequences. Custom database objects require review.
      </p>
      <p>
        App keys and grants support up to 4,096 saved values, 256 KiB per value
        and 64 MiB of sealed credential data.
      </p>
      <p>
        Account backup supports up to 512 local people and 1,024 managed app
        clients within 4 MiB. Federated logins and custom realm permissions
        require review. Reconnect ChatGPT on the destination.
      </p>
      <p>
        Reusable Fleet settings support up to 256 definitions within 1 MiB.
        Hosted telemetry supports up to 20,000 retained log, trace and index
        files within 64 GiB.
      </p>
    </details>
  );
}

/** Settings owns no backup data. The session-bound helper retains the job if the dialog closes. */
export function BackupSettings() {
  const [state, setState] =
    useState<Awaited<ReturnType<typeof readBackupStatus>>>();
  const [action, setAction] = useState<"export" | "import">();
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [key, setKey] = useState("");
  const [saved, setSaved] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [file, setFile] = useState<File>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);
  const phase = typeof state === "object" ? state.phase : undefined;

  useEffect(() => () => operation.current?.abort(), []);

  useEffect(() => {
    const watching =
      phase &&
      ["exporting", "checking", "restoring", "cancelling"].includes(phase);
    if (phase && !watching) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const status = await readBackupStatus(controller.signal);
        if (controller.signal.aborted) return;
        if (watching && status === "unavailable") {
          setError("Reconnecting to backup status…");
        } else {
          setState(status);
          setError("");
        }
      } catch {
        if (!controller.signal.aborted)
          setError("Couldn’t read backup status. Reopen Settings to retry.");
      } finally {
        if (watching && !controller.signal.aborted)
          timer = setTimeout(() => void refresh(), 2500);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [phase]);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError("");
    setPending(true);
    try {
      await work(controller.signal);
      const status = await readBackupStatus(controller.signal);
      if (!controller.signal.aborted) setState(status);
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(
          reason instanceof Error
            ? reason.message
            : "Couldn’t complete this backup operation.",
        );
    } finally {
      if (!controller.signal.aborted) setPending(false);
      if (operation.current === controller) operation.current = null;
    }
  }
  async function send(...args: Parameters<typeof backupRequest>) {
    const res = await backupRequest(...args);
    if (res.status === 403)
      throw new Error(
        "Check your operator username and password and use the browser session that started this backup.",
      );
    if (res.status === 507)
      throw new Error(
        "The installation needs more space for staging this file.",
      );
    if (!res.ok)
      throw new Error(
        "The operation couldn’t finish. Check its status and retry.",
      );
  }
  function start() {
    if (!action) return;
    const mode = action;
    void run(async (signal) => {
      if (
        mode === "import" &&
        (!file || file.size < 1 || file.size > backupLimits.archiveBytes)
      )
        throw new Error("Choose a backup file of up to 64 GiB.");
      await send(
        mode,
        {
          username: user,
          password,
          recoveryKey: key,
          ...(mode === "import" ? { size: file!.size } : {}),
        },
        signal,
      );
      setPassword("");
      setKey("");
      setSaved(false);
      setAction(undefined);
      setState(
        mode === "export"
          ? { phase: "exporting" }
          : { phase: "upload", size: file!.size },
      );
      if (mode === "import" && file) {
        for (
          let offset = 0;
          offset < file.size;
          offset += backupLimits.partBytes
        ) {
          await send(
            "part",
            file.slice(offset, offset + backupLimits.partBytes),
            signal,
            offset,
          );
          setState({
            phase: "upload",
            size: file.size,
            received: Math.min(offset + backupLimits.partBytes, file.size),
          });
        }
        await send("prepare", undefined, signal);
        setState({ phase: "checking" });
        setFile(undefined);
      }
    });
  }
  const credentials = (
    <>
      <label className="field">
        Operator username
        <input
          autoComplete="username"
          value={user}
          onChange={(e) => setUser(e.target.value)}
        />
      </label>
      <label className="field">
        Operator password
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
    </>
  );
  if (state === "unavailable")
    return (
      <div className="settings-status">
        <p>
          Backup is unavailable. The installation must be able to pause local
          writers and restore every required store.
        </p>
        <BackupLimits />
      </div>
    );
  if (typeof state === "object" && state.phase === "unavailable" && state.store)
    return (
      <div className="settings-status">
        <p>
          Backup is unavailable. {groups[state.store]} needs operator attention
          before the installation can save or restore a file.
        </p>
        <BackupLimits />
      </div>
    );
  if (state === "restricted")
    return (
      <p className="settings-status">
        Sign in as the installation’s backup operator using the session that
        started the operation.
      </p>
    );
  return (
    <div className="settings-status">
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {phase === "idle" && <BackupLimits />}
      {!state && <p role="status">Checking backup availability…</p>}
      {phase === "idle" && !action && (
        <div>
          <Button disabled={pending} onClick={() => setAction("export")}>
            Export
          </Button>{" "}
          <Button
            variant="light"
            disabled={pending}
            onClick={() => setAction("import")}
          >
            Import
          </Button>
        </div>
      )}
      {phase === "idle" && action && (
        <>
          <p>
            Saving or checking a snapshot can interrupt a running teammate,
            tool, or upload. Finished messages and files are kept.
          </p>
          <p>
            {action === "export"
              ? "Save one encrypted file. Keep the recovery key somewhere separate so you can restore it later."
              : "Choose a backup from this or another installation. You’ll review the replacement before restoring it."}
          </p>
          {action === "import" && (
            <label className="field">
              Backup file
              <input
                type="file"
                accept=".evb,application/octet-stream"
                onChange={(e) => setFile(e.target.files?.[0])}
              />
            </label>
          )}
          <label className="field">
            Recovery key
            <input
              type={action === "import" ? "password" : "text"}
              spellCheck={false}
              autoComplete="off"
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setSaved(false);
              }}
            />
          </label>
          {action === "export" && (
            <>
              <Button
                variant="light"
                disabled={pending}
                onClick={() => {
                  setKey(generateRecoveryKey());
                  setSaved(false);
                }}
              >
                Generate recovery key
              </Button>
              <label>
                <input
                  type="checkbox"
                  checked={saved}
                  onChange={(e) => setSaved(e.target.checked)}
                />{" "}
                I saved the recovery key separately.
              </label>
            </>
          )}
          {credentials}
          <div>
            <Button
              disabled={
                pending ||
                !user ||
                !password ||
                !/^[A-Za-z0-9_-]{43}$/.test(key) ||
                (action === "export" ? !saved : !file)
              }
              onClick={start}
            >
              {action === "export" ? "Prepare download" : "Check backup"}
            </Button>{" "}
            <Button
              variant="light"
              disabled={pending}
              onClick={() => {
                setAction(undefined);
                setPassword("");
                setKey("");
                setSaved(false);
                setFile(undefined);
              }}
            >
              Cancel
            </Button>
          </div>
        </>
      )}
      {state && phase === "upload" && (
        <p role="status">
          Uploaded {bytes(state.received ?? 0)} of {bytes(state.size ?? 0)}.{" "}
          {pending
            ? ""
            : "If the upload was interrupted, discard it and select the file again."}
        </p>
      )}
      {phase && steps[phase] && (
        <p role="status">
          {phase === "failed" && state?.reason
            ? failures[state.reason]
            : steps[phase]}
        </p>
      )}
      {phase === "failed" && state?.store && (
        <p>
          Check {(groups[state.store] ?? "the affected storage").toLowerCase()}{" "}
          and the backup limits for this installation.
        </p>
      )}
      {state && phase === "download" && (
        <form method="post" action="/v1/settings/backup/download">
          <p>Your encrypted backup is ready.</p>
          <Button type="submit">Download backup</Button>
        </form>
      )}
      {state?.review && state.inventory && phase === "review" && (
        <>
          <p>
            Restoring replaces the platform data on this installation with the
            saved snapshot. Running work on this installation may stop. Review
            the files and space below. Fleet workers stay on this installation.
          </p>
          <table>
            <caption>
              Replacement inventory · format {state.inventory.version}
            </caption>
            <thead>
              <tr>
                <th>Data</th>
                <th>Current</th>
                <th>From backup</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(state.inventory.stores).map(([group, counts]) => {
                const current = state.review!.existing[group];
                return (
                  <tr key={group}>
                    <th scope="row">{groups[group] ?? group}</th>
                    <td>
                      {current?.files ?? 0} files · {bytes(current?.bytes ?? 0)}
                    </td>
                    <td>
                      {counts.files} files · {bytes(counts.bytes)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p>
            {bytes(state.review.requiredBytes)} required ·{" "}
            {bytes(state.review.availableBytes)} available.
          </p>
          {!!state.review.diskBytes && (
            <p>
              Restoring app disks requests {bytes(state.review.diskBytes)} of
              additional persistent storage. The current disks stay on this
              installation.
            </p>
          )}
          <label className="field">
            Type REPLACE to confirm
            <input
              value={phrase}
              autoComplete="off"
              onChange={(e) => setPhrase(e.target.value)}
            />
          </label>
          {credentials}
          <Button
            disabled={pending || phrase !== "REPLACE" || !user || !password}
            onClick={() =>
              void run(async (signal) => {
                await send(
                  "replace",
                  {
                    username: user,
                    password,
                    phrase,
                    confirmation: state.confirmation,
                  },
                  signal,
                );
                setPassword("");
                setPhrase("");
              })
            }
          >
            Replace installation data
          </Button>
        </>
      )}
      {(phase === "review" || phase === "restored") &&
        !!state?.review?.reconnect.length && (
          <p>After restoring, reconnect {state.review.reconnect.join(", ")}.</p>
        )}
      {phase &&
        !["idle", "restoring", "cancelling", "recovery-required"].includes(
          phase,
        ) && (
          <Button
            variant="light"
            disabled={pending && phase !== "upload"}
            onClick={async () => {
              operation.current?.abort();
              try {
                await send("cancel");
                setState(await readBackupStatus());
                setError("");
              } catch {
                setError(
                  "Couldn’t discard this operation. Check its status and retry.",
                );
              }
              setPending(false);
              setPassword("");
              setPhrase("");
            }}
          >
            {phase === "restored" ? "Done" : "Discard staged backup"}
          </Button>
        )}
    </div>
  );
}
