import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { owner } from "../../artifact/test/artifact-fixture.js";
import { issuePass } from "./view-fixture.js";
import {
  appRoutes,
  hostStack,
  notesKey,
  origins,
  send,
  type AppResponders,
} from "./host-stack.js";
import { attempt, openSocket, socketApp } from "./socket-fixture.js";

/** A query with encoded, nested, empty, repeated, and non-ASCII values, as a page builds one. */
const query =
  "room=a%2Fb&next=%2Fdocs%3Fpage%3D2%26tab%3Dx&q=%E2%9C%93&empty=&dup=1&dup=2&plus=a+b";

/** The handshake fields a browser sends from a page on `origin`, for a request on the same origin. */
function samePage(origin: string, cookie?: string): Record<string, string> {
  return {
    host: new URL(origin).host,
    origin,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "websocket",
    "sec-fetch-dest": "websocket",
    ...(cookie ? { cookie } : {}),
  };
}

/** Both hosts over real sockets, with WebSocket apps behind notes and board. */
async function socketStack(
  context: TestContext,
  responders: AppResponders = {},
) {
  const notes = socketApp({
    protocols: ["chat.v2"],
    headers: [
      "Set-Cookie: notes_socket=1; Path=/; HttpOnly",
      "Connection: x-app-hop",
      "X-App-Hop: 1",
      "X-App-End: kept",
    ],
    greeting: [
      { binary: false, data: Buffer.from("hello from notes") },
      { binary: true, data: Buffer.from([1, 2, 3]) },
    ],
  });
  const board = socketApp();
  const stack = await hostStack(context, {
    sockets: { notes: notes.server, board: board.server },
    ...responders,
  });
  /** A browser session for the owner, as a view link starts one. */
  async function session(): Promise<string> {
    const view = await stack.access.grant(owner, { slug: "notes" });
    const code = new URL(view.url).searchParams.get("code")!;
    const redeemed = await stack.access.redeem(code);
    return `everything-artifact-session=${redeemed!.sessionToken}`;
  }
  const urls = {
    artifact: `ws://127.0.0.1:${stack.ports.artifact}`,
    publicApps: `ws://127.0.0.1:${stack.ports.publicApps}`,
  };
  return { ...stack, notes, board, session, urls };
}

test("a private app's page opens a WebSocket with its owner's session: path, fields, subprotocol, text and binary both ways, pings, and close", async (context) => {
  const { urls, notes, notesApp, session } = await socketStack(context);
  const cookie = `${await session()}; notes_session=private-notes-state; everything-teammate-pass=everything_view_not-for-the-app`;
  const arrived = notes.next();
  const viewer = await openSocket(
    context,
    `${urls.artifact}/notes/socket?${query}`,
    {
      ...samePage(origins.artifact, cookie),
      authorization: "Bearer the-apps-own-token",
    },
    ["chat.v1", "chat.v2"],
  );
  const app = await arrived;
  // The app gets the request as it would over HTTP: no slug, the query untouched.
  assert.equal(app.request.url, `/socket?${query}`);
  const fields = app.request.headers;
  assert.equal(fields.cookie, "notes_session=private-notes-state");
  assert.equal(fields.authorization, "Bearer the-apps-own-token");
  assert.equal(fields.origin, origins.artifact);
  assert.equal(fields["x-forwarded-prefix"], "/notes");
  assert.equal(fields["x-forwarded-host"], "localhost:8081");
  assert.equal(fields["x-forwarded-proto"], "http");
  assert.equal(fields["sec-websocket-protocol"], "chat.v1,chat.v2");
  assert.equal(fields["sec-websocket-extensions"], undefined);
  assert.equal(fields.host, `127.0.0.1:${notesApp.port}`);
  // The viewer gets the app's choice of subprotocol and its end-to-end fields, but no compression.
  assert.equal(viewer.socket.protocol, "chat.v2");
  assert.equal(
    viewer.headers["set-cookie"]?.[0],
    "notes_socket=1; Path=/; HttpOnly",
  );
  assert.equal(viewer.headers["x-app-end"], "kept");
  assert.equal(viewer.headers["x-app-hop"], undefined);
  assert.equal(viewer.headers["sec-websocket-extensions"], undefined);
  // The app speaks first, then echoes; text stays text and binary stays binary.
  viewer.socket.send("text from the viewer");
  viewer.socket.send(Buffer.from([9, 8, 7]), { binary: true });
  const received = await viewer.inbox.receive(4);
  assert.deepEqual(
    received.map(({ binary, data }) => [binary, [...data]]),
    [
      [false, [...Buffer.from("hello from notes")]],
      [true, [1, 2, 3]],
      [false, [...Buffer.from("text from the viewer")]],
      [true, [9, 8, 7]],
    ],
  );
  assert.deepEqual(
    app.inbox.messages.map(({ binary }) => binary),
    [false, true],
  );
  // Each side's pings are answered.
  const viewerPong = new Promise((resolve) =>
    viewer.socket.once("pong", resolve),
  );
  viewer.socket.ping();
  await viewerPong;
  const appPong = new Promise((resolve) => app.socket.once("pong", resolve));
  app.socket.ping();
  await appPong;
  // A close from the viewer reaches the app with its code and reason, and both sides end.
  viewer.socket.close(4000, "viewer done");
  assert.deepEqual(await app.inbox.closed, {
    code: 4000,
    reason: "viewer done",
  });
  assert.equal((await viewer.inbox.closed).code, 4000);
});

