import { ServerResponse, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { appSocketLimit } from "../config/app-sockets.js";
import { hostMessages, hostPage } from "../presenter/host-pages.js";
import {
  asksForWebSocket,
  validHandshake,
  type SocketUpgrade,
} from "../model/socket-upgrade.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The WebSocket handshake this request makes, or null for an ordinary request. */
    socketUpgrade: SocketUpgrade | null;
  }
  interface FastifyContextConfig {
    /** Marks the route that may open a WebSocket to an app; upgrades to any other route are refused. */
    appSocket?: boolean;
  }
}

/** What happens when app maintenance begins: AppWriterGate's notification. */
export interface MaintenanceNotices {
  onDrain(listener: () => void): () => void;
}

/**
 * Node server options for a viewer host: only WebSocket handshakes take the upgrade path. Every other
 * Upgrade request stays an ordinary request, whose connection fields the host removes as before.
 */
export const viewerServerOptions = { shouldUpgradeCallback: asksForWebSocket };

/**
 * Takes a viewer host's WebSocket handshakes through the same routes, hooks, and decisions as its
 * ordinary requests, the way `@fastify/websocket` dispatches them, without completing any handshake
 * itself: an app's socket opens only when the route admits the request and the app accepts it. Every
 * refusal is the route's ordinary HTTP answer, after which the connection ends. It keeps each socket
 * it has handed out, to end them when the host closes or app maintenance begins.
 */
export class AppUpgrades {
  // ===========================================
  // State
  // ===========================================

  /** Each connection being upgraded or upgraded, with how to end it. */
  private readonly open = new Map<Duplex, (code: number) => void>();

  // ===========================================
  // Construction
  // ===========================================

  /** End sockets when app maintenance begins, when the host has app maintenance. */
  constructor(private readonly maintenance?: MaintenanceNotices) {}

  // ===========================================
  // Operations
  // ===========================================

  /**
   * Dispatch handshakes through the router. Register after HostAdmission, so another hostname is
   * refused first, and before the routes; the server must have `viewerServerOptions`.
   */
  register(app: FastifyInstance): void {
    const handshakes = new WeakMap<IncomingMessage, SocketUpgrade>();
    app.decorateRequest("socketUpgrade", null);
    app.server.on(
      "upgrade",
      (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        // The server no longer watches this connection: a reset before or after the handshake ends it.
        socket.on("error", () => socket.destroy());
        this.open.set(socket, () => socket.destroy());
        socket.once("close", () => this.open.delete(socket));
        // Node hands the connection over paused; read it until the handshake completes.
        const left = (): void => {
          socket.destroy();
        };
        socket.once("data", left);
        socket.once("end", left);
        handshakes.set(request, {
          socket,
          head,
          handOver: () => {
            socket.off("data", left);
            socket.off("end", left);
          },
          hold: (end) => {
            if (!this.open.has(socket)) {
              end(1001);
              return () => {};
            }
            this.open.set(socket, end);
            return () => this.open.delete(socket);
          },
        });
        const response = new ServerResponse(request);
        // Node's HTTP server hands over the TCP socket it read the request from.
        response.assignSocket(socket as Socket);
        // An answer that isn't the handshake says Connection: close, and the connection ends after it.
        response.shouldKeepAlive = false;
        response.once("finish", () => socket.destroy());
        app.routing(request, response);
      },
    );
    app.addHook(
      "onRequest",
      async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        const upgrade = handshakes.get(request.raw);
        if (!upgrade) return;
        request.socketUpgrade = upgrade;
        if (!validHandshake(request.raw)) {
          await refuse(reply.header("Sec-WebSocket-Version", "13"), 400);
          return;
        }
        if (!request.routeOptions.config?.appSocket) {
          await refuse(reply, 404);
          return;
        }
        if (this.open.size > appSocketLimit) await refuse(reply, 503);
      },
    );
    app.addHook("preClose", async () => this.end(1001));
    const stop = this.maintenance?.onDrain(() => this.end(1013));
    app.addHook("onClose", async () => stop?.());
  }

  // ===========================================
  // Ending sockets
  // ===========================================

  /** End every socket: an open one with this close code, one still being decided at once. */
  private end(code: number): void {
    for (const end of [...this.open.values()]) end(code);
  }
}

/** Pages for the handshakes this handler refuses before any route runs. */
const refusals = {
  400: hostMessages.badHandshake,
  404: hostMessages.notFound,
  503: hostMessages.busy,
} as const;

/** Refuse a handshake with a short page that is never cached. */
function refuse(
  reply: FastifyReply,
  status: keyof typeof refusals,
): FastifyReply {
  return reply
    .code(status)
    .header("Cache-Control", "no-store")
    .type("text/html; charset=utf-8")
    .send(hostPage(refusals[status].title, refusals[status].message));
}
