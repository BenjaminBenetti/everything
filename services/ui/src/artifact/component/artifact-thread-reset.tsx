import { useState } from "react";
import type { ArtifactSummary } from "@everything/artifact-contracts";
import { Button } from "@everything/ui/button";
import { ConfirmationDialog } from "@everything/ui/confirmation-dialog";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import { useThreadResetPermission } from "../hook/use-thread-reset-permission.js";
import { threadResetPermission } from "../model/artifact-presentation.js";

/** Show an app's request separately from its approval. Keep the reviewed release stable while polling. */
export function ArtifactThreadReset({
  artifact,
  unavailable,
}: {
  artifact: ArtifactSummary;
  unavailable: boolean;
}) {
  const [review, setReview] = useState<ArtifactSummary>();
  const permission = threadResetPermission(artifact);
  const allowed = permission === "allowed";
  return (
    <>
      {permission && (
        <div className="artifact-thread-reset">
          <div>
            <p>Reset teammate threads</p>
            <span
              role="status"
              className={allowed ? "permission-allowed" : undefined}
            >
              {allowed ? "Allowed" : "Pending"}
            </span>
          </div>
          <Button
            variant="light"
            aria-haspopup="dialog"
            aria-label={
              allowed
                ? `Revoke permission for ${artifact.title} to reset teammate threads`
                : `Allow ${artifact.title} to reset teammate threads`
            }
            disabled={unavailable}
            onClick={(event) => {
              event.currentTarget.setAttribute("data-dialog-return", "");
              setReview(artifact);
            }}
          >
            {allowed ? "Revoke" : "Allow"}
          </Button>
        </div>
      )}
      {review && (
        <PermissionDialog
          review={review}
          changed={
            review.release !== artifact.release ||
            review.title !== artifact.title ||
            review.slug !== artifact.slug ||
            review.threadResetPermission !== permission ||
            review.visibility !== artifact.visibility
          }
          unavailable={unavailable}
          onClose={() => setReview(undefined)}
        />
      )}
    </>
  );
}

/** Confirm the exact app and scope, including the risk of exposing the action through the app. */
function PermissionDialog({
  review,
  changed,
  unavailable,
  onClose,
}: {
  review: ArtifactSummary;
  changed: boolean;
  unavailable: boolean;
  onClose: () => void;
}) {
  const mutation = useThreadResetPermission(review.id);
  const allow = review.threadResetPermission === "pending";
  const name = `“${review.title}” (/${review.slug}, release ${review.release})`;
  const warning =
    review.visibility === "public"
      ? " Anyone with the public link may be able to trigger a reset."
      : "";
  const conflict =
    changed ||
    (mutation.error instanceof HttpRequestError &&
      [404, 409].includes(mutation.error.status));
  const pending = mutation.isPending;
  const error = pending
    ? undefined
    : conflict
      ? "This app or its request changed. Close this dialog and review the current release in Apps."
      : unavailable
        ? "The app’s status couldn’t refresh. Check your connection and try again."
        : mutation.isError
          ? "We couldn’t confirm this change. Check the app’s permission and try again."
          : undefined;

  return (
    <ConfirmationDialog
      className="artifact-thread-reset-dialog"
      title={allow ? "Allow thread resets?" : "Revoke thread resets?"}
      description={
        allow
          ? `Allowing ${name} lets its code clear the main chat history and model context of any of your teammates.\n\nThe app can do this repeatedly, including through its own interface or API, without asking you again. Access ends when you revoke it or the app is redeployed.${warning}`
          : `${name} will no longer be able to clear your teammates’ main chat history and model context, including through its own interface or API. Revoking access won’t restore earlier chats.`
      }
      confirmLabel={allow ? "Allow" : "Revoke"}
      pendingLabel={allow ? "Allowing…" : "Revoking…"}
      pending={pending}
      confirmDisabled={conflict || unavailable}
      {...(error ? { error } : {})}
      onCancel={onClose}
      onConfirm={() => {
        if (pending || conflict || unavailable) return;
        mutation.mutate(
          { release: review.release, allowed: allow },
          { onSuccess: onClose },
        );
      }}
    />
  );
}
