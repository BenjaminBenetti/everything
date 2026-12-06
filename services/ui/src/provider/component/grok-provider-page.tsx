import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@everything/ui/button";
import type {
  ProviderConnection,
  ProviderDeviceAuthorization,
} from "@everything/provider-contracts";
import { useSession } from "../../session/component/session-provider.js";
import { ConnectionStatus } from "./connection-status.js";
import { ConnectionCheckDetails } from "./connection-check-details.js";
import {
  useProviderAction,
  useProviderConnections,
} from "./provider-connections-context.js";

/** A code saved in this browser tab that hasn't expired, or null. */
function savedCode(storageKey: string): ProviderDeviceAuthorization | null {
  try {
    const code = JSON.parse(
      sessionStorage.getItem(storageKey) ?? "null",
    ) as ProviderDeviceAuthorization | null;
    return code && new Date(code.expiresAt).getTime() > Date.now()
      ? code
      : null;
  } catch {
    return null;
  }
}

/** The message of a failed request, or a fallback. */
function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Sign in to Grok on its own page: the owner approves a short code on x.ai in any browser while
 * every account token stays on the server. The page asks at xAI's interval whether the code was
 * approved, and picks the code back up if the dialog is closed and reopened.
 */
export function GrokProviderPage({
  connection,
}: {
  connection: ProviderConnection;
}) {
  const connections = useProviderConnections();
  const action = useProviderAction("grok");
  const { profile } = useSession();
  const storageKey = "everything.grok.authorization." + profile?.subject;
  const [code, setCode] = useState(() => savedCode(storageKey));
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const approveLink = useRef<HTMLAnchorElement>(null);

  /** Show a code and keep it for this tab, or forget it. */
  function show(next: ProviderDeviceAuthorization | null): void {
    if (next) sessionStorage.setItem(storageKey, JSON.stringify(next));
    else sessionStorage.removeItem(storageKey);
    setCode(next);
  }

  /** Ask the server for a new code, replacing any earlier one. */
  async function start(): Promise<void> {
    setStarting(true);
    setError("");
    setNotice("");
    try {
      show(await connections.authorizeGrok());
    } catch (failure) {
      setError(messageOf(failure, "Sign-in couldn’t start. Please try again."));
    } finally {
      setStarting(false);
    }
  }

  useEffect(() => {
    if (!code) return;
    approveLink.current?.focus();
    let active = true;
    let timer: number | undefined;
    /** Ask again after the interval the server gave. */
    const wait = (seconds: number) => {
      timer = window.setTimeout(() => void poll(), seconds * 1000);
    };
    /** Ask once; an approval refreshes the connection, and a failure ends the attempt. */
    async function poll(): Promise<void> {
      try {
        const result = await connections.completeGrok();
        if (!active) return;
        if (result.status === "pending") return wait(result.intervalSeconds);
        show(null);
        action.mutate(async () => result.connection);
      } catch (failure) {
        if (!active) return;
        show(null);
        setError(
          messageOf(failure, "Sign-in couldn’t finish. Please try again."),
        );
      }
    }
    const expiry = window.setTimeout(
      () => {
        show(null);
        setError("This sign-in code expired. Get a new code to try again.");
      },
      Math.max(0, new Date(code.expiresAt).getTime() - Date.now()),
    );
    wait(code.intervalSeconds);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.clearTimeout(expiry);
    };
  }, [code]);

  return (
    <section className="connection-page" aria-label="Grok">
      <ConnectionStatus connection={connection} pending={action.isPending} />
      {connection.account && (
        <p className="connection-detail">
          {connection.account}
          {connection.status === "verified" ? " · Using Grok plan" : ""}
        </p>
      )}
      <ConnectionCheckDetails connection={connection} />
      {code ? (
        <div className="connection-code">
          <p>
            Approve this code on x.ai, signed in to the account with your
            SuperGrok or X Premium plan. On another device, go to the same page
            and enter the code there.
          </p>
          <strong className="connection-user-code">{code.userCode}</strong>
          <div className="connection-actions">
            <a
              ref={approveLink}
              className="button primary"
              href={code.verificationUri}
              target="_blank"
              rel="noreferrer"
            >
              Approve on x.ai <ExternalLink aria-hidden="true" />
            </a>
            <Button variant="light" onClick={() => show(null)}>
              Cancel
            </Button>
          </div>
          <p role="status">Waiting for approval…</p>
        </div>
      ) : (
        <div className="connection-actions">
          <Button
            autoFocus
            disabled={starting || action.isPending}
            onClick={() => void start()}
          >
            {starting
              ? "Getting a code…"
              : connection.configured
                ? "Sign in again"
                : "Sign in with Grok"}
          </Button>
          {connection.configured && (
            <>
              <Button
                variant="light"
                disabled={action.isPending}
                onClick={() => action.mutate(() => connections.verify("grok"))}
              >
                Check connection
              </Button>
              <Button
                variant="danger-quiet"
                disabled={action.isPending}
                onClick={() =>
                  action.mutate(async () => {
                    const result = await connections.disconnect("grok");
                    setNotice(result.message ?? "");
                  })
                }
              >
                Disconnect
              </Button>
            </>
          )}
        </div>
      )}
      {(error || action.isError || connection.message) && (
        <p className="form-error" role="alert">
          {error || action.error?.message || connection.message}
        </p>
      )}
      {notice && (
        <p className="connection-detail" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
