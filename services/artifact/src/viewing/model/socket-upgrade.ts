import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/**
 * A viewer's WebSocket handshake that a viewer host is deciding on. The host's HTTP server has handed
 * over the connection: the handshake completes only when the host's routes admit it and the app
 * accepts it, and any other answer is an ordinary HTTP response that ends the connection.
 */
export interface SocketUpgrade {
  /** The viewer's connection. */
  readonly socket: Duplex;
  /** Bytes the viewer sent after the handshake's headers. */
  readonly head: Buffer;
  /**
   * Stop watching the connection, just before the handshake completes on it. Until then the host
   * reads it, so a viewer that leaves is noticed at once; a client sends nothing before the answer
   * (RFC 6455 section 4.1), so anything it sends ends the connection too.
   */
  handOver(): void;
  /**
   * Keep the open socket, ending it with `end` and a close code when its host closes or app
   * maintenance begins. Returns the function that lets go of it once the socket has closed.
   */
  hold(end: (code: number) => void): () => void;
}

/** A field value token, as RFC 9110 defines it, which every subprotocol name must be. */
const tokenPattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** A Sec-WebSocket-Key: 16 random bytes in base64. */
const keyPattern = /^[+/0-9A-Za-z]{22}==$/;

/** Whether a header lists `token` among its comma-separated values, in any case. */
function lists(header: string | string[] | undefined, token: string): boolean {
  return [header ?? []]
    .flat()
    .some((value) =>
      value.split(",").some((option) => option.trim().toLowerCase() === token),
    );
}

/**
 * Whether a request asks to switch to the WebSocket protocol: a GET whose Connection lists `upgrade`
 * and whose Upgrade lists `websocket`. Other upgrade requests, such as h2c, stay ordinary requests.
 */
export function asksForWebSocket(request: IncomingMessage): boolean {
  return (
    request.method === "GET" &&
    lists(request.headers.connection, "upgrade") &&
    lists(request.headers.upgrade, "websocket")
  );
}

/**
 * The subprotocols a handshake offers, in order, or undefined when the header is malformed: an empty
 * or repeated name, or one that is not a token. A handshake that offers none yields an empty list.
 */
export function offeredProtocols(
  header: string | undefined,
): string[] | undefined {
  if (header === undefined) return [];
  const names = header.split(",").map((name) => name.trim());
  if (!names.every((name) => tokenPattern.test(name))) return undefined;
  return new Set(names).size === names.length ? names : undefined;
}

/**
 * Whether a WebSocket request is a handshake RFC 6455 defines: HTTP/1.1, one upgrade to `websocket`,
 * version 13, a well-formed key, and well-formed subprotocols.
 */
export function validHandshake(request: IncomingMessage): boolean {
  const { headers } = request;
  return (
    request.httpVersion === "1.1" &&
    headers.upgrade?.trim().toLowerCase() === "websocket" &&
    headers["sec-websocket-version"] === "13" &&
    keyPattern.test(headers["sec-websocket-key"] ?? "") &&
    offeredProtocols(headers["sec-websocket-protocol"]) !== undefined
  );
}
