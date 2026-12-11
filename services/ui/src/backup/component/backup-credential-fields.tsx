import { useId } from "react";
import { Button } from "@everything/ui/button";
import type { BackupProtection } from "@everything/settings-contracts/backup";
import { generateRecoveryKey } from "../adapter/backup-requests.js";
import {
  confirmationStatus,
  emptyDraft,
  fileMessage,
  passwordGuidance,
  passwordStatus,
  type BackupFileState,
  type CredentialDraft,
} from "../model/backup-credential.js";

interface DraftProps {
  draft: CredentialDraft;
  onChange: (draft: CredentialDraft) => void;
  disabled: boolean;
}

/** Ids a control references for its help text; empty descriptions are left out. */
function describedBy(id: string, ...parts: [string, string | undefined][]) {
  const ids = parts.filter(([, text]) => text).map(([part]) => id + part);
  return ids.length ? ids.join(" ") : undefined;
}

/** A masked password field. The label holds only its name; rules and feedback are descriptions. */
function PasswordField({
  label,
  value,
  reveal,
  autoComplete,
  name,
  guidance,
  status,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  reveal: boolean;
  autoComplete: string;
  name: string;
  guidance?: string;
  status: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={reveal ? "text" : "password"}
        name={name}
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        value={value}
        disabled={disabled}
        aria-describedby={describedBy(
          id,
          ["-guidance", guidance],
          ["-status", status],
        )}
        onChange={(e) => onChange(e.target.value)}
      />
      {guidance && <small id={id + "-guidance"}>{guidance}</small>}
      {status && <small id={id + "-status"}>{status}</small>}
    </div>
  );
}

function RevealToggle({ draft, onChange, disabled }: DraftProps) {
  return (
    <label>
      <input
        type="checkbox"
        checked={draft.reveal}
        disabled={disabled}
        onChange={(e) => onChange({ ...draft, reveal: e.target.checked })}
      />{" "}
      Show backup password
    </label>
  );
}

/** Export protection: a chosen password by default, or a generated recovery key. */
export function ExportProtection({ draft, onChange, disabled }: DraftProps) {
  const name = useId();
  const keyId = useId();
  const choose = (protection: BackupProtection) => {
    // Switching discards whatever was typed for the other credential.
    if (protection !== draft.protection) onChange(emptyDraft(protection));
  };
  return (
    <>
      <fieldset className="backup-choice">
        <legend>Protect this backup with</legend>
        <label>
          <input
            type="radio"
            name={name}
            checked={draft.protection === "password"}
            disabled={disabled}
            onChange={() => choose("password")}
          />{" "}
          A backup password you choose
        </label>
        <label>
          <input
            type="radio"
            name={name}
            checked={draft.protection === "recovery-key"}
            disabled={disabled}
            onChange={() => choose("recovery-key")}
          />{" "}
          A generated recovery key (advanced; backup format 1, which earlier
          releases can also open)
        </label>
      </fieldset>
      {draft.protection === "password" ? (
        <>
          <PasswordField
            label="Backup password"
            name="backup-password"
            autoComplete="new-password"
            value={draft.password}
            reveal={draft.reveal}
            guidance={passwordGuidance}
            status={passwordStatus(draft.password)}
            disabled={disabled}
            onChange={(password) =>
              onChange({ ...draft, password, saved: false })
            }
          />
          <PasswordField
            label="Confirm backup password"
            name="backup-password-confirmation"
            autoComplete="new-password"
            value={draft.confirmation}
            reveal={draft.reveal}
            status={confirmationStatus(draft.password, draft.confirmation)}
            disabled={disabled}
            onChange={(confirmation) => onChange({ ...draft, confirmation })}
          />
          <RevealToggle draft={draft} onChange={onChange} disabled={disabled} />
          <p>
            Everything can’t show, reset or recover this password. Without it,
            this backup can’t be restored. A password manager can remember it
            for you. Use a different password from your sign-in.
          </p>
          <label>
            <input
              type="checkbox"
              checked={draft.saved}
              disabled={disabled}
              onChange={(e) => onChange({ ...draft, saved: e.target.checked })}
            />{" "}
            I understand I’ll need this password to restore this backup.
          </label>
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor={keyId}>Recovery key</label>
            <input
              id={keyId}
              type="text"
              spellCheck={false}
              autoComplete="off"
              value={draft.key}
              disabled={disabled}
              aria-describedby={keyId + "-guidance"}
              onChange={(e) =>
                onChange({ ...draft, key: e.target.value, saved: false })
              }
            />
            <small id={keyId + "-guidance"}>
              A 43-character key. Generate one here or enter one you made
              separately. Losing it means the backup can’t be restored.
            </small>
          </div>
          <Button
            variant="light"
            disabled={disabled}
            onClick={() =>
              onChange({ ...draft, key: generateRecoveryKey(), saved: false })
            }
          >
            Generate recovery key
          </Button>
          <label>
            <input
              type="checkbox"
              checked={draft.saved}
              disabled={disabled}
              onChange={(e) => onChange({ ...draft, saved: e.target.checked })}
            />{" "}
            I saved the recovery key separately.
          </label>
        </>
      )}
    </>
  );
}

/** Import asks for the credential the chosen file's format needs, never a guess. */
export function ImportCredential({
  draft,
  onChange,
  disabled,
  file,
  onFile,
}: DraftProps & {
  file: BackupFileState | undefined;
  onFile: (file: File | undefined) => void;
}) {
  return (
    <>
      <label className="field">
        Backup file
        <input
          type="file"
          accept=".evb,application/octet-stream"
          disabled={disabled}
          onChange={(e) => onFile(e.target.files?.[0])}
        />
      </label>
      {file && <p role="status">{fileMessage(file)}</p>}
      {file === "password" && (
        <>
          <PasswordField
            label="Backup password"
            name="backup-password"
            autoComplete="off"
            value={draft.password}
            reveal={draft.reveal}
            status={
              draft.password ? passwordStatus(draft.password) : "Spaces count."
            }
            disabled={disabled}
            onChange={(password) => onChange({ ...draft, password })}
          />
          <RevealToggle draft={draft} onChange={onChange} disabled={disabled} />
        </>
      )}
      {file === "recovery-key" && (
        <label className="field">
          Recovery key
          <input
            type="password"
            spellCheck={false}
            autoComplete="off"
            value={draft.key}
            disabled={disabled}
            onChange={(e) => onChange({ ...draft, key: e.target.value })}
          />
        </label>
      )}
    </>
  );
}
