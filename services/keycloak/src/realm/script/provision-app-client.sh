#!/usr/bin/env bash
# Give the app provisioner's service client what the artifact service needs in an existing realm,
# without replacing the realm.
#
#   provision-app-client.sh
#     Create or repair the client: its secret, its realm-management manage-clients role, Keycloak's
#     built-in kc-admin-api client scope among its default scopes, and the realm's TLS setting; and
#     install the app API client scope. cluster:up runs this in the Keycloak pod.
#   provision-app-client.sh [--admin-api-scope] [--app-api-scope] [--post-start]
#     --admin-api-scope only adds kc-admin-api to the existing client's default scopes when it is
#     missing, and confirms it is there. --app-api-scope only creates the realm's app API client scope
#     when it is missing, and confirms it is exactly what Everything installs. Nothing else is created,
#     replaced, or removed. With --post-start, run as the Keycloak container's postStart hook; see
#     "Startup hook" below.
#
# Since Keycloak 26.8.2, the Admin REST API accepts only tokens that carry the kc-admin-api scope and
# the realm's Admin API audience, which that scope adds. The scope changes the token's audience, not
# what the client may do: its manage-clients role still decides that.
#
# Keycloak 26.8.2 also lets only realm administrators write protocol mappers, so the artifact service
# can no longer give each app's client mappers of its own. Instead, this installation step creates one
# client scope, everything-app-api, whose only mapper adds the everything-app-api audience to access
# tokens. The artifact service links it to each new app's client. It adds no roles and no owner: the
# artifact service's own records say which owner an app's client acts for. It is not a realm default,
# so no other client gets it.
set +x
set -euo pipefail
umask 077

# ===========================================
# Settings
# ===========================================

client_id=everything-app-provisioner
scope_name=kc-admin-api
realm=${EVERYTHING_REALM:-}
# This server, over loopback: Keycloak serves under /auth, and its health checks on the management port.
server="http://localhost:${KC_HTTP_PORT:-8080}/auth"
management_port=${KC_HTTP_MANAGEMENT_PORT:-9000}
# The admin CLI, and the Keycloak process's log; replaceable only so the tests can stand in for them.
kcadm=${KEYCLOAK_ADMIN_CLI:-/opt/keycloak/bin/kcadm.sh}
process_log=${KEYCLOAK_PROCESS_LOG:-/proc/1/fd/2}
# How long the scope migration waits for this server to become ready: what the chart's startup probe
# allows (60 checks, 5 seconds apart), since the kubelet runs no probes until the hook has finished.
ready_seconds=${ADMIN_API_SCOPE_READY_SECONDS:-300}
# Any one admin CLI call stops after this long.
call_seconds=60

usage() {
  echo "Usage: provision-app-client.sh [--admin-api-scope] [--app-api-scope] [--post-start]" >&2
  exit 2
}
admin_api_only=false
app_api_only=false
post_start=false
for argument in "$@"; do
  case $argument in
    --admin-api-scope) admin_api_only=true ;;
    --app-api-scope) app_api_only=true ;;
    --post-start) post_start=true ;;
    *) usage ;;
  esac
done
scope_only=false
if [ "$admin_api_only" = true ] || [ "$app_api_only" = true ]; then scope_only=true; fi
if [ "$post_start" = true ] && [ "$scope_only" = false ]; then usage; fi
[[ $ready_seconds =~ ^[0-9]+$ ]] || usage

# ===========================================
# Reporting
# ===========================================

# Kubernetes keeps a postStart hook's output only when the hook fails, so the hook also copies its
# messages, and the admin CLI's, to the Keycloak process's own log; never to its own output, as when
# it is the container's first process itself.
log_copy=""
if [ "$post_start" = true ] && [ "$$" != 1 ] && ! [ "$process_log" -ef /dev/stderr ] &&
  { : >> "$process_log"; } 2> /dev/null; then
  exec 2> >(tee -a "$process_log" >&2)
  log_copy=$!
