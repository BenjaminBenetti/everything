import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer, type RawData } from "ws";

/** One received message, as text or bytes. */
export interface Message {
  readonly binary: boolean;
  readonly data: Buffer;
}

/** How a socket closed. */
export interface Closed {
  readonly code: number;
  readonly reason: string;
}

/** Messages a socket received, in order, and how it closed. */
export class Inbox {
  readonly messages: Message[] = [];
  readonly closed: Promise<Closed>;
  private waiting: (() => void)[] = [];

  /** Record everything `socket` receives from now on. */
  constructor(socket: WebSocket) {
    socket.on("message", (data: RawData, binary: boolean) => {
      this.messages.push({ binary, data: toBuffer(data) });
      for (const wake of this.waiting.splice(0)) wake();
    });
    socket.on("error", () => {});
    this.closed = new Promise((resolve) =>
      socket.once("close", (code: number, reason: Buffer) =>
        resolve({ code, reason: reason.toString() }),
      ),
    );
  }

  /** Wait until `count` messages have arrived. */
  async receive(count: number): Promise<Message[]> {
    while (this.messages.length < count)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    return this.messages.slice(0, count);
  }

  /** The received messages as text. */
  texts(): string[] {
    return this.messages.map(({ data }) => data.toString());
  }
}

/** A message's bytes. */
function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

/** One connection an app's WebSocket server accepted. */
export interface AppConnection {
  readonly socket: WebSocket;
  readonly request: IncomingMessage;
  readonly inbox: Inbox;
}

/**
 * A synthetic app's WebSocket server: it selects the first of `protocols` the viewer offers, adds
 * `headers` to its handshake answer, greets each connection with `greeting`, echoes every message
 * with its type, and on the text `close-please` sends `last words` and closes with 4001.
 */
export function socketApp(
  options: {
    readonly protocols?: readonly string[];
    readonly headers?: readonly string[];
    readonly greeting?: readonly Message[];
    readonly autoPong?: boolean;
    readonly echo?: boolean;
  } = {},
) {
  const server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    autoPong: options.autoPong ?? true,
    handleProtocols: (offered: Set<string>) =>
      options.protocols?.find((protocol) => offered.has(protocol)) ?? false,
  });
  const connections: AppConnection[] = [];
  const arrivals: ((connection: AppConnection) => void)[] = [];
  server.on("headers", (lines: string[]) =>
    lines.push(...(options.headers ?? [])),
  );
  server.on("connection", (socket: WebSocket, request: IncomingMessage) => {
    const connection = { socket, request, inbox: new Inbox(socket) };
    connections.push(connection);
    for (const { binary, data } of options.greeting ?? [])
      socket.send(data, { binary });
    socket.on("message", (data: RawData, binary: boolean) => {
      const bytes = toBuffer(data);
      if (!binary && bytes.toString() === "close-please") {
        socket.send("last words");
        socket.close(4001, "app done");
      } else if (options.echo ?? true) socket.send(bytes, { binary });
    });
    arrivals.shift()?.(connection);
  });
  return {
    server,
    connections,
    /** The next connection the app accepts. */
    next(): Promise<AppConnection> {
      return new Promise((resolve) => arrivals.push(resolve));
    },
  };
}

/** A viewer's open socket, with its handshake answer's fields. */
export interface Opened {
  readonly socket: WebSocket;
  readonly headers: IncomingHttpHeaders;
  readonly inbox: Inbox;
}

/** A handshake the host answered with HTTP instead. */
export interface Refused {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/**
 * Open a WebSocket as a viewer, through a host's port, with exactly the given handshake fields; the
 * client offers permessage-deflate as browsers do. Rejects with the HTTP answer when refused.
 */
export function openSocket(
  context: TestContext,
  url: string,
  headers: Record<string, string>,
  protocols: readonly string[] = [],
): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, [...protocols], { headers });
    const inbox = new Inbox(socket);
    let answer: IncomingHttpHeaders = {};
    socket.once("upgrade", (response: IncomingMessage) => {
      answer = response.headers;
    });
    socket.once("unexpected-response", (_request, response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        reject({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        } satisfies Refused),
      );
    });
    socket.once("error", (error) => reject(error));
    socket.once("open", () => {
      context.after(() => socket.terminate());
      resolve({ socket, headers: answer, inbox });
    });
  });
}

/**
 * Send one WebSocket handshake as raw HTTP with exactly these fields plus a valid key and version
 * unless given, and read the HTTP answer whole; a 101 is reported and its connection dropped.
 * Aborting `signal` drops the connection, abandoning the handshake.
 */
export function attempt(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Refused> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, {
      signal,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    outgoing.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: 101, headers: response.headers, body: "" });
    });
    outgoing.on("response", (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

/** Advance mocked intervals by `milliseconds` in steps of `step`, letting pongs arrive in between. */
export async function advance(
  context: TestContext,
  milliseconds: number,
  step: number,
): Promise<void> {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += step) {
    context.mock.timers.tick(step);
    await delay(50);
  }
}

/** Wait for a socket to close, if it hasn't. */
export async function closedOf(socket: WebSocket): Promise<void> {
  if (socket.readyState !== WebSocket.CLOSED) await once(socket, "close");
}
