import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@everything/ui/button";
import {
  backupLimits,
  type BackupStatus,
  type BackupStore,
} from "@everything/settings-contracts/backup";
import {
  backupRequest,
  readBackupFormat,
  readBackupStatus,
} from "../adapter/backup-requests.js";
import {
  credentialBody,
  emptyDraft,
  missingForExport,
  missingForImport,
  stillNeeded,
  type BackupFileState,
  type CredentialDraft,
} from "../model/backup-credential.js";
import {
  ExportProtection,
  ImportCredential,
} from "./backup-credential-fields.js";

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
  "fleet-definitions": "Fleet folder",
  telemetry: "Retained telemetry",
};

/** A storage category in a sentence, preserving Fleet's name. */
function areaName(store: BackupStore) {
  return store === "fleet-definitions"
    ? "the Fleet folder"
    : groups[store]?.toLowerCase();
}
const steps: Partial<Record<BackupStatus["phase"], string>> = {
  exporting: "Saving and compressing a local snapshot…",
  checking: "Checking integrity, compatibility and free space…",
  cancelling: "Discarding the staged files…",
  restoring: "Restoring the reviewed snapshot…",
  restored: "Restore complete.",
  failed:
    "The backup operation failed. Check the backup password or recovery key, the file and the storage configuration before retrying.",
  "restored-cleanup-required":
    "Restore complete. The operator needs to clear the private staging area.",
  "cleanup-required": "The operator needs to check the private staging area.",
  "recovery-required": "The operator needs to recover the interrupted restore.",
};
const failures: Record<NonNullable<BackupStatus["reason"]>, string> = {
  version:
    "This installation reads Everything backup formats 1 and 2. The file uses another format, possibly from a newer version.",
  integrity:
    "The file’s contents couldn’t be verified. It may be incomplete or damaged, and for a recovery-key file the key may be wrong. Choose the complete file you downloaded, check its backup password or recovery key, then discard this attempt and try again.",
  password:
    "This file couldn’t be unlocked. Either the backup password is wrong or the file is damaged. Check the password, including spaces and capitals, and that you chose the complete file you downloaded. Then discard this attempt and try again.",
  "password-required":
    "This file is protected with a backup password. Discard this attempt and enter its backup password.",
  "recovery-key-required":
    "This file is protected with a recovery key. Discard this attempt and enter its recovery key.",
  space: "There is too little free space in the private staging area.",
  timeout: "The backup operation exceeded the installation’s time limit.",
  activation: "Restore failed. The installation completed its recovery check.",
  storage: "Everything couldn’t read or save part of this backup.",
};
function bytes(n: number) {
  if (n < 1024) return n + " B";
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + " KiB";
  if (n < 1024 ** 3) return (n / 1024 ** 2).toFixed(1) + " MiB";
  return (n / 1024 ** 3).toFixed(1) + " GiB";
}

// ===========================================
// Backup overview
// ===========================================

/** Keep the interruption visible before export and before confirming a replacement. */
function FleetNotice() {
  return (
    <p>
      Fleet stops while its <code>.fleet</code> folder is copied, then restarts.
      Backups don’t include workers.
    </p>
  );
}

/** Put the file and restore guidance next to the actions that use it. */
function BackupHelp() {
  return (
    <details className="backup-help">
      <summary>What’s included and how to restore</summary>
      <dl>
        <dt>Saved data</dt>
        <dd>
          Teammate chats and files, apps, accounts, saved keys and settings.
        </dd>
        <dt>Backup file</dt>
        <dd>
          Keep the file (up to 64 GiB) and its password or recovery key safe.
          You’ll need both.
        </dd>
        <dt>Restore</dt>
        <dd>
          Import a trusted file to check compatibility and space. Review what
          will change before replacing data.
        </dd>
      </dl>
    </details>
  );
}

// ===========================================
// Session-bound transfer
// ===========================================