fi

say() {
  printf 'provision-app-client: %s\n' "$*" >&2
}

# ===========================================
# Administration
# ===========================================

configuration=$(mktemp)
# The credential cache is private (umask 077) and removed however this script stops, short of SIGKILL.
finish() {
  rm -f "$configuration"
  if [ -n "$log_copy" ]; then
    exec 2>&-
    wait "$log_copy" 2> /dev/null || true
  fi
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Run the admin CLI with the temporary credential cache, bounded in time. It stays in this script's
# process group, so a signal that stops the script stops it too.
admin() {
  timeout --foreground "$call_seconds" "$kcadm" "$@" --config "$configuration"
}

# Whether a list of IDs, one per line, contains an ID.
listed() {
  [[ $'\n'$1$'\n' == *$'\n'"$2"$'\n'* ]]
}

# Whether this server reports itself ready on its management port, asked over loopback.
ready() {
  local status
  # shellcheck disable=SC2016 # The inner shell expands $1.
  status=$(timeout 5 bash -c 'exec 3<> "/dev/tcp/127.0.0.1/$1" &&
    printf "GET /health/ready HTTP/1.0\r\nHost: localhost\r\n\r\n" >&3 &&
    IFS= read -r line <&3 && printf "%s" "$line"' ready "$management_port" 2> /dev/null) || return 1
  [[ $status == "HTTP/1."?" 200"* ]]
}

# Wait, bounded, until this server is ready.
wait_until_ready() {
  local deadline=$((SECONDS + ready_seconds))
  until ready; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      say "Keycloak was not ready within ${ready_seconds}s on 127.0.0.1:$management_port."
      return 1
    fi
    sleep 2
  done
}

# Sign in to the master realm as the bootstrap administrator from this container's environment.
sign_in() {
  local output
  if output=$(admin config credentials --server "$server" --realm master \
    --user "${KC_BOOTSTRAP_ADMIN_USERNAME:-}" --password "${KC_BOOTSTRAP_ADMIN_PASSWORD:-}" 2>&1 > /dev/null); then
    return 0
  fi
  say "Keycloak refused the bootstrap administrator from KC_BOOTSTRAP_ADMIN_USERNAME and" \
    "KC_BOOTSTRAP_ADMIN_PASSWORD (${output##*$'\n'}). Nothing was changed."
  return 1
}

# ===========================================
# Admin REST API scope
# ===========================================

# The ID of the realm's one OpenID Connect client scope named kc-admin-api, which Keycloak creates in
# every realm. Found by its exact name; never guessed or created here.
admin_api_scope() {
  local rows matches
  rows=$(admin get client-scopes -r "$realm" --fields id,name,protocol --format csv) || {
    say "Could not list the client scopes of realm $realm. Nothing was changed."
    return 1
  }
  matches=$(printf '%s\n' "$rows" | sed -n "s/^\"\([A-Za-z0-9-]*\)\",\"$scope_name\",\"openid-connect\"$/\1/p")
  if [ -z "$matches" ] || [[ $matches == *$'\n'* ]]; then
    say "Realm $realm has no single OpenID Connect client scope named $scope_name, which Keycloak" \
      "26.8.2 creates in every realm. Nothing was changed."
    return 1
  fi
  printf '%s\n' "$matches"
}

# The IDs of a client's `default` or `optional` client scopes, one per line.
client_scopes() {
  admin get "clients/$1/$2-client-scopes" -r "$realm" --fields id --format csv --noquotes
}

# Make kc-admin-api one of the client's default scopes, unless it already is, and confirm it is.
# Its other scopes, its optional ones included, are left exactly as they are.
ensure_admin_api_scope() {
  local client=$1 scope defaults optional
  scope=$(admin_api_scope) || return 1
  defaults=$(client_scopes "$client" default) || {
    say "Could not list the default client scopes of $client_id. Nothing was changed."
    return 1
  }
  if listed "$defaults" "$scope"; then
    say "$client_id already has the $scope_name default client scope in realm $realm."
    return 0
  fi
  optional=$(client_scopes "$client" optional) || {
    say "Could not list the optional client scopes of $client_id. Nothing was changed."
    return 1
  }
  if listed "$optional" "$scope"; then
    say "$client_id has $scope_name as an optional client scope, which the artifact service never" \
      "requests. Make it a default client scope instead. Nothing was changed."
    return 1
  fi
  # Another run may add it first; the check below decides either way.
  admin update "clients/$client/default-client-scopes/$scope" -r "$realm" || true
  defaults=$(client_scopes "$client" default) || defaults=""
  if ! listed "$defaults" "$scope"; then
    say "Keycloak did not add the $scope_name default client scope to $client_id in realm $realm."
    return 1
  fi
  say "Added the $scope_name default client scope to $client_id in realm $realm."
}

# The existing client's ID, when it is the confidential OpenID Connect client with a service account
# that the realm import or the full provisioning creates. Never created here.
provisioner_client() {
  local rows matches
  rows=$(admin get clients -r "$realm" -q "clientId=$client_id" \
    --fields id,clientId,protocol,publicClient,bearerOnly,serviceAccountsEnabled --format csv) || {
    say "Could not look up $client_id in realm $realm. Nothing was changed."
    return 1
  }
  matches=$(printf '%s\n' "$rows" | sed -n "s/^\"\([A-Za-z0-9-]*\)\",\"$client_id\",/\1,/p")
  if [ -z "$matches" ] || [[ $matches == *$'\n'* ]]; then
    say "Realm $realm has no single client $client_id. Nothing was changed."
    return 1
  fi
  if [ "${matches#*,}" != '"openid-connect",false,false,true' ]; then
    say "$client_id in realm $realm is not a confidential OpenID Connect client with a service" \
      "account. Nothing was changed."
    return 1
  fi
  printf '%s\n' "${matches%%,*}"
}

# ===========================================
# App API client scope
# ===========================================

app_scope=everything-app-api
app_scope_mapper="everything-app-api audience"
# The scope the artifact service links to new apps' clients: one built-in audience mapper, adding
# everything-app-api to access tokens only. The artifact service checks the same definition.
app_scope_definition='{"name":"everything-app-api","protocol":"openid-connect","description":"Audience of the Everything API for app clients the artifact service provisions. Installed by provision-app-client.sh; Everything refuses new app clients while it differs.","attributes":{"include.in.token.scope":"true","display.on.consent.screen":"false"},"protocolMappers":[{"name":"everything-app-api audience","protocol":"openid-connect","protocolMapper":"oidc-audience-mapper","config":{"included.custom.audience":"everything-app-api","access.token.claim":"true","id.token.claim":"false","introspection.token.claim":"false"}}]}'
# That mapper's settings as Keycloak applies them, sorted, one "key":"value" per line.
app_scope_settings='"access.token.claim":"true"
"id.token.claim":"false"
"included.custom.audience":"everything-app-api"
"introspection.token.claim":"false"
"userinfo.token.claim":"false"'

# The IDs and protocols, as "id,protocol" lines, of the realm's client scopes with this exact name.
named_scopes() {
  local rows
  rows=$(admin get client-scopes -r "$realm" --fields id,name,protocol --format csv) || return 1
  printf '%s\n' "$rows" | sed -n "s/^\"\([A-Za-z0-9-]*\)\",\"$1\",\"\([^\"]*\)\"$/\1,\2/p"
}

# Settings with one more, when it is unset: `"key":"value"` lines, a key, and the setting whose value
# it follows when unset.
with_default() {
  local settings=$1 key=$2 from=$3 value
  if printf '%s\n' "$settings" | grep -q "^\"${key//./\\.}\":"; then
    printf '%s\n' "$settings"
    return
  fi
  value=$(printf '%s\n' "$settings" | sed -n "s/^\"${from//./\\.}\":\"\(.*\)\"$/\1/p")
  [ "$value" = true ] || value=false
  printf '%s\n"%s":"%s"\n' "$settings" "$key" "$value"
}

# A mapper list's settings as Keycloak applies them, sorted, one "key":"value" per line, from the admin
# CLI's JSON. Unless set, a claim goes to UserInfo when it goes to the ID token, and to introspection
# when it goes to the access token; Keycloak stores those settings filled in or not.
mapper_settings() {
  local settings
  settings=$(printf '%s\n' "$1" | sed -n '/"config" : {$/,/^[[:space:]]*}/{/"config" : {$/d;/^[[:space:]]*}/d;p;}' |
    sed 's/^[[:space:]]*//; s/,$//; s/" : "/":"/')
  settings=$(with_default "$settings" userinfo.token.claim id.token.claim)
  settings=$(with_default "$settings" introspection.token.claim access.token.claim)
  printf '%s\n' "$settings" | LC_ALL=C sort
}

# Whether the scope with this ID is exactly the app API scope: its one audience mapper with exactly
# its settings, no role mappings, and neither a realm default nor a realm optional scope. Returns 2
# when Keycloak could not be asked.
exact_app_api_scope() {
  local id=$1 mappers settings roles defaults optional
  mappers=$(admin get "client-scopes/$id/protocol-mappers/models" -r "$realm" \
    --fields name,protocol,protocolMapper --format csv) || return 2
  [ "$mappers" = "\"$app_scope_mapper\",\"openid-connect\",\"oidc-audience-mapper\"" ] || return 1
  # The admin CLI ends a JSON answer with an empty line on standard error; keep it out of the log.
  settings=$(admin get "client-scopes/$id/protocol-mappers/models" -r "$realm" 2>&1) || return 2
  [ "$(mapper_settings "$settings")" = "$app_scope_settings" ] || return 1
  roles=$(admin get "client-scopes/$id/scope-mappings" -r "$realm" 2>&1) || return 2
  [ "$(printf '%s' "$roles" | tr -d '[:space:]')" = "{}" ] || return 1
  defaults=$(admin get default-default-client-scopes -r "$realm" --fields id --format csv --noquotes) || return 2
  optional=$(admin get default-optional-client-scopes -r "$realm" --fields id --format csv --noquotes) || return 2
  if listed "$defaults" "$id" || listed "$optional" "$id"; then return 1; fi
}

# Create the app API scope unless the realm has one, then confirm it is exactly the one this script
# installs. A scope of that name that differs is reported and left unchanged, never replaced: until
# an administrator restores or deletes it, the artifact service refuses to give new apps clients.
ensure_app_api_scope() {
  local rows output="" created=false status
  rows=$(named_scopes "$app_scope") || {
    say "Could not list the client scopes of realm $realm. Nothing was changed."
    return 1
  }
  if [ -z "$rows" ]; then
    # Another start may create it first; the check below decides either way.
    output=$(printf '%s' "$app_scope_definition" |
      admin create client-scopes -r "$realm" -f - 2>&1 > /dev/null) || true
    created=true
    rows=$(named_scopes "$app_scope") || {
      say "Could not list the client scopes of realm $realm after creating $app_scope."
      return 1
    }
  fi
  if [ -z "$rows" ]; then
    say "Keycloak did not create the $app_scope client scope in realm $realm (${output##*$'\n'})."
    return 1
  fi
  if [[ $rows == *$'\n'* ]]; then
    say "Realm $realm has more than one client scope named $app_scope. Nothing was changed; new" \
      "apps can't get Everything API clients until an administrator deletes the extra ones."
    return 1
  fi
  status=0
  if [ "${rows#*,}" != openid-connect ]; then
    status=1
  else
    exact_app_api_scope "${rows%%,*}" || status=$?
  fi
  if [ "$status" = 2 ]; then
    say "Could not read the $app_scope client scope of realm $realm. Nothing else was changed."
    return 1
  fi
  if [ "$status" != 0 ]; then
    say "The $app_scope client scope of realm $realm is not the one Everything installs: one" \
      "audience mapper adding $app_scope to access tokens only, no roles, and not a realm default." \
      "It was left unchanged; new apps can't get Everything API clients until an administrator" \
      "restores it, or deletes it and restarts Keycloak."
    return 1
  fi
  if [ "$created" = true ]; then
    say "Created the $app_scope client scope in realm $realm."
  else
    say "Realm $realm already has the $app_scope client scope."
  fi
}

# ===========================================
# Scope migrations
# ===========================================

# Which requested scope migrations could not be confirmed; all of them until they run.
admin_api_failed=$admin_api_only
app_api_failed=$app_api_only

# Only the requested scopes, in an existing realm, after one sign-in. Each is attempted even when the
# other fails.
migrate_scopes() {
  local client
  if [ -z "$realm" ]; then
    say "EVERYTHING_REALM names no realm. Nothing was changed."
    return 1
  fi
  sign_in || return 1
  if [ "$admin_api_only" = true ] && client=$(provisioner_client) &&
    ensure_admin_api_scope "$client"; then
    admin_api_failed=false
  fi
  if [ "$app_api_only" = true ] && ensure_app_api_scope; then
    app_api_failed=false
  fi
  [ "$admin_api_failed" = false ] && [ "$app_api_failed" = false ]
}

# ===========================================
# Startup hook
# ===========================================

# As the postStart hook, wait for this server, then add the scopes. Only a server that never becomes
# ready, which the startup probe would restart anyway, fails the hook. A configuration problem, such
# as a bootstrap administrator that was removed or whose password changed, is reported in Keycloak's
# log and leaves Keycloak running: failing the hook would restart the container, and every sign-in
# with it, again and again without fixing anything.
if [ "$scope_only" = true ]; then
  wait_until_ready || exit 1
  if migrate_scopes; then exit 0; fi
  if [ "$post_start" = false ]; then exit 1; fi
  if [ "$admin_api_failed" = true ]; then
    say "Could not confirm that $client_id has the $scope_name default client scope, without which" \
      "the artifact service cannot manage app clients."
  fi
  if [ "$app_api_failed" = true ]; then
    say "Could not confirm the $app_scope client scope, without which new apps can't get Everything" \
      "API clients; apps that already have one, and sign-in, are unaffected."
  fi
  say "Keycloak keeps running; fix the cause above, then restart Keycloak."
  exit 0
fi

# ===========================================
# Provisioning identity
# ===========================================

: "${realm:?EVERYTHING_REALM must name the realm}"
admin config credentials --server "$server" --realm master \
  --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" > /dev/null

client_uuid=$(admin get clients -r "$realm" -q "clientId=$client_id" --fields id \
  | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
if [ -z "$client_uuid" ]; then
  client_uuid=$(admin create clients -r "$realm" -i \
    -s "clientId=$client_id" -s protocol=openid-connect \
    -s publicClient=false -s serviceAccountsEnabled=true \
    -s standardFlowEnabled=false -s directAccessGrantsEnabled=false -s implicitFlowEnabled=false)
fi
admin update "clients/$client_uuid" -r "$realm" \
  -s enabled=true -s publicClient=false -s clientAuthenticatorType=client-secret \
  -s "secret=$EVERYTHING_APP_PROVISIONER_CLIENT_SECRET" \
  -s serviceAccountsEnabled=true -s standardFlowEnabled=false \
  -s directAccessGrantsEnabled=false -s implicitFlowEnabled=false
admin add-roles -r "$realm" --uusername "service-account-$client_id" \
  --cclientid realm-management --rolename manage-clients
ensure_admin_api_scope "$client_uuid"
ensure_app_api_scope
# TLS ends at ingress. Private pod addresses can use the internal HTTP token endpoint.
admin update "realms/$realm" -s sslRequired=external
echo "App API client provisioning is ready."
