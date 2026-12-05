import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import type { Artifact } from "../../artifact/model/artifact.js";
import { artifactResourceName } from "../../cluster/model/cluster-names.js";
import { servicePort } from "../../deployment/adapter/workload-manifests.js";
import { appHandshakeTimeout, appMessageBytes } from "../config/app-sockets.js";
import type { ArtifactResponseSecrets } from "../interface/artifact-response-secrets.js";
import {
  offeredProtocols,
  type SocketUpgrade,
} from "../model/socket-upgrade.js";
import { hostMessages, hostPage } from "../presenter/host-pages.js";
import { AppSocketRelay, hostCloseCodes } from "../service/app-socket-relay.js";
import { FreshSecretReads } from "../service/fresh-secret-reads.js";
import { SecretMatcher } from "../service/secret-matcher.js";
import {
  withoutConnectionFields,
  withoutHostCredentials,
} from "./artifact-proxy.js";

/** The artifact a request may still see by the decision that admitted it, or undefined. */
export type CurrentArtifact = () => Promise<Artifact | undefined>;

/**
 * Handshake fields each side's WebSocket implementation writes for its own connection, and framing
 * that a handshake has no body for. They are never copied from one connection to the other.
 */
const handshakeFields = [
  "host",
  "expect",
  "content-length",
  "transfer-encoding",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "sec-websocket-accept",
];

/** Header fields without `names`. */
function without(
  headers: IncomingHttpHeaders,
  names: readonly string[],
): IncomingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !names.includes(name)),
  );
}

/** How a handshake attempt with the app ended. */
type AppAnswer =
  | { readonly kind: "open"; readonly headers: IncomingHttpHeaders }
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "unreachable" }
  | { readonly kind: "gone" };

/**
 * Opens WebSockets from viewers to running dynamic apps, for both viewer hosts. The viewer's
 * handshake completes only after the app has accepted the host's own handshake with it, so a refusal
 * or an unreachable app is an ordinary HTTP answer. The app receives the same request it would over
 * HTTP: the path and query with the slug removed, the viewer's end-to-end fields without the host's
 * credentials, and the host's forwarding fields. Its credentials are protected as in its HTTP
 * responses: the fields of its handshake answer that reach the viewer, the subprotocol it selects,
 * and everything it sends afterwards are checked after a lookup that began once they arrived.
 */
export class AppSocketProxy {
  // ===========================================
  // State
  // ===========================================

  private readonly secrets: FreshSecretReads;

  // ===========================================
  // Construction
  // ===========================================

  /** Reach app Services in their namespace, withholding the viewer's login cookies and passes. */
  constructor(
    private readonly namespace: string,
    private readonly privateCookies: readonly string[],
    secrets: ArtifactResponseSecrets,
  ) {
    this.secrets = new FreshSecretReads(secrets);
  }

  // ===========================================
  // Operations
  // ===========================================

  /**
   * Open the viewer's socket to the app, or answer why it can't be opened. `current` repeats the
   * decision that admitted the request, which the open socket checks periodically.
   */
  async connect(
    request: FastifyRequest,
    reply: FastifyReply,
    upgrade: SocketUpgrade,
    artifact: Artifact,
    pathAndQuery: string,
    current: CurrentArtifact,
  ): Promise<FastifyReply> {
    // A viewer that left during admission, or whose connection maintenance closed, gets no app socket.
    if (upgrade.socket.destroyed) return reply.hijack();
    let known: readonly string[] | undefined;
    try {
      known = await this.secrets.read(artifact);
    } catch {
      known = undefined;
    }
    if (upgrade.socket.destroyed) return reply.hijack();
    if (!known) return this.block(reply);
    const origin = this.appOrigin(artifact);
    const target = new URL(`${origin}${pathAndQuery}`);
    // The path starts with `/`, so it cannot name another host; this keeps that true.
    if (target.origin !== new URL(origin).origin)
      return this.answer(reply, 404, hostMessages.notFound);
    const app = new WebSocket(
      target,
      offeredProtocols(request.headers["sec-websocket-protocol"]) ?? [],
      {
        headers: this.appRequestHeaders(request, artifact),
        perMessageDeflate: false,
        maxPayload: appMessageBytes,
        handshakeTimeout: appHandshakeTimeout,
        followRedirects: false,
      },
    );
    const answer = await this.appAnswer(app, upgrade);
    switch (answer.kind) {
      case "gone":
        return reply.hijack();
      case "unreachable":
        return this.answer(reply, 502, hostMessages.unreachable);
      case "refused":
        return this.answer(reply, answer.status, hostMessages.socketRefused);
    }
    // Credentials provisioned while the app answered are protected before anything of it is relayed.
    let fields: string[];
    try {
      known = [...new Set([...known, ...(await this.secrets.read(artifact))])];
      fields = this.relayedFields(answer.headers, app.protocol, known);
    } catch {
      app.terminate();
      return this.block(reply);
    }
    if (upgrade.socket.destroyed) {
      app.terminate();
      return reply.hijack();
    }
    reply.hijack();
    this.accept(request.raw, upgrade, app, fields, (viewer) => {
      let release = (): void => {};
      const relay = new AppSocketRelay(viewer, app, {
        secrets: known,
        fresh: () => this.secrets.read(artifact),
        recheck: () => this.recheck(artifact, current),
        log: request.log,
        closed: () => release(),
      });
      release = upgrade.hold((code) => relay.end(code));
    });
    return reply;
  }

  // ===========================================
  // App connection
  // ===========================================

  /** Where the app's Service listens; tests substitute their local server. */
  protected appOrigin(artifact: Artifact): string {
    return `ws://${artifactResourceName(artifact.id)}.${this.namespace}.svc.cluster.local:${servicePort}`;
  }

