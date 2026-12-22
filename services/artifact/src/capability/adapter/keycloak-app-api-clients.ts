import type { AccessTokenSource } from "@everything/security/client-credentials";
import {
  everythingAppClaims,
  everythingAppClientId,
  everythingAppClientPrefix,
  everythingAppIdOf,
  everythingAppScope,
} from "@everything/artifact-contracts/everything-api";
import {
  AppApiClientChangedError,
  AppApiClientConflictError,
  AppApiNotReadyError,
  AppApiProviderRefusedError,
} from "../error/app-api-client-errors.js";
import type {
  AppApiClient,
  AppApiClients,
  ScopedAppApiClient,
  ScopedAppApiClientRequest,
} from "../interface/app-api-clients.js";
import {
  appApiScopeMapper,
  scopedClientDefaultScopes,
} from "./keycloak-app-api-scope.js";
import {
  sameProtocolMappers,
  type ProtocolMapperDefinition,
} from "./keycloak-protocol-mappers.js";

/** Endpoints and audience supplied by the composition root. */
export interface AppClientSettings {
  /** Realm Admin REST API URL, ending in `/admin/realms/<realm>`. */
  readonly adminUrl: string;
  /** Audience of mapped clients' tokens: the Everything API's. */
  readonly audience: string;
}

/** Fields used to verify that an existing client belongs to this provisioner and app. */
interface StoredClient {
  readonly id: string;
  readonly clientId: string;
  readonly enabled?: boolean;
  readonly protocol?: string;
  readonly publicClient?: boolean;
  readonly clientAuthenticatorType?: string;
  readonly serviceAccountsEnabled?: boolean;
  readonly attributes?: Readonly<Record<string, string>>;
}

/** A client scope, or a client's link to one, as Keycloak lists it. */
interface StoredScope {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly protocol?: unknown;
  readonly protocolMappers?: unknown;
}

/** Client attributes a scoped client must have exactly, besides its app and owner markers. */
const scopedAttributes = {
  "access.token.lifespan": "300",
  "client_credentials.use_refresh_token": "false",
  "standard.token.exchange.enabled": "false",
  "oauth2.device.authorization.grant.enabled": "false",
  "oidc.ciba.grant.enabled": "false",
} as const;

/**
 * Provision confidential clients using only the artifact service's management credential, which
 * Keycloak 26.8.2 lets manage clients but not write protocol mappers. Clients created before then
 * carry mappers of their own and are only repaired; every new client is a scoped one.
 */
export class KeycloakAppApiClients implements AppApiClients {
  // ===========================================
  // Construction
  // ===========================================

