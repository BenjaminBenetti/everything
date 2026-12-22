import { randomUUID } from "node:crypto";
import { KeycloakAppApiClients } from "../adapter/keycloak-app-api-clients.js";
import { appApiScopeMapper } from "../adapter/keycloak-app-api-scope.js";

/** One request the fixture received, with its JSON body if it had one. */
export interface AdminCall {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

/** A client scope as the fixture's realm stores it. */
interface Scope {
  id: string;
  name: string;
  protocol: string;
  protocolMappers: Record<string, unknown>[];
  roles: Record<string, unknown>;
}

/** A client as the fixture's realm stores it, with its links and service account. */
export interface Client {
  representation: Record<string, unknown>;
  defaults: Set<string>;
  optional: Set<string>;
  account: string;
  /** Whether the service account can still use the client. */
  accountEnabled?: boolean;
  /** The service account's username; Keycloak derives it from the client ID. */
  accountName?: string;
  secret: string;
  roles: Record<string, unknown>;
}

/** Strip the realm's Admin REST API prefix from a request path. */
const prefix = "/auth/admin/realms/everything";

/**
 * Keycloak 26.8.2's realm Admin REST API, as far as the artifact service uses it under the
 * `manage-clients` role, modelled on what the pinned image does:
 * - a client is created under a supplied `id`, and a second one with the same `id` or `clientId` is 409;
 * - any request that sends protocol mappers is 403, as only realm administrators may write them;
 * - a client with a service account gets the built-in `service_account` scope besides those it names;
 * - an update keeps a client's scopes and mappers, and its secret, whatever it sends;
 * - a client search with `search=true` matches client ID prefixes and pages with `first` and `max`.
 */
export class FakeKeycloak {
  readonly calls: AdminCall[] = [];
  readonly scopes: Scope[] = [];
  readonly clients = new Map<string, Client>();
  readonly realmDefaults = new Set<string>();
  readonly realmOptional = new Set<string>();
  /** Failures to inject: a predicate on the next matching call and what to do instead. */
  readonly faults: {
    matches: (call: AdminCall) => boolean;
    effect: "lose-answer" | number;
  }[] = [];

  /** Keycloak's built-in scopes and the installation's app API scope, exactly as it creates it. */
  constructor() {
    for (const name of ["basic", "service_account", "roles", "kc-admin-api"])
      this.addScope(name, []);
    this.addScope("everything-app-api", [
      { id: randomUUID(), ...structuredClone(appApiScopeMapper) },
    ]);
    this.realmDefaults.add(this.scope("basic").id).add(this.scope("roles").id);
  }

  /** Add a client scope to the realm. */
  addScope(name: string, mappers: Record<string, unknown>[]): Scope {
    const scope = {
      id: randomUUID(),
      name,
      protocol: "openid-connect",
      protocolMappers: mappers,
      roles: {},
    };
    this.scopes.push(scope);
    return scope;
  }

  /** The realm's scope with this name. */
  scope(name: string): Scope {
    const scope = this.scopes.find((candidate) => candidate.name === name);
    if (!scope) throw new Error(`no scope ${name}`);
    return scope;
  }

  /** Store a client as some other administrator would, bypassing the provisioner. */
  seed(id: string, representation: Record<string, unknown>): Client {
    const client: Client = {
      representation: { ...representation, id },
      defaults: new Set([
        this.scope("basic").id,
        this.scope("service_account").id,
      ]),
      optional: new Set(),
      account: randomUUID(),
      secret: `secret-${randomUUID()}`,
      roles: {},
    };
    this.clients.set(id, client);
    return client;
  }

  /** The adapter, talking to this fixture with a management token. */
  adapter(): KeycloakAppApiClients {
    return new KeycloakAppApiClients(
      { token: async () => "management-token" },
      {
        adminUrl: `http://keycloak${prefix}`,
        audience: "everything-api",
      },
      this.fetcher,
    );
  }

  /** Calls that change something or read a secret. */
  writes(): string[] {
    return this.calls
      .filter(
        (call) => call.method !== "GET" || call.path.endsWith("/client-secret"),
      )
      .map((call) => `${call.method} ${call.path}`);
  }

  /** Whether any request asked to write protocol mappers. */
  sentMappers(): boolean {
    return this.calls.some(
      (call) => call.body && Object.hasOwn(call.body, "protocolMappers"),
    );
  }