  /**
   * The app's handshake fields: the viewer's end-to-end fields without the host's credentials or the
   * viewer's own handshake fields, and the host's forwarding fields, as over HTTP.
   */
  private appRequestHeaders(
    request: FastifyRequest,
    artifact: Artifact,
  ): Record<string, string> {
    const fields = without(
      withoutConnectionFields(request.headers),
      handshakeFields,
    );
    const forwarded: Record<string, string> = {};
    for (const [name, value] of Object.entries(
      withoutHostCredentials(fields, this.privateCookies),
    ))
      if (value !== undefined)
        forwarded[name] = Array.isArray(value) ? value.join(", ") : value;
    return {
      ...forwarded,
      "x-forwarded-prefix": `/${artifact.slug}`,
      "x-forwarded-host": request.headers.host ?? "",
      "x-forwarded-proto": request.protocol,
    };
  }

  /**
   * Wait for the app to accept or refuse the handshake, or for the viewer to leave first. The app's
   * socket is paused once open, so nothing it sends is read before the viewer's socket is ready.
   */
  private appAnswer(
    app: WebSocket,
    upgrade: SocketUpgrade,
  ): Promise<AppAnswer> {
    return new Promise((resolve) => {
      let headers: IncomingHttpHeaders = {};
      let settled = false;
      const settle = (answer: AppAnswer): void => {
        if (settled) return;
        settled = true;
        upgrade.socket.off("close", left);
        resolve(answer);
      };
      /** The viewer left before the app answered: stop opening its socket. */
      const left = (): void => {
        app.terminate();
        settle({ kind: "gone" });
      };
      upgrade.socket.once("close", left);
      // Errors end the attempt below; on an open socket, the relay observes them.
      app.on("error", () => settle({ kind: "unreachable" }));
      app.once("upgrade", (response: IncomingMessage) => {
        headers = response.headers;
      });
      app.once("unexpected-response", (_outgoing, response) => {
        const status = response.statusCode ?? 502;
        // Redirects aren't followed, and a success that doesn't switch protocols is no socket.
        settle(
          status >= 400 && status <= 599
            ? { kind: "refused", status }
            : { kind: "unreachable" },
        );
        // Neither the app's answer nor its fields reach the viewer.
        response.destroy();
        app.terminate();
      });
      app.once("open", () => {
        app.pause();
        settle({ kind: "open", headers });
      });
    });
  }

  /**
   * The app's handshake fields to relay, as header lines, after checking them and its subprotocol
   * against its credentials: its end-to-end fields, such as cookies it sets, without its connection
   * and handshake fields, which the host's own handshake with the viewer writes.
   */
  private relayedFields(
    headers: IncomingHttpHeaders,
    protocol: string,
    secrets: readonly string[],
  ): string[] {
    const matcher = new SecretMatcher(secrets);
    matcher.check(Buffer.from(protocol));
    const lines: string[] = [];
    for (const [name, value] of Object.entries(
      without(withoutConnectionFields(headers), handshakeFields),
    ))
      for (const entry of [value ?? []].flat()) {
        matcher.check(Buffer.from(name));
        matcher.check(Buffer.from(entry));
        lines.push(`${name}: ${entry}`);
      }
    return lines;
  }

  // ===========================================
  // Viewer connection
  // ===========================================

  /**
   * Complete the viewer's handshake with the app's subprotocol and relayed fields, without
   * compression, then hand both sockets to `relay`. A viewer whose connection closed meanwhile is
   * dropped, and the app's socket closes with it.
   */
  private accept(
    request: IncomingMessage,
    upgrade: SocketUpgrade,
    app: WebSocket,
    fields: readonly string[],
    relay: (viewer: WebSocket) => void,
  ): void {
    const server = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload: appMessageBytes,
      handleProtocols: () => app.protocol || false,
    });
    server.on("headers", (lines: string[]) => lines.push(...fields));
    let relayed = false;
    upgrade.socket.once("close", () => {
      if (!relayed) app.close(hostCloseCodes.goingAway);
    });
    upgrade.handOver();
    server.handleUpgrade(request, upgrade.socket, upgrade.head, (viewer) => {
      relayed = true;
      relay(viewer);
    });
  }

  // ===========================================
  // Admission
  // ===========================================

  /**
   * Whether the open socket may continue: the request's admission decision still gives the same
   * app, still dynamic and running the same release. Lost access is a policy close; a stopped,
   * redeployed, or unpublished app, a restart.
   */
  private async recheck(
    artifact: Artifact,
    current: CurrentArtifact,
  ): Promise<number | undefined> {
    const now = await current();
    if (now?.id !== artifact.id || now.visibility !== artifact.visibility)
      return hostCloseCodes.policy;
    if (
      now.kind !== "dynamic" ||
      !now.running ||
      now.liveDeployment !== artifact.liveDeployment
    )
      return hostCloseCodes.restart;
    return undefined;
  }

  // ===========================================
  // Refusals
  // ===========================================

  /** Answer before any of the app's output reached the viewer, with a page that is never cached. */
  private answer(
    reply: FastifyReply,
    status: number,
    page: { readonly title: string; readonly message: string },
  ): FastifyReply {
    return reply
      .code(status)
      .header("Cache-Control", "no-store")
      .type("text/html; charset=utf-8")
      .send(hostPage(page.title, page.message));
  }

  /** Refuse a socket whose credentials can't be protected, or whose handshake would expose one. */
  private block(reply: FastifyReply): FastifyReply {
    reply.request.log.warn("App response blocked by credential protection");
    return this.answer(reply, 502, hostMessages.blockedResponse);
  }
}