  /** Inject the management token source and HTTP transport; app credentials never receive admin roles. */
  constructor(
    private readonly tokens: AccessTokenSource,
    private readonly settings: AppClientSettings,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // ===========================================
  // Mapped clients
  // ===========================================

  /** A signed mapped token may outlive its client. Match the current client and account read-only. */
  async matchesMapped(
    appId: string,
    ownerId: string,
    subject: string,
  ): Promise<boolean> {
    const clientId = everythingAppClientId(appId);
    const client = await this.find(clientId);
    if (
      client?.enabled !== true ||
      client.protocol !== "openid-connect" ||
      client.publicClient !== false ||
      client.clientAuthenticatorType !== "client-secret" ||
      client.serviceAccountsEnabled !== true
    )
      return false;
    try {
      this.requireOwned(client, appId, ownerId);
      await this.requireMappers(client.id, this.mappers(appId, ownerId));
      const account = await this.serviceAccount(client.id);
      return (
        account?.enabled === true &&
        account.id === subject &&
        account.username === `service-account-${clientId}`
      );
    } catch (error) {
      // A replaced or removed client is no longer authorized. Provider outages still propagate.
      if (
        error instanceof AppApiClientChangedError ||
        error instanceof AppApiClientConflictError ||
        (error instanceof AppApiProviderRefusedError &&
          error.providerStatus === 404)
      )
        return false;
      throw error;
    }
  }

  /** Repair only our own client, retaining its secret across deployments and service restarts. */
  async repairMapped(
    appId: string,
    ownerId: string,
  ): Promise<AppApiClient | undefined> {
    if (!ownerId.trim()) throw new Error("An app client requires an owner");
    const clientId = everythingAppClientId(appId);
    const client = await this.find(clientId);
    if (!client) return undefined;
    this.requireOwned(client, appId, ownerId);
    const mappers = this.mappers(appId, ownerId);
    await this.requireMappers(client.id, mappers);
    // The update leaves out the mappers, which already match: Keycloak keeps a client's mappers when
    // an update omits them, and since 26.8.2 lets only realm administrators change them.
    await this.request(`/${encodeURIComponent(client.id)}`, {
      method: "PUT",
      body: JSON.stringify(this.clientSettings(appId, ownerId)),
    });
    await this.requireMappers(client.id, mappers);
    return { clientId, clientSecret: await this.secret(client.id) };
  }

  /** Delete only a client carrying this app's provisioning marker; absence is idempotent. */
  async removeMapped(appId: string): Promise<void> {
    const client = await this.find(everythingAppClientId(appId));
    if (!client) return;
    this.requireOwned(client, appId);
    await this.request(
      `/${encodeURIComponent(client.id)}`,
      { method: "DELETE" },
      [404],
    );
  }

  // ===========================================
  // Scoped clients
  // ===========================================

  /**
   * Check the realm's one app API client scope adds only the API audience: no other mapper or role,
   * and never given to every client of the realm by default. Anyone who may manage clients can edit
   * a client scope, so this is read again before every scoped client is set up.
   */
  async requireAppApiScope(): Promise<void> {
    await this.appApiScope();
  }

  /**
   * Create the client under its reserved ID unless it exists, then check it is exactly this app's,
   * repair its settings without mappers, link the app API scope, and read back its scopes. Only then
   * read its service account, which Keycloak creates when missing, and its secret.
   */
  async provisionScoped({
    appId,
    ownerId,
    keycloakId,
    subject,
  }: ScopedAppApiClientRequest): Promise<ScopedAppApiClient> {
    if (!ownerId.trim()) throw new Error("An app client requires an owner");
    const clientId = everythingAppClientId(appId);
    const scope = await this.appApiScope();
    let client = await this.byId(keycloakId);
    if (!client) {
      // A lost answer or a retry finds the client by its reserved ID above. 409 also means another
      // client has this app's client ID, which is never adopted: the read below finds nothing.
      await this.request(
        "",
        {
          method: "POST",
          body: JSON.stringify({
            id: keycloakId,
            ...this.scopedSettings(appId, ownerId),
            defaultClientScopes: ["basic"],
            optionalClientScopes: [],
          }),
        },
        [409],
      );
      client = await this.byId(keycloakId);
    }
    if (!client) throw new AppApiClientConflictError();
    this.requireScopedIdentity(client, keycloakId, appId, ownerId);
    const path = `/${encodeURIComponent(keycloakId)}`;
    await this.request(path, {
      method: "PUT",
      body: JSON.stringify(this.scopedSettings(appId, ownerId)),
    });
    if (!(await this.scopeNames(keycloakId, "default")).has(everythingAppScope))
      await this.request(
        `${path}/default-client-scopes/${encodeURIComponent(scope)}`,
        { method: "PUT" },
      );
    const stored = await this.byId(keycloakId);
    if (!stored) throw new AppApiClientChangedError();
    this.requireScopedIdentity(stored, keycloakId, appId, ownerId);
    this.requireScopedSettings(stored);
    await this.requireScopedScopes(keycloakId, scope);
    const account = await this.serviceAccount(keycloakId);
    if (
      typeof account?.id !== "string" ||
      !account.id ||
      account.username !== `service-account-${clientId}` ||
      (subject !== null && account.id !== subject)
    )
      throw new AppApiClientChangedError();
    return {
      clientId,
      clientSecret: await this.secret(keycloakId),
      subject: account.id,
    };
  }

  /** Delete the client by its reserved ID, only while it still has this app's client ID. */
  async removeScoped(appId: string, keycloakId: string): Promise<void> {
    const client = await this.byId(keycloakId);
    if (!client) return;
    if (client.clientId !== everythingAppClientId(appId))
      throw new AppApiClientChangedError();
    await this.request(
      `/${encodeURIComponent(keycloakId)}`,
      { method: "DELETE" },
      [404],
    );
  }

  /**
   * List the realm's clients with the shape of a scoped app client, an app client ID and no mappers of
   * their own, by Keycloak ID and client ID. Reads at most 50 pages of 100 clients, and refuses rather
   * than guess past that.
   */
  async scopedClients(): Promise<{ id: string; clientId: string }[]> {
    const pageSize = 100;
    const found: { id: string; clientId: string }[] = [];
    for (let page = 0; page < 50; page++) {
      const clients = (await (
        await this.request(
          `?${new URLSearchParams({
            clientId: everythingAppClientPrefix,
            search: "true",
            first: String(page * pageSize),
            max: String(pageSize),
          })}`,
        )
      ).json()) as unknown;
      if (!Array.isArray(clients))
        throw new Error("The identity provider returned invalid clients");
      for (const client of clients as Record<string, unknown>[]) {
        const mappers = client?.protocolMappers;
        if (
          everythingAppIdOf(client?.clientId) &&
          (mappers === undefined || isEmptyList(mappers))
        ) {
          if (typeof client.id !== "string" || !client.id)
            throw new Error("The identity provider returned invalid clients");
          found.push({ id: client.id, clientId: client.clientId as string });
        }
      }
      if (clients.length < pageSize) return found;
    }
    throw new Error("The identity provider listed too many app clients");
  }

  // ===========================================
  // Keycloak boundary
  // ===========================================

  /** Look up the account that owns a client's backend credentials, never its secret. */
  private async serviceAccount(id: string) {
    return (await (
      await this.request(`/${encodeURIComponent(id)}/service-account-user`)
    ).json()) as { id?: unknown; username?: unknown; enabled?: unknown } | null;
  }

  /** Find an exact client ID; never adopt a partial match returned by the admin search endpoint. */
  private async find(clientId: string): Promise<StoredClient | undefined> {
    const response = await this.request(
      `?${new URLSearchParams({ clientId, search: "false" })}`,
    );
    const clients = (await response.json()) as StoredClient[];
    if (!Array.isArray(clients))
      throw new Error("The identity provider returned invalid clients");
    return clients.find((client) => client.clientId === clientId);
  }

  /** Read a client by Keycloak's internal ID; undefined when there is none. */
  private async byId(id: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.request(
      `/${encodeURIComponent(id)}`,
      {},
      [404],
    );
    if (response.status === 404) return undefined;
    const client = (await response.json()) as unknown;
    if (typeof client !== "object" || client === null || Array.isArray(client))
      throw new Error("The identity provider returned an invalid client");
    return client as Record<string, unknown>;
  }

  /** Read a client's secret, which is never logged or returned in errors. */
  private async secret(id: string): Promise<string> {
    const secret = (await (
      await this.request(`/${encodeURIComponent(id)}/client-secret`)
    ).json()) as { value?: unknown };
    if (typeof secret.value !== "string" || !secret.value)
      throw new Error("The identity provider returned no app client secret");
    return secret.value;
  }

  /** Refuse name collisions and attempts to change a client's owner. */
  private requireOwned(
    client: StoredClient,
    appId: string,
    ownerId?: string,
  ): void {
    if (
      !client.id ||
      client.attributes?.[everythingAppClaims.app] !== appId ||
      !client.attributes?.[everythingAppClaims.owner] ||
      (ownerId !== undefined &&
        client.attributes[everythingAppClaims.owner] !== ownerId)
    )
      throw new AppApiClientConflictError();
  }

  /**
   * Refuse a client whose mappers do not mean exactly this app's audience and signed app and owner
   * claims, before changing it or releasing its secret. Read with the client's own representation.
   */
  private async requireMappers(
    id: string,
    expected: readonly ProtocolMapperDefinition[],
  ): Promise<void> {
    const client = (await (
      await this.request(`/${encodeURIComponent(id)}`)
    ).json()) as { protocolMappers?: unknown } | null;
    if (!sameProtocolMappers(client?.protocolMappers, expected))
      throw new AppApiClientChangedError();
  }

  /**
   * The ID of the realm's one app API client scope, after checking it adds only the API audience: no
   * other mapper or role, and never given to every client of the realm by default.
   */
  private async appApiScope(): Promise<string> {
    const scopes = await this.scopeList("/client-scopes");
    const matches = scopes.filter((scope) => scope.name === everythingAppScope);
    const scope = matches[0];
    if (
      matches.length !== 1 ||
      typeof scope?.id !== "string" ||
      !scope.id ||
      scope.protocol !== "openid-connect" ||
      !sameProtocolMappers(scope.protocolMappers, [appApiScopeMapper])
    )
      throw new AppApiNotReadyError("scope");
    const roles = (await (
      await this.request(
        `/client-scopes/${encodeURIComponent(scope.id)}/scope-mappings`,
        {},
        [],
        "realm",
      )
    ).json()) as Record<string, unknown> | null;
    const realmDefaults = [
      ...(await this.scopeList("/default-default-client-scopes")),
      ...(await this.scopeList("/default-optional-client-scopes")),
    ];
    if (
      !noRoles(roles) ||
      realmDefaults.some((realmDefault) => realmDefault.id === scope.id)
    )
      throw new AppApiNotReadyError("scope");
    return scope.id;
  }

  /** The client's identity: its reserved ID, this app's client ID and markers, and no mappers. */
  private requireScopedIdentity(
    client: Record<string, unknown>,
    keycloakId: string,
    appId: string,
    ownerId: string,
  ): void {
    const attributes = (client.attributes ?? {}) as Record<string, unknown>;
    const mappers = client.protocolMappers;
    if (
      client.id !== keycloakId ||
      client.clientId !== everythingAppClientId(appId) ||
      attributes[everythingAppClaims.app] !== appId ||
      attributes[everythingAppClaims.owner] !== ownerId ||
      (mappers !== undefined && !(Array.isArray(mappers) && !mappers.length))
    )
      throw new AppApiClientChangedError();
  }

  /** A confidential client with only a service account, no other flow, no role scope, and short tokens. */
  private requireScopedSettings(client: Record<string, unknown>): void {
    const attributes = (client.attributes ?? {}) as Record<string, unknown>;
    const expected: Record<string, unknown> = {
      enabled: true,
      protocol: "openid-connect",
      publicClient: false,
      bearerOnly: false,
      consentRequired: false,
      clientAuthenticatorType: "client-secret",
      serviceAccountsEnabled: true,
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      fullScopeAllowed: false,
    };
    if (
      Object.entries(expected).some(([key, value]) => client[key] !== value) ||
      !isEmptyList(client.redirectUris) ||
      !isEmptyList(client.webOrigins) ||
      Object.entries(scopedAttributes).some(
        ([key, value]) => attributes[key] !== value,
      )
    )
      throw new AppApiClientChangedError();
  }

  /** Exactly the scoped client's default scopes, the app API scope among them, none optional, no roles. */
  private async requireScopedScopes(id: string, scope: string): Promise<void> {
    const defaults = await this.scopeList(
      `/clients/${encodeURIComponent(id)}/default-client-scopes`,
    );
    const optional = await this.scopeList(
      `/clients/${encodeURIComponent(id)}/optional-client-scopes`,
    );
    const roles = (await (
      await this.request(`/${encodeURIComponent(id)}/scope-mappings`)
    ).json()) as Record<string, unknown> | null;
    const names = defaults.map((linked) => linked.name);
    if (
      names.length !== scopedClientDefaultScopes.length ||
      !scopedClientDefaultScopes.every((name) => names.includes(name)) ||
      !defaults.some(
        (linked) => linked.name === everythingAppScope && linked.id === scope,
      ) ||
      optional.length ||
      !noRoles(roles)
    )
      throw new AppApiClientChangedError();
  }

  /** The names of a client's `default` or `optional` client scopes. */
  private async scopeNames(
    id: string,
    kind: "default" | "optional",
  ): Promise<Set<unknown>> {
    return new Set(
      (
        await this.scopeList(
          `/clients/${encodeURIComponent(id)}/${kind}-client-scopes`,
        )
      ).map((linked) => linked.name),
    );
  }

  /** Read a list of client scopes from a realm path. */
  private async scopeList(path: string): Promise<StoredScope[]> {
    const scopes = (await (
      await this.request(path, {}, [], "realm")
    ).json()) as unknown;
    if (
      !Array.isArray(scopes) ||
      scopes.some((scope) => typeof scope !== "object" || scope === null)
    )
      throw new Error("The identity provider returned invalid client scopes");
    return scopes as StoredScope[];
  }

  /** Everything about a scoped client but its scopes, which are linked one by one, and no mappers. */
  private scopedSettings(
    appId: string,
    ownerId: string,
  ): Record<string, unknown> {
    return {
      clientId: everythingAppClientId(appId),
      name: `Everything app ${appId}`,
      enabled: true,
      protocol: "openid-connect",
      publicClient: false,
      bearerOnly: false,
      consentRequired: false,
      clientAuthenticatorType: "client-secret",
      serviceAccountsEnabled: true,
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      fullScopeAllowed: false,
      redirectUris: [],
      webOrigins: [],
      attributes: {
        [everythingAppClaims.app]: appId,
        [everythingAppClaims.owner]: ownerId,
        ...scopedAttributes,
      },
    };
  }

  /** Everything about a mapped client except its mappers. */
  private clientSettings(
    appId: string,
    ownerId: string,
  ): Record<string, unknown> {
    return {
      clientId: everythingAppClientId(appId),
      name: `Everything app ${appId}`,
      enabled: true,
      protocol: "openid-connect",
      publicClient: false,
      clientAuthenticatorType: "client-secret",
      serviceAccountsEnabled: true,
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      fullScopeAllowed: false,
      redirectUris: [],
      webOrigins: [],
      defaultClientScopes: ["basic"],
      optionalClientScopes: [],
      attributes: {
        [everythingAppClaims.app]: appId,
        [everythingAppClaims.owner]: ownerId,
        "access.token.lifespan": "300",
        "client_credentials.use_refresh_token": "false",
      },
    };
  }

  /** A mapped client's mappers: the Everything API audience, and the app and owner claims it signs. */
  private mappers(appId: string, ownerId: string): ProtocolMapperDefinition[] {
    return [
      {
        name: "Everything API audience",
        protocol: "openid-connect",
        protocolMapper: "oidc-audience-mapper",
        config: {
          "included.custom.audience": this.settings.audience,
          "access.token.claim": "true",
          "id.token.claim": "false",
        },
      },
      ...Object.entries({
        [everythingAppClaims.app]: appId,
        [everythingAppClaims.owner]: ownerId,
      }).map(([name, value]) => ({
        name,
        protocol: "openid-connect",
        protocolMapper: "oidc-hardcoded-claim-mapper",
        config: {
          "claim.name": name,
          "claim.value": value,
          "jsonType.label": "String",
          "access.token.claim": "true",
          "id.token.claim": "false",
          "userinfo.token.claim": "false",
        },
      })),
    ];
  }

  /**
   * Bound every request and report only HTTP status, never tokens, credentials, or provider bodies.
   * Paths are under the realm's clients, or under the realm itself.
   */
  private async request(
    path: string,
    init: RequestInit = {},
    accepted: readonly number[] = [],
    base: "clients" | "realm" = "clients",
  ): Promise<Response> {
    const response = await this.fetcher(
      `${this.settings.adminUrl}${base === "clients" ? "/clients" : ""}${path}`,
      {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${await this.tokens.token()}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
      },
    );
    if (!response.ok && !accepted.includes(response.status)) {
      await response.body?.cancel();
      throw new AppApiProviderRefusedError(response.status);
    }
    return response;
  }
}

/** Whether a scope-mappings answer maps no realm or client roles. */
function noRoles(mappings: Record<string, unknown> | null): boolean {
  if (typeof mappings !== "object" || mappings === null) return false;
  const { realmMappings, clientMappings, ...rest } = mappings;
  return (
    !Object.keys(rest).length &&
    (realmMappings === undefined || isEmptyList(realmMappings)) &&
    (clientMappings === undefined ||
      (typeof clientMappings === "object" &&
        clientMappings !== null &&
        !Object.keys(clientMappings).length))
  );
}

/** Whether a value is an empty array. */
function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}