/** Settings owns no backup data. The session-bound helper retains the job if the dialog closes. */
export function BackupSettings() {
  const [state, setState] =
    useState<Awaited<ReturnType<typeof readBackupStatus>>>();
  const [action, setAction] = useState<"export" | "import">();
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [draft, setDraft] = useState<CredentialDraft>(emptyDraft());
  const [phrase, setPhrase] = useState("");
  const [file, setFile] = useState<File>();
  const [fileState, setFileState] = useState<BackupFileState>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);
  const chosenFile = useRef<File | undefined>(undefined);
  const phase = typeof state === "object" ? state.phase : undefined;
  const nextStepId = useId();

  /** Secrets typed into the form never outlive the step that used them. */
  function clearForm() {
    setPassword("");
    setDraft(emptyDraft());
    setFile(undefined);
    setFileState(undefined);
    chosenFile.current = undefined;
  }

  /** The file's own format marker decides which credential the form asks for. */
  async function chooseFile(next: File | undefined) {
    chosenFile.current = next;
    setFile(next);
    setDraft(emptyDraft());
    if (next && next.size > backupLimits.archiveBytes) {
      setFileState("too-large");
      return;
    }
    setFileState(next ? "reading" : undefined);
    if (!next) return;
    let format: BackupFileState;
    try {
      format = await readBackupFormat(next);
    } catch {
      format = "unreadable";
    }
    if (chosenFile.current !== next) return;
    setFileState(format);
    if (format === "recovery-key") setDraft(emptyDraft("recovery-key"));
  }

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

  async function run(work?: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setError("");
    setPending(true);
    try {
      await work?.(controller.signal);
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
    if (res.status === 400) {
      const failure = (await res.json().catch(() => undefined)) as
        { code?: unknown; message?: unknown } | undefined;
      throw new Error(
        typeof failure?.code === "string" &&
          failure.code.startsWith("BACKUP_") &&
          typeof failure.message === "string"
          ? failure.message
          : "The installation couldn’t accept this request. Reload Settings and try again.",
      );
    }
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
          ...credentialBody(draft),
          ...(mode === "import" ? { size: file!.size } : {}),
        },
        signal,
      );
      setPassword("");
      setDraft(emptyDraft());
      setFileState(undefined);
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
        chosenFile.current = undefined;
      }
    });
  }
  // While a request is in flight every field is locked, so the form can't show a value other
  // than the one that was sent.
  const credentials = (
    <fieldset className="backup-choice" disabled={pending}>
      <legend>Confirm it’s you</legend>
      <p>
        Enter the backup operator’s Everything sign-in. It’s separate from any
        backup password.
      </p>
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
    </fieldset>
  );
  const missing = [
    ...(action === "export"
      ? missingForExport(draft, password)
      : missingForImport(draft, fileState)),
    ...(user ? [] : ["your operator username"]),
    ...(password ? [] : ["your operator password"]),
  ];
  if (
    state === "unavailable" ||
    (typeof state === "object" && state.phase === "unavailable")
  ) {
    const area =
      typeof state === "object" && state.store && areaName(state.store);
    return (
      <div className="settings-status backup-settings">
        <p role="status">
          Backup is unavailable.{" "}
          {area
            ? `Check access to ${area}.`
            : "Check that backups are enabled and the backup service is running."}
        </p>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <Button variant="light" disabled={pending} onClick={() => void run()}>
          {pending ? "Checking…" : "Check again"}
        </Button>
        <BackupHelp />
      </div>
    );
  }
  if (state === "restricted")
    return (
      <p className="settings-status">
        Sign in as the installation’s backup operator using the session that
        started the operation.
      </p>
    );
  return (
    <div className="settings-status backup-settings">
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {!state && <p role="status">Checking backup availability…</p>}
      {phase === "idle" && !action && (
        <>
          <div className="backup-actions">
            <Button disabled={pending} onClick={() => setAction("export")}>
              Export
            </Button>
            <Button
              variant="light"
              disabled={pending}
              onClick={() => setAction("import")}
            >
              Import
            </Button>
          </div>
          <FleetNotice />
          <BackupHelp />
        </>
      )}
      {phase === "idle" && action && (
        <>
          <p>
            Saving or checking a snapshot can interrupt a running teammate,
            tool, or upload. Finished messages and files are kept.
          </p>
          <p>
            {action === "export"
              ? "Save one encrypted file. You’ll need its backup password or recovery key to restore it."
              : "Choose a backup from this or another installation. You’ll review the replacement before restoring it."}
          </p>
          {action === "export" && <FleetNotice />}
          {action === "export" ? (
            <ExportProtection
              draft={draft}
              onChange={setDraft}
              disabled={pending}
            />
          ) : (
            <ImportCredential
              draft={draft}
              onChange={setDraft}
              disabled={pending}
              file={fileState}
              onFile={(next) => void chooseFile(next)}
            />
          )}
          {credentials}
          <p id={nextStepId}>
            {missing.length
              ? stillNeeded(missing)
              : action === "export"
                ? "Ready. Preparing the download saves a snapshot of this installation."
                : "Ready. Checking uploads the file and verifies it before anything changes."}
          </p>
          <div>
            <Button
              disabled={pending || missing.length > 0}
              aria-describedby={nextStepId}
              onClick={start}
            >
              {action === "export" ? "Prepare download" : "Check backup"}
            </Button>{" "}
            <Button
              variant="light"
              disabled={pending}
              onClick={() => {
                setAction(undefined);
                clearForm();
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
          Check access and free space for{" "}
          {areaName(state.store) ?? "the affected storage"}, then discard this
          attempt and try again.
        </p>
      )}
      {state && phase === "download" && (
        <form method="post" action="/v1/settings/backup/download">
          <p>
            Your encrypted backup is ready.{" "}
            {state.protection === "password"
              ? "Restoring it needs the backup password you chose."
              : "Restoring it needs the recovery key you saved."}
          </p>
          <Button type="submit">Download backup</Button>
        </form>
      )}
      {state?.review && state.inventory && phase === "review" && (
        <>
          <p>
            Restoring replaces this installation’s data and can interrupt
            running work. Only restore a backup you trust. Review the files and
            space below.
          </p>
          <FleetNotice />
          <table>
            <caption>
              Replacement inventory ·{" "}
              {state.protection === "password"
                ? "unlocked with its backup password"
                : "unlocked with its recovery key"}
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
              disabled={pending}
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
              clearForm();
              setPhrase("");
            }}
          >
            {phase === "restored" ? "Done" : "Discard staged backup"}
          </Button>
        )}
    </div>
  );
}