test("a public app's page opens a WebSocket from any origin on the public apps host, without the platform's credentials, and the app's close follows its last message", async (context) => {
  const { urls, board } = await socketStack(context);
  const arrived = board.next();
  const viewer = await openSocket(context, `${urls.publicApps}/board/live/`, {
    host: new URL(origins.publicApps).host,
    origin: "https://pages.example",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "websocket",
    "sec-fetch-dest": "websocket",
    cookie:
      "everything-artifact-session=not-for-apps; everything-teammate-pass=everything_view_x; board_session=public-visitor-1",
    authorization: "Bearer everything_view_not-for-the-app",
    "x-api-key": "everything_app_key_not-for-the-app",
  });
  const app = await arrived;
  assert.equal(app.request.url, "/live/");
  assert.equal(app.request.headers.cookie, "board_session=public-visitor-1");
  for (const name of ["authorization", "x-api-key"])
    assert.equal(app.request.headers[name], undefined, name);
  assert.equal(app.request.headers["x-forwarded-prefix"], "/board");
  assert.equal(app.request.headers["x-forwarded-host"], "127.0.0.1:8082");
  viewer.socket.send("close-please");
  assert.deepEqual(await viewer.inbox.closed, {
    code: 4001,
    reason: "app done",
  });
  assert.deepEqual(viewer.inbox.texts(), ["last words"]);
});

test("API keys and teammate passes open private apps' sockets as they open its pages; a key alone decides", async (context) => {
  const { urls, notes, notesApp, passes, session } = await socketStack(context);
  const host = { host: "localhost:8081" };
  const arrived = notes.next();
  const keyed = await openSocket(context, `${urls.artifact}/notes/hook`, {
    ...host,
    "x-api-key": notesKey,
  });
  assert.equal((await arrived).request.headers["x-api-key"], undefined);
  keyed.socket.terminate();
  // A wrong key is refused even beside a valid session, as for HTTP.
  const before = notesApp.upgrades.length;
  const wrongKey = await attempt(
    `http://127.0.0.1:${new URL(urls.artifact).port}/notes/hook`,
    {
      ...samePage(origins.artifact, await session()),
      "x-api-key": "everything_app_key_wrong",
    },
  );
  assert.equal(wrongKey.status, 401);
  assert.equal(JSON.parse(wrongKey.body).code, "INVALID_API_KEY");
  // A teammate's pass opens its own app's socket, and a pass for another app opens nothing.
  const pass = await issuePass(passes, owner, "notes");
  const passed = await openSocket(context, `${urls.artifact}/notes/socket`, {
    ...host,
    authorization: `Bearer ${pass.token}`,
  });
  passed.socket.terminate();
  const other = await issuePass(passes, owner, "drafts");
  const otherApp = await attempt(
    `http://127.0.0.1:${new URL(urls.artifact).port}/notes/socket`,
    {
      ...host,
      authorization: `Bearer ${other.token}`,
    },
  );
  assert.equal(otherApp.status, 404);
  assert.equal(notesApp.upgrades.length, before + 1);
});

