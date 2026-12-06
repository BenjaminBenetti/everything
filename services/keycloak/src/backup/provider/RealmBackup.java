package everything.backup;

import com.fasterxml.jackson.databind.*;
import jakarta.ws.rs.*;
import jakarta.ws.rs.core.*;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.stream.Stream;
import org.keycloak.credential.CredentialModel;
import org.keycloak.models.*;
import org.keycloak.representations.idm.*;
import org.keycloak.services.managers.ClientManager;
import org.keycloak.util.JsonSerialization;

/**
 * Keycloak 26.8.2's native storage boundary for local human subjects and Everything app clients.
 * This resource accepts no realm, provider, role, mapper, redirect URI or client secret from a
 * file.
 *
 * <p>An app client is either mapped, created before Keycloak 26.8.2 with exactly its three
 * protocol mappers, or scoped: created since then with no mappers of its own, getting only its
 * audience from the installation's everything-app-api client scope. Only mapped clients are in a
 * snapshot. A scoped client acts for an owner only through the artifact service's record of it,
 * which Settings backup carries as intent, never as this client's identity or secret: a replace
 * deletes the destination's scoped clients, and the artifact service gives the apps new ones. A
 * scoped client is recognized only as exactly what the artifact service creates, at one of the two
 * points it can stop at; any other client refuses the transfer, and is never left out or deleted.
 * Shape alone isn't enough: the backup owner reads the scoped clients with their local IDs from the
 * scoped resource, checks each against the artifact service's own reservation of it, and a replace
 * deletes only the scoped clients the owner's plan names, exactly as recorded.
 */