  /** Answer one request as Keycloak would, after any injected fault. */
  private readonly fetcher = (async (input, init) => {
    if (
      new Headers(init?.headers).get("authorization") !==
      "Bearer management-token"
    )
      return new Response(null, { status: 401 });
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.slice(prefix.length) + url.search;
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    const call: AdminCall = { method, path, ...(body ? { body } : {}) };
    this.calls.push(call);
    const fault = this.faults.findIndex((candidate) => candidate.matches(call));
    if (fault >= 0) {
      const [{ effect }] = this.faults.splice(fault, 1) as [
        (typeof this.faults)[number],
      ];
      if (effect !== "lose-answer")
        return new Response(null, { status: effect });
      this.answer(call);
      throw new TypeError("fetch failed");
    }
    return this.answer(call);
  }) as typeof fetch;

  /** The Admin REST API contract the adapter relies on. */
  private answer({ method, path, body }: AdminCall): Response {
    if (body && Object.hasOwn(body, "protocolMappers"))
      return new Response(null, { status: 403 });
    const [route, query] = path.split("?") as [string, string | undefined];
    const parts = route.split("/").filter(Boolean);
    const list = (ids: Iterable<string>) =>
      Response.json(
        [...ids].map((id) => {
          const scope = this.scopes.find((candidate) => candidate.id === id);
          return { id, name: scope?.name };
        }),
      );
    if (parts[0] === "client-scopes" && parts.length === 1 && method === "GET")
      return Response.json(
        this.scopes.map(({ roles: _roles, ...scope }) =>
          structuredClone(scope),
        ),
      );
    if (parts[0] === "client-scopes" && parts[2] === "scope-mappings")
      return Response.json(
        this.scopes.find((scope) => scope.id === parts[1])?.roles ?? {},
      );
    if (parts[0] === "default-default-client-scopes")
      return list(this.realmDefaults);
    if (parts[0] === "default-optional-client-scopes")
      return list(this.realmOptional);
    if (parts[0] !== "clients") throw new Error(`Unexpected ${method} ${path}`);
    if (parts.length === 1 && method === "GET") {
      const search = new URLSearchParams(query);
      const clientId = search.get("clientId") ?? "";
      const all = [...this.clients.values()]
        .map((client) => structuredClone(client.representation))
        .filter((client) =>
          search.get("search") === "true"
            ? String(client.clientId).startsWith(clientId)
            : client.clientId === clientId,
        );
      const first = Number(search.get("first") ?? "0");
      const max = Number(search.get("max") ?? "100");
      return Response.json(all.slice(first, first + max));
    }
    if (parts.length === 1 && method === "POST") {
      const { defaultClientScopes, optionalClientScopes, ...representation } =
        body!;
      const id = String(representation.id ?? randomUUID());
      if (
        this.clients.has(id) ||
        [...this.clients.values()].some(
          (client) =>
            client.representation.clientId === representation.clientId,
        )
      )
        return new Response(null, { status: 409 });
      const client = this.seed(id, representation);
      client.defaults = new Set(
        [
          ...((defaultClientScopes as string[] | undefined) ?? []),
          ...(representation.serviceAccountsEnabled ? ["service_account"] : []),
        ].map((name) => this.scope(name).id),
      );
      client.optional = new Set(
        ((optionalClientScopes as string[] | undefined) ?? []).map(
          (name) => this.scope(name).id,
        ),
      );
      return new Response(null, { status: 201 });
    }
    const client = this.clients.get(parts[1]!);
    if (!client) return new Response(null, { status: 404 });
    const resource = parts.slice(2).join("/");
    if (resource === "" && method === "GET")
      return Response.json(structuredClone(client.representation));
    if (resource === "" && method === "PUT") {
      const {
        defaultClientScopes: _defaults,
        optionalClientScopes: _optional,
        ...representation
      } = body!;
      client.representation = {
        ...client.representation,
        ...representation,
        attributes: {
          ...(client.representation.attributes as object),
          ...(representation.attributes as object),
        },
        id: parts[1],
      };
      return new Response(null, { status: 204 });
    }
    if (resource === "" && method === "DELETE") {
      this.clients.delete(parts[1]!);
      return new Response(null, { status: 204 });
    }
    if (resource === "default-client-scopes" && method === "GET")
      return list(client.defaults);
    if (resource === "optional-client-scopes" && method === "GET")
      return list(client.optional);
    if (parts[2] === "default-client-scopes" && method === "PUT") {
      if (!this.scopes.some((scope) => scope.id === parts[3]))
        return new Response(null, { status: 404 });
      client.defaults.add(parts[3]!);
      return new Response(null, { status: 204 });
    }
    if (resource === "scope-mappings") return Response.json(client.roles);
    if (resource === "service-account-user")
      return Response.json({
        id: client.account,
        enabled: client.accountEnabled ?? true,
        username:
          client.accountName ??
          `service-account-${String(client.representation.clientId)}`,
      });
    if (resource === "client-secret")
      return Response.json({ type: "secret", value: client.secret });
    throw new Error(`Unexpected ${method} ${path}`);
  }
}