test("handshakes the hosts refuse never reach an app, never redirect, and end their connection", async (context) => {
  const stack = await socketStack(context);
  const { ports, notesApp, boardApp, touches, artifacts } = stack;
  const artifactUrl = `http://127.0.0.1:${ports.artifact}`;
  const publicUrl = `http://127.0.0.1:${ports.publicApps}`;
  const cookie = await stack.session();
  const page = samePage(origins.artifact, cookie);
  const notes = [...artifacts.records.values()].find(
    ({ slug }) => slug === "notes",
  )!;
  const cases: [string, string, Record<string, string>, number][] = [
    // Another site's page, a sibling origin of the same site, or an older browser's other origin.
    [
      "cross-site page",
      `${artifactUrl}/notes/s`,
      {
        ...page,
        "sec-fetch-site": "cross-site",
        origin: "https://elsewhere.example",
      },
      403,
    ],
    [
      "same-site sibling",
      `${artifactUrl}/notes/s`,
      { ...page, "sec-fetch-site": "same-site", origin: origins.publicApps },
      403,
    ],
    [
      "older browser, other origin",
      `${artifactUrl}/notes/s`,
      { host: "localhost:8081", cookie, origin: origins.publicApps },
      403,
    ],
    [
      "signed out, asking for a page",
      `${artifactUrl}/notes/s`,
      { host: "localhost:8081", accept: "text/html" },
      401,
    ],
    [
      "another hostname",
      `${artifactUrl}/notes/s`,
      { ...page, host: "127.0.0.1:8082" },
      421,
    ],
    ["public app on the private host", `${artifactUrl}/board/s`, page, 421],
    [
      "private app on the public host",
      `${publicUrl}/notes/s`,
      { host: "127.0.0.1:8082" },
      404,
    ],
    ["private static app", `${artifactUrl}/drafts/s`, page, 404],
    [
      "public static app",
      `${publicUrl}/guide/s`,
      { host: "127.0.0.1:8082" },
      404,
    ],
    ["view link", `${artifactUrl}/_access?code=unused`, page, 404],
    [
      "teammate link",
      `${artifactUrl}/_teammate-access?token=everything_view_x`,
      page,
      404,
    ],
    ["host root", `${artifactUrl}/`, page, 404],
    ["app without a trailing slash", `${artifactUrl}/notes`, page, 404],
    [
      "old protocol version",
      `${artifactUrl}/notes/s`,
      { ...page, "sec-websocket-version": "8" },
      400,
    ],
    [
      "malformed key",
      `${artifactUrl}/notes/s`,
      { ...page, "sec-websocket-key": "short" },
      400,
    ],
    [
      "malformed subprotocols",
      `${artifactUrl}/notes/s`,
      { ...page, "sec-websocket-protocol": "chat v1, chat v1" },
      400,
    ],
  ];
  for (const [name, url, headers, status] of cases) {
    const answer = await attempt(url, headers);
    assert.equal(answer.status, status, name);
    assert.equal(answer.headers.location, undefined, name);
    assert.equal(answer.headers.connection, "close", name);
    assert.equal(answer.headers["cache-control"], "no-store", name);
  }
  assert.equal(
    (
      await attempt(`${artifactUrl}/notes/s`, {
        ...page,
        "sec-websocket-version": "8",
      })
    ).headers["sec-websocket-version"],
    "13",
  );
  // A stopped app's socket explains itself as its pages do.
  stack.artifacts.records.set(notes.id, { ...notes, running: false });
  assert.equal((await attempt(`${artifactUrl}/notes/s`, page)).status, 503);
  assert.deepEqual(
    [notesApp.upgrades.length, boardApp.upgrades.length],
    [0, 0],
  );
  // The view link was never redeemed, and no pass was looked up for the reserved routes.
  assert.equal(touches.viewLinks, 0);
});

test("an app that refuses a socket or can't be reached gets the viewer an HTTP answer; other upgrades stay ordinary requests", async (context) => {
  const { ports, boardApp, notesApp } = await socketStack(context, {
    sockets: {},
  });
  const artifactUrl = `http://127.0.0.1:${ports.artifact}`;
  const keyed = { host: "localhost:8081", "x-api-key": notesKey };
  // notes has no WebSocket server here: its own 404 reaches the viewer as the host's page.
  const refused = await attempt(`${artifactUrl}/notes/socket`, keyed);
  assert.equal(refused.status, 404);
  assert.match(refused.body, /didn't accept the connection/);
  assert.equal(notesApp.upgrades.length, 1);
  // An h2c upgrade is an ordinary request: forwarded without its upgrade fields, answered by HTTP.
  const h2c = await send(`${artifactUrl}/notes/page`, {
    ...keyed,
    connection: "Upgrade, HTTP2-Settings",
    upgrade: "h2c",
    "http2-settings": "AAMAAABkAAQAoAAAAAIAAAAA",
  });
  assert.deepEqual([h2c.status, h2c.body], [200, "private notes"]);
  assert.equal(notesApp.received.at(-1)!.headers.upgrade, undefined);
  assert.equal(notesApp.upgrades.length, 1);
  // An app that isn't listening is unreachable.
  await boardApp.close();
  const unreachable = await attempt(
    `http://127.0.0.1:${ports.publicApps}/board/socket`,
    {
      host: "127.0.0.1:8082",
    },
  );
  assert.equal(unreachable.status, 502);
  assert.match(unreachable.body, /isn't responding/);
});

test("ordinary requests on both hosts are unchanged beside sockets", async (context) => {
  const { ports, urls } = await socketStack(context);
  for (const route of appRoutes(ports)) {
    const answer = await send(`${route.url}/`, route.headers);
    assert.equal(answer.status, 200, route.app);
  }
  const viewer = await openSocket(context, `${urls.publicApps}/board/`, {
    host: "127.0.0.1:8082",
  });
  const answer = await send(`http://127.0.0.1:${ports.publicApps}/board/`, {
    host: "127.0.0.1:8082",
  });
  assert.deepEqual([answer.status, answer.body], [200, "public board"]);
  viewer.socket.close(1000);
});
