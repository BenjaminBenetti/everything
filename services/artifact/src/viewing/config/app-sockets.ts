/**
 * Largest WebSocket message, in bytes, relayed in either direction between a viewer and a dynamic app.
 * The relay holds whole messages, so this bounds what one socket can make the host buffer; it is the
 * default message limit of Socket.IO. A larger message closes the socket with 1009.
 */
export const appMessageBytes = 1024 * 1024;

/**
 * Bytes waiting to reach one side of a socket before the host stops reading from the other side, so a
 * slow receiver holds back its sender through TCP instead of filling the host's memory.
 */
export const appSocketHighWater = 1024 * 1024;

/** What is still waiting for a side once the host reads from the other side again. */
export const appSocketLowWater = appSocketHighWater / 2;

/**
 * What each message counts toward the marks besides its bytes: the memory a waiting message holds
 * however small it is, so a flood of tiny or empty messages holds back its sender too.
 */
export const appMessageOverhead = 256;

/**
 * How long one credential lookup for a socket may take. A slower one fails, which refuses the
 * handshake or closes the open socket, so a stalled lookup can't hold app output indefinitely.
 */
export const appSecretReadTimeout = 10_000;

/** How long an app may take to accept a WebSocket handshake before the viewer is told it is unreachable. */
export const appHandshakeTimeout = 10_000;

/**
 * How often the host pings both sides of each socket. A side that has not answered the previous ping
 * is disconnected. The pings also keep an idle socket active for ingress timeouts, such as
 * ingress-nginx's 60-second proxy read timeout.
 */
export const appSocketPingInterval = 30_000;

/**
 * How often an open socket repeats the decision that admitted it, so expired or revoked access, a
 * visibility change, and a stopped or redeployed app end it within this time.
 */
export const appSocketRecheckInterval = 60_000;

/** How long either side may take to answer a closing handshake before its connection is dropped. */
export const appSocketCloseTimeout = 5_000;

/** Most WebSocket connections, being opened or open, that one viewer host keeps at a time. */
export const appSocketLimit = 256;