@jakarta.ws.rs.ext.Provider
@Produces(MediaType.APPLICATION_JSON)
public final class RealmBackup {
  private static final int MAX_BYTES = 4 << 20, MAX_USERS = 512, MAX_CLIENTS = 1024;
  private static final ObjectMapper JSON =
      JsonSerialization.mapper.copy().enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);
  private static final Set<String> STOCK_CLIENTS =
      Set.of(
          "account",
          "account-console",
          "admin-cli",
          "broker",
          "realm-management",
          "security-admin-console",
          "everything-web",
          "everything-artifact-client",
          "everything-app-provisioner");
  private static final Set<String> ACTIONS =
      Set.of(
          "UPDATE_PASSWORD",
          "UPDATE_PROFILE",
          "VERIFY_EMAIL",
          "CONFIGURE_TOTP",
          "VERIFY_PROFILE",
          "TERMS_AND_CONDITIONS");
  private static final Set<String> ATTRIBUTES =
      Set.of("username", "firstName", "lastName", "email", "locale");
  private static final String APP = "everything_app_id", OWNER = "everything_app_owner";
  /** The installation's client scope that adds a scoped app client's only audience. */
  private static final String APP_API_SCOPE = "everything-app-api";
  /**
   * A scoped app client's default client scopes once created: basic, which the artifact service
   * asks for, and service_account, which Keycloak 26.8.2 adds in the same request with the client's
   * service account. Its settings update leaves them unchanged.
   */
  private static final Set<String> CREATED_SCOPES = Set.of("basic", "service_account");

  /** A scoped app client's default client scopes once the artifact service links its API scope. */
  private static final Set<String> LINKED_SCOPES =
      Set.of("basic", "service_account", APP_API_SCOPE);

  /**
   * The client attributes the artifact service gives a scoped app client besides its app and owner
   * markers, exactly as its adapter sends them.
   */
  private static final Map<String, String> SCOPED_ATTRIBUTES =
      Map.of(
          "access.token.lifespan", "300",
          "client_credentials.use_refresh_token", "false",
          "standard.token.exchange.enabled", "false",
          "oauth2.device.authorization.grant.enabled", "false",
          "oidc.ciba.grant.enabled", "false");

  /**
   * The client attributes Keycloak 26.8.2 stores for every scoped app client it creates. Its admin
   * representation also shows realm_client, which it derives and never stores.
   */
  private static final Map<String, String> KEYCLOAK_ATTRIBUTES =
      Map.of(
          "backchannel.logout.session.required", "true",
          "backchannel.logout.revoke.offline.tokens", "false");

  /** Also Keycloak's: when it generated the client's secret, in epoch seconds. */
  private static final String SECRET_CREATED = "client.secret.creation.time";

  /** A service account user's only attributes: its built-in fields, all but its name unset. */
  private static final Set<String> SERVICE_ACCOUNT_ATTRIBUTES =
      Set.of("username", "firstName", "lastName", "email");

  /** The only answer of the capabilities resource: the scoped app client protocol it supports. */
  private static final String CAPABILITIES = "{\"scopedAppClients\":1}";
  private final KeycloakSession session;
  private final RealmModel realm;
  /**
   * The scoped app clients the last current() recognized, by internal ID, which a replace removes
   * once it has read and checked the realm again and found each in the owner's plan.
   */
  private final List<Scoped> scopedClients = new ArrayList<>();

  public RealmBackup(KeycloakSession session) {
    this.session = session;
    this.realm = session.getContext().getRealm();
  }

  public record Verifier(
      String id, String type, Long created, String label, String data, String secret) {}

  public record Person(
      String id,
      String username,
      String email,
      String first,
      String last,
      boolean verified,
      boolean enabled,
      Long created,
      String locale,
      boolean defaultRole,
      List<String> actions,
      List<Verifier> credentials) {}

  public record App(String id, String owner) {}

  public record Snapshot(int format, List<Person> users, List<App> apps) {}

  /**
   * A recognized scoped app client as this installation holds it: its internal ID, app, owner, and
   * which of the two generated shapes it has, `created` or `linked`. Local only, never in a snapshot.
   */
  public record Scoped(String id, String app, String owner, String shape) {}

  /** A scoped app client the backup owner checked against its reservation and plans to remove. */
  public record Planned(String id, String app, String owner) {}

  /** A replace: the incoming snapshot and the owner's plan of local scoped clients to remove. */
  public record Replacement(int format, List<Person> users, List<App> apps, List<Planned> remove) {}

  private static void require(boolean ok) {
    if (!ok) throw new IllegalArgumentException();
  }

  private static boolean uuid(String id) {
    return id != null && id.matches("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}");
  }

  private static void text(String s, int max) {
    require(s == null || (s.length() <= max && s.chars().noneMatch(c -> c < 32)));
  }

  private void authorize(String presented) {
    String token = System.getenv("BACKUP_REALM_TOKEN"), name = System.getenv("EVERYTHING_REALM");
    if ("master".equals(realm.getName())
        || !realm.getName().equals(name)
        || token == null
        || token.length() != 64
        || presented == null
        || !MessageDigest.isEqual(
            ("Bearer " + token).getBytes(StandardCharsets.US_ASCII),
            presented.getBytes(StandardCharsets.US_ASCII))) throw new NotFoundException();
  }

  private Response refuse(Exception failure) {
    for (var frame : failure.getStackTrace())
      if (frame.getClassName().equals(RealmBackup.class.getName())
          && !frame.getMethodName().equals("require")) {
        System.getLogger(RealmBackup.class.getName())
            .log(
                System.Logger.Level.WARNING,
                "Realm transfer refused at " + frame.getMethodName() + ":" + frame.getLineNumber());
        break;
      }
    session.getTransactionManager().setRollbackOnly();
    return Response.status(409)
        .type(MediaType.APPLICATION_JSON_TYPE)
        .entity("{}")
        .header("Cache-Control", "no-store")
        .build();
  }

  /**
   * Which scoped app client protocol this provider supports, so the artifact service gives an app
   * its first scoped client only once Settings backup knows them. A constant: no token, realm data,
   * or action, and only for the configured realm. Ingress never routes this path; inside the cluster
   * it is reached as Keycloak's other realm paths are, through the backup admission proxy when
   * Settings backup is on.
   */
  @GET
  @Path("capabilities")
  public Response capabilities() {
    String name = System.getenv("EVERYTHING_REALM");
    if ("master".equals(realm.getName()) || name == null || !realm.getName().equals(name))
      throw new NotFoundException();
    return Response.ok(CAPABILITIES, MediaType.APPLICATION_JSON_TYPE)
        .header("Cache-Control", "no-store")
        .build();
  }

  private static Response response(Object value) throws Exception {
    byte[] bytes = JSON.writeValueAsBytes(value);
    require(bytes.length <= MAX_BYTES);
    return Response.ok(bytes, MediaType.APPLICATION_JSON_TYPE)
        .header("Cache-Control", "no-store")
        .build();
  }

  @POST
  @Path("snapshot")
  public Response snapshot(@HeaderParam("Authorization") String token) {
    authorize(token);
    try {
      return response(current());
    } catch (Exception e) {
      return refuse(e);
    }
  }

  /**
   * The recognized scoped app clients with their local IDs, sorted, for the backup owner to check
   * against the installation's reservations before any is left out of a snapshot or removed. Fixed:
   * no request body, selector, or other realm; the same token as the transfer verbs.
   */
  @POST
  @Path("scoped")
  public Response scoped(@HeaderParam("Authorization") String token) {
    authorize(token);
    try {
      current();
      List<Scoped> clients = new ArrayList<>(scopedClients);
      clients.sort(java.util.Comparator.comparing(Scoped::id));
      return response(Map.of("clients", clients));
    } catch (Exception e) {
      return refuse(e);
    }
  }

  @POST
  @Path("check")
  public Response check(@HeaderParam("Authorization") String token, InputStream stream) {
    return handle(token, stream, false);
  }

  @POST
  @Path("replace")
  public Response replace(@HeaderParam("Authorization") String token, InputStream stream) {
    return handle(token, stream, true);
  }

  private Response handle(String token, InputStream stream, boolean apply) {
    authorize(token);
    try {
      byte[] bytes = stream.readNBytes(MAX_BYTES + 1);
      require(bytes.length <= MAX_BYTES);
      Snapshot next;
      List<Planned> plan = List.of();
      if (apply) {
        // A replace without a plan removes no scoped client, so it refuses while any exists.
        Replacement r = JSON.readValue(bytes, Replacement.class);
        next = new Snapshot(r.format(), r.users(), r.apps());
        if (r.remove() != null) plan = r.remove();
        require(plan.size() <= MAX_CLIENTS);
      } else next = JSON.readValue(bytes, Snapshot.class);
      Snapshot old = current();
      validate(next);
      checkCollisions(old, next);
      if (apply) replace(old, next, plan);
      return response(Map.of());
    } catch (Exception e) {
      return refuse(e);
    }
  }

  /**
   * Never select the master realm, service accounts, sessions, upstream IdP tokens or role grants.
   */
  private Snapshot current() throws Exception {
    require(
        realm
            .getComponentsStream(realm.getId(), "org.keycloak.storage.UserStorageProvider")
            .findAny()
            .isEmpty());
    List<Person> people = new ArrayList<>();
    for (int offset = 0; offset <= MAX_USERS + MAX_CLIENTS + 32; offset += 64) {
      List<UserModel> page =
          session.users().searchForUserStream(realm, Map.of(), offset, 64).toList();
      for (UserModel u : page) {
        if (u.getServiceAccountClientLink() != null) continue;
        require(u.getFederationLink() == null);
        require(session.users().getFederatedIdentitiesStream(realm, u).findAny().isEmpty());
        require(session.users().getConsentsStream(realm, u.getId()).findAny().isEmpty());
        require(u.getGroupsStream().findAny().isEmpty());
        require(
            u.getRoleMappingsStream()
                .allMatch(r -> r.getId().equals(realm.getDefaultRole().getId())));
        require(ATTRIBUTES.containsAll(u.getAttributes().keySet()));
        List<Verifier> credentials =
            u.credentialManager()
                .getStoredCredentialsStream()
                .limit(9)
                .map(
                    c ->
                        new Verifier(
                            c.getId(),
                            c.getType(),
                            c.getCreatedDate(),
                            c.getUserLabel(),
                            c.getCredentialData(),
                            c.getSecretData()))
                .toList();
        people.add(
            new Person(
                u.getId(),
                u.getUsername(),
                u.getEmail(),
                u.getFirstName(),
                u.getLastName(),
                u.isEmailVerified(),
                u.isEnabled(),
                u.getCreatedTimestamp(),
                u.getFirstAttribute("locale"),
                u.hasRole(realm.getDefaultRole()),
                u.getRequiredActionsStream().sorted().toList(),
                credentials));
        require(people.size() <= MAX_USERS);
      }
      if (page.size() < 64) break;
      require(offset + 64 <= MAX_USERS + MAX_CLIENTS + 32);
    }
    List<App> apps = new ArrayList<>();
    scopedClients.clear();
    List<ClientModel> clients =
        realm.getClientsStream().limit(MAX_CLIENTS + STOCK_CLIENTS.size() + 1L).toList();
    require(clients.size() <= MAX_CLIENTS + STOCK_CLIENTS.size());
    for (ClientModel c : clients) {
      if (STOCK_CLIENTS.contains(c.getClientId())) continue;
      App a = new App(c.getAttribute(APP), c.getAttribute(OWNER));
      require(
          uuid(a.id)
              && c.getClientId().equals("everything-app-" + a.id)
              && c.isServiceAccountsEnabled()
              && !c.isPublicClient()
              && !c.isFullScopeAllowed()
              && !c.isStandardFlowEnabled()
              && !c.isDirectAccessGrantsEnabled()
              && !c.isImplicitFlowEnabled()
              && c.getRedirectUris().isEmpty()
              && c.getWebOrigins().isEmpty());
      if (c.getProtocolMappersStream().findAny().isEmpty()) {
        scopedClients.add(new Scoped(c.getId(), a.id, a.owner, requireGeneratedScoped(c, a)));
        continue;
      }
      require(c.getProtocolMappersStream().count() == 3);
      for (ProtocolMapperModel mapper : c.getProtocolMappersStream().toList()) {
        require("openid-connect".equals(mapper.getProtocol()));
        Map<String, String> expected = mapperConfig(mapper.getName(), a);
        Map<String, String> config = new HashMap<>(mapper.getConfig());
        if (!expected.containsKey("introspection.token.claim")
            && "true".equals(config.get("introspection.token.claim")))
          config.remove("introspection.token.claim");
        if (!expected.containsKey("userinfo.token.claim")
            && "false".equals(config.get("userinfo.token.claim")))
          config.remove("userinfo.token.claim");
        require(
            expected.equals(config)
                && mapperType(mapper.getName()).equals(mapper.getProtocolMapper()));
      }
      requireServiceAccount(c);
      apps.add(a);
    }
    people.sort(Comparator.comparing(Person::id));
    apps.sort(Comparator.comparing(App::id));
    Snapshot snap = new Snapshot(1, people, apps);
    validate(snap);
    return snap;
  }

  /** An app client's service account, when it has one yet, holds only the realm's default role. */
  private void requireServiceAccount(ClientModel c) {
    UserModel sa = session.users().getServiceAccount(c);
    if (sa != null) {
      require(sa.getGroupsStream().findAny().isEmpty());
      require(
          sa.getRoleMappingsStream()
              .allMatch(r -> r.getId().equals(realm.getDefaultRole().getId())));
    }
  }

  /**
   * Recognize a scoped app client, with no mappers of its own, only as exactly what the artifact
   * service's adapter makes: one create request, a settings update that changes nothing stored, and
   * the app API scope's link, each a step it can be stopped after. So exactly its settings, where
   * current() has already checked its app ID, flows, redirects and full scope; Keycloak's defaults
   * for everything it leaves out, with no registration access token; exactly its attributes and
   * the three Keycloak stores; the default client scopes it has once created or once linked, no
   * optional scope or role scope; and the service account Keycloak creates with it. Anything else
   * is refused, never left out or removed.
   */
  private String requireGeneratedScoped(ClientModel c, App a) {
    text(a.owner, 255);
    require(
        a.owner != null
            && !a.owner.isBlank()
            && ("Everything app " + a.id).equals(c.getName())
            && c.isEnabled()
            && "openid-connect".equals(c.getProtocol())
            && !c.isBearerOnly()
            && !c.isConsentRequired()
            && "client-secret".equals(c.getClientAuthenticatorType()));
    require(
        blank(c.getRootUrl())
            && blank(c.getBaseUrl())
            && blank(c.getManagementUrl())
            && blank(c.getDescription())
            && !c.isAlwaysDisplayInConsole()
            && !c.isFrontchannelLogout()
            && !c.isSurrogateAuthRequired()
            && c.getNodeReRegistrationTimeout() == -1
            && c.getNotBefore() == 0
            && c.getRegistrationToken() == null
            && empty(c.getAuthenticationFlowBindingOverrides())
            && empty(c.getRegisteredNodes())
            && noResourceServer(c));
    Map<String, String> attributes = new HashMap<>(c.getAttributes());
    String secretCreated = attributes.remove(SECRET_CREATED);
    Map<String, String> expected = new HashMap<>(SCOPED_ATTRIBUTES);
    expected.putAll(KEYCLOAK_ATTRIBUTES);
    expected.put(APP, a.id);
    expected.put(OWNER, a.owner);
    require(
        attributes.equals(expected)
            && secretCreated != null
            && secretCreated.matches("[0-9]{1,19}"));
    Map<String, ClientScopeModel> scopes = c.getClientScopes(true);
    require(
        (scopes.keySet().equals(CREATED_SCOPES) || scopes.keySet().equals(LINKED_SCOPES))
            && scopes.entrySet().stream().allMatch(e -> realmScope(e.getKey(), e.getValue()))
            && c.getClientScopes(false).isEmpty()
            && c.getScopeMappingsStream().findAny().isEmpty());
    requireScopedServiceAccount(c);
    // This recognizes a shape, not who made it: the backup owner checks each against the artifact
    // service's reservation of it before any is left out or removed.
    return scopes.keySet().equals(LINKED_SCOPES) ? "linked" : "created";
  }

  /** A scoped client's service account, as Keycloak creates it: only the realm's default role. */
  private void requireScopedServiceAccount(ClientModel c) {
    UserModel sa = session.users().getServiceAccount(c);
    require(
        sa != null
            && ("service-account-" + c.getClientId()).equals(sa.getUsername())
            && sa.isEnabled()
            && sa.getFederationLink() == null
            && sa.getEmail() == null
            && sa.getFirstName() == null
            && sa.getLastName() == null
            && SERVICE_ACCOUNT_ATTRIBUTES.containsAll(sa.getAttributes().keySet()));
    require(
        sa.getRequiredActionsStream().findAny().isEmpty()
            && sa.credentialManager().getStoredCredentialsStream().findAny().isEmpty()
            && session.users().getFederatedIdentitiesStream(realm, sa).findAny().isEmpty()
            && sa.getGroupsStream().findAny().isEmpty()
            && sa.getRoleMappingsStream()
                .map(RoleModel::getId)
                .toList()
                .equals(List.of(realm.getDefaultRole().getId())));
  }

  /** A linked default client scope is the realm's only OpenID Connect client scope of its name. */
  private boolean realmScope(String name, ClientScopeModel scope) {
    return scope != null
        && name.equals(scope.getName())
        && "openid-connect".equals(scope.getProtocol())
        && realm
            .getClientScopesStream()
            .filter(s -> name.equals(s.getName()))
            .map(ClientScopeModel::getId)
            .toList()
            .equals(List.of(scope.getId()));
  }

  /** Whether the client has no authorization services, which give it resources and policies. */
  private boolean noResourceServer(ClientModel c) {
    var authorization = session.getProvider(org.keycloak.authorization.AuthorizationProvider.class);
    return authorization == null
        || authorization.getStoreFactory().getResourceServerStore().findByClient(c) == null;
  }

  private static boolean blank(String s) {
    return s == null || s.isEmpty();
  }

  private static boolean empty(Map<?, ?> map) {
    return map == null || map.isEmpty();
  }

  /**
   * Validate fixed local password-verifier formats and work factors before accepting any account.
   */
  private static void verifier(Verifier c) throws Exception {
    require(
        uuid(c.id)
            && Set.of("password", "password-history").contains(c.type)
            && c.data != null
            && c.secret != null
            && c.data.length() < 4096
            && c.secret.length() < 4096);
    text(c.label, 128);
    JsonNode data = JSON.readTree(c.data), secret = JSON.readTree(c.secret);
    require(data.isObject() && secret.isObject());
    data.fieldNames()
        .forEachRemaining(
            k ->
                require(Set.of("hashIterations", "algorithm", "additionalParameters").contains(k)));
    secret
        .fieldNames()
        .forEachRemaining(
            k -> require(Set.of("value", "salt", "additionalParameters").contains(k)));
    require(secret.path("additionalParameters").size() == 0);
    int rounds = data.path("hashIterations").asInt(-1);
    String algorithm = data.path("algorithm").asText();
    JsonNode parameters = data.path("additionalParameters");
    if ("argon2".equals(algorithm)) {
      require(rounds >= 1 && rounds <= 16 && parameters.isObject());
      parameters
          .fieldNames()
          .forEachRemaining(
              k -> {
                require(
                    Set.of("hashLength", "memory", "type", "version", "parallelism").contains(k));
                JsonNode values = parameters.get(k);
                require(values.isArray() && values.size() == 1);
                String v = values.get(0).asText();
                switch (k) {
                  case "hashLength" -> require(v.matches("16|32|64"));
                  case "memory" ->
                      require(
                          v.matches("[0-9]{1,5}")
                              && Integer.parseInt(v) >= 8
                              && Integer.parseInt(v) <= 65536);
                  case "type" -> require("id".equals(v));
                  case "version" -> require("1.3".equals(v));
                  case "parallelism" -> require(v.matches("[1-4]"));
                  default -> throw new IllegalArgumentException();
                }
              });
    } else
      require(
          Set.of("pbkdf2", "pbkdf2-sha256", "pbkdf2-sha512").contains(algorithm)
              && rounds >= 1
              && rounds <= 1500000
              && parameters.size() == 0);
    var decoder = Base64.getDecoder();
    int hash = decoder.decode(secret.path("value").asText()).length,
        salt = decoder.decode(secret.path("salt").asText()).length;
    require(hash >= 16 && hash <= 128 && salt >= 8 && salt <= 128);
  }

  private static void validate(Snapshot doc) throws Exception {
    require(
        doc != null
            && doc.format == 1
            && doc.users != null
            && doc.users.size() <= MAX_USERS
            && doc.apps != null
            && doc.apps.size() <= MAX_CLIENTS);
    Set<String> ids = new HashSet<>(),
        names = new HashSet<>(),
        apps = new HashSet<>(),
        credentials = new HashSet<>();
    for (Person p : doc.users) {
      require(
          uuid(p.id)
              && ids.add(p.id)
              && p.username != null
              && !p.username.isBlank()
              && names.add(p.username.toLowerCase(Locale.ROOT)));
      text(p.username, 255);
      text(p.first, 255);
      text(p.last, 255);
      text(p.email, 320);
      text(p.locale, 40);
      require(
          p.actions != null
              && ACTIONS.containsAll(p.actions)
              && p.credentials != null
              && p.credentials.size() <= 8);
      require(p.credentials.stream().filter(c -> "password".equals(c.type)).count() <= 1);
      for (Verifier c : p.credentials) {
        require(credentials.add(c.id));
        verifier(c);
      }
    }
    for (App a : doc.apps) require(uuid(a.id) && apps.add(a.id) && ids.contains(a.owner));
  }

  private void checkCollisions(Snapshot old, Snapshot next) {
    String operator = System.getenv("BACKUP_OPERATOR_SUBJECT");
    Map<String, Person> owners = new HashMap<>();
    Map<String, String> credentialOwners = new HashMap<>();
    for (Person u : old.users) {
      owners.put(u.id, u);
      for (Verifier c : u.credentials) credentialOwners.put(c.id, u.id);
    }
    for (Person p : next.users) {
      for (Verifier c : p.credentials)
        require(p.id.equals(credentialOwners.getOrDefault(c.id, p.id)));
      var byName = session.users().getUserByUsername(realm, p.username);
      require(byName == null || byName.getId().equals(p.id));
      if (p.email != null && !realm.isDuplicateEmailsAllowed()) {
        var byEmail = session.users().getUserByEmail(realm, p.email);
        require(byEmail == null || byEmail.getId().equals(p.id));
      }
      var byId = session.users().getUserById(realm, p.id);
      require(byId == null || owners.containsKey(p.id));
      if (p.id.equals(operator) && byId != null) require(byId.getUsername().equals(p.username));
    }
    for (App a : next.apps)
      for (App existing : old.apps)
        if (a.id.equals(existing.id)) require(a.owner.equals(existing.owner));
  }

  /**
   * The only per-installation exceptions are its designated operator and installation clients.
   * Incoming owners retain their actual subject IDs; locally minted app clients use fixed claims.
   */
  private void replace(Snapshot old, Snapshot next, List<Planned> plan) throws Exception {
    // Read and check the destination again before deleting anything: every client still has a
    // recognized shape, and what is removed is exactly what was reviewed.
    List<Scoped> reviewed = List.copyOf(scopedClients);
    require(current().equals(old) && scopedClients.equals(reviewed));
    // Every scoped client here must be in the owner's plan, with the app and owner the owner checked
    // against its reservation; nothing else is removed. A planned client already gone was removed by
    // an earlier attempt of the same replace.
    Map<String, Planned> planned = new HashMap<>();
    for (Planned p : plan)
      require(
          p != null
              && uuid(p.id())
              && uuid(p.app())
              && p.owner() != null
              && planned.put(p.id(), p) == null);
    for (Scoped s : scopedClients) {
      Planned p = planned.get(s.id());
      require(p != null && p.app().equals(s.app()) && p.owner().equals(s.owner()));
    }
    String operator = System.getenv("BACKUP_OPERATOR_SUBJECT");
    Set<String> ids = new HashSet<>(), apps = new HashSet<>();
    next.users.forEach(u -> ids.add(u.id));
    next.apps.forEach(a -> apps.add(a.id));
    var manager = new ClientManager(new org.keycloak.services.managers.RealmManager(session));
    // Scoped clients are never in a snapshot: the artifact service gives restored apps new ones.
    // Removed first, with their service accounts, so a restored mapped client can take an app's ID.
    for (Scoped s : List.copyOf(scopedClients)) {
      ClientModel scoped = realm.getClientById(s.id());
      require(scoped != null && manager.removeClient(realm, scoped));
    }
    for (App a : old.apps)
      if (!apps.contains(a.id))
        require(manager.removeClient(realm, realm.getClientByClientId("everything-app-" + a.id)));
    for (Person p : old.users)
      if (!ids.contains(p.id) && !p.id.equals(operator))
        require(session.users().removeUser(realm, session.users().getUserById(realm, p.id)));
    for (Person p : next.users) {
      UserModel u = session.users().getUserById(realm, p.id);
      if (u != null && p.id.equals(operator)) continue;
      if (u == null) u = session.users().addUser(realm, p.id, p.username, true, false);
      if (p.defaultRole) u.grantRole(realm.getDefaultRole());
      else u.deleteRoleMapping(realm.getDefaultRole());
      u.setUsername(p.username);
      u.setEmail(p.email);
      u.setEmailVerified(p.verified);
      u.setFirstName(p.first);
      u.setLastName(p.last);
      u.setEnabled(p.enabled);
      u.setCreatedTimestamp(p.created);
      if (p.locale == null) u.removeAttribute("locale");
      else u.setSingleAttribute("locale", p.locale);
      for (String action : u.getRequiredActionsStream().toList()) u.removeRequiredAction(action);
      for (String action : p.actions) u.addRequiredAction(action);
      var store = u.credentialManager();
      var wanted = new HashSet<String>();
      for (Verifier c : p.credentials) wanted.add(c.id);
      for (var c : store.getStoredCredentialsStream().toList())
        if (!wanted.contains(c.getId())) require(store.removeStoredCredentialById(c.getId()));
      for (Verifier c : p.credentials) {
        var model = new CredentialModel();
        model.setId(c.id);
        model.setCreatedDate(c.created);
        model.setUserLabel(c.label);
        model.setType(c.type);
        model.setCredentialData(c.data);
        model.setSecretData(c.secret);
        if (store.getStoredCredentialById(c.id) == null) store.createStoredCredential(model);
        else store.updateStoredCredential(model);
      }
    }
    for (App a : next.apps)
      if (realm.getClientByClientId("everything-app-" + a.id) == null) createClient(a);
  }

  private static String mapperType(String name) {
    return "Everything API audience".equals(name)
        ? "oidc-audience-mapper"
        : "oidc-hardcoded-claim-mapper";
  }

  private static Map<String, String> mapperConfig(String name, App a) {
    if ("Everything API audience".equals(name))
      return Map.of(
          "included.custom.audience",
          "everything-api",
          "access.token.claim",
          "true",
          "id.token.claim",
          "false");
    require(Set.of(APP, OWNER).contains(name));
    return Map.of(
        "claim.name",
        name,
        "claim.value",
        name.equals(APP) ? a.id : a.owner,
        "jsonType.label",
        "String",
        "access.token.claim",
        "true",
        "id.token.claim",
        "false",
        "userinfo.token.claim",
        "false");
  }

  private void createClient(App a) {
    var rep = new ClientRepresentation();
    rep.setClientId("everything-app-" + a.id);
    rep.setName("Everything app " + a.id);
    rep.setEnabled(true);
    rep.setProtocol("openid-connect");
    rep.setPublicClient(false);
    rep.setClientAuthenticatorType("client-secret");
    rep.setServiceAccountsEnabled(true);
    rep.setStandardFlowEnabled(false);
    rep.setImplicitFlowEnabled(false);
    rep.setDirectAccessGrantsEnabled(false);
    rep.setFullScopeAllowed(false);
    rep.setRedirectUris(List.of());
    rep.setWebOrigins(List.of());
    rep.setDefaultClientScopes(List.of("basic"));
    rep.setOptionalClientScopes(List.of());
    rep.setAttributes(
        Map.of(
            APP,
            a.id,
            OWNER,
            a.owner,
            "access.token.lifespan",
            "300",
            "client_credentials.use_refresh_token",
            "false"));
    rep.setProtocolMappers(
        Stream.of("Everything API audience", APP, OWNER)
            .map(
                name -> {
                  var m = new ProtocolMapperRepresentation();
                  m.setProtocol("openid-connect");
                  m.setName(name);
                  m.setProtocolMapper(mapperType(name));
                  m.setConfig(mapperConfig(name, a));
                  return m;
                })
            .toList());
    ClientModel client = ClientManager.createClient(session, realm, rep);
    if (session.users().getServiceAccount(client) == null)
      new ClientManager(new org.keycloak.services.managers.RealmManager(session))
          .enableServiceAccount(client);
  }
}
