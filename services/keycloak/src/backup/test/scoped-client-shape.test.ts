import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  everythingAppClaims,
  everythingAppScope,
} from "../../../../../lib/artifact-contracts/src/capability/model/everything-api.ts";

/**
 * The realm backup provider recognizes a scoped app client only as exactly what the artifact
 * service's adapter makes. These checks keep the two in step: if the adapter gives scoped clients
 * another attribute or scope, every Settings backup would refuse them until the provider learns it.
 * What Keycloak itself adds was observed on a real Keycloak 26.8.2 built from this service.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../..");
const provider = readFileSync(
  path.join(here, "../provider/RealmBackup.java"),
  "utf8",
);
const adapter = readFileSync(
  path.join(
    root,
    "services/artifact/src/capability/adapter/keycloak-app-api-clients.ts",
  ),
  "utf8",
);
const scopes = readFileSync(
  path.join(
    root,
    "services/artifact/src/capability/adapter/keycloak-app-api-scope.ts",
  ),
  "utf8",
);

// ===========================================
// Reading the sources
// ===========================================

/** The text between a declaration's opening and the first closing that follows it. */
function between(text: string, opening: RegExp, closing: string): string {
  const start = text.search(opening);
  assert.notEqual(start, -1, `missing ${opening}`);
  const end = text.indexOf(closing, start);
  assert.notEqual(end, -1, `unterminated ${opening}`);
  return text.slice(start, end);
}

/** The double-quoted string literals of a piece of source, in order. */
function literals(text: string): string[] {
  return [...text.matchAll(/"([^"\\]*)"/g)].map((match) => match[1]);
}

/** A Java `String` constant of RealmBackup. */
function javaString(name: string): string {
  const match = provider.match(new RegExp(`\\b${name} = "([^"]*)"`));
  assert.ok(match, `missing constant ${name}`);
  return match[1];
}

/** A Java `Map.of` of string pairs of RealmBackup. */
function javaMap(name: string): Record<string, string> {
  const pairs = literals(
    between(
      provider,
      new RegExp(`Map<String, String> ${name} =\\s*Map\\.of\\(`),
      ");",
    ),
  );
  assert.equal(pairs.length % 2, 0);
  const map: Record<string, string> = {};
  for (let i = 0; i < pairs.length; i += 2) map[pairs[i]] = pairs[i + 1];
  return map;
}

/** A Java `Set.of` of RealmBackup, its constants resolved. */
function javaSet(name: string): string[] {
  const body = between(
    provider,
    new RegExp(`Set<String> ${name} =\\s*Set\\.of\\(`),
    ");",
  ).replace(/^[^(]*\(/, "");
  return body
    .split(",")
    .map((item) => item.trim())
    .map((item) =>
      item.startsWith('"') ? item.slice(1, -1) : javaString(item),
    )
    .sort();
}

/** The adapter's own attributes for a scoped client, besides its app and owner markers. */
function adapterAttributes(): Record<string, string> {
  const pairs = literals(
    between(adapter, /const scopedAttributes = \{/, "} as const;"),
  );
  const map: Record<string, string> = {};
  for (let i = 0; i < pairs.length; i += 2) map[pairs[i]] = pairs[i + 1];
  return map;
}

/** The default client scopes the adapter's create request asks for. */
function adapterCreateScopes(): string[] {
  const provision = between(
    adapter,
    /async provisionScoped\(/,
    "async removeScoped(",
  );
  const created = provision.match(/defaultClientScopes: \[([^\]]*)\]/);
  assert.ok(created, "the create request names its default client scopes");
  assert.equal(
    [...provision.matchAll(/defaultClientScopes:/g)].length,
    1,
    "only the create request sets default client scopes",
  );
  return literals(created[1]).sort();
}

/** The default client scopes the adapter requires of a scoped client it has given out. */
function adapterLinkedScopes(): string[] {
  const body = between(
    scopes,
    /export const scopedClientDefaultScopes: readonly string\[\] = \[/,
    "];",
  ).replace(/^[^=]*= \[/, "");
  return body
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item.startsWith('"')) return item.slice(1, -1);
      assert.equal(item, "everythingAppScope");
      return everythingAppScope;
    })
    .sort();
}

// ===========================================
// Checks
// ===========================================

test("the provider expects exactly the attributes the adapter gives a scoped client", () => {
  assert.deepEqual(javaMap("SCOPED_ATTRIBUTES"), adapterAttributes());
});

test("the provider's app and owner markers are the contract's claims", () => {
  assert.equal(javaString("APP"), everythingAppClaims.app);
  assert.equal(javaString("OWNER"), everythingAppClaims.owner);
  assert.equal(javaString("APP_API_SCOPE"), everythingAppScope);
});

test("Keycloak's own attributes never stand in for the adapter's", () => {
  const adapterKeys = new Set([
    ...Object.keys(adapterAttributes()),
    everythingAppClaims.app,
    everythingAppClaims.owner,
  ]);
  const keycloak = [
    ...Object.keys(javaMap("KEYCLOAK_ATTRIBUTES")),
    javaString("SECRET_CREATED"),
  ];
  assert.ok(keycloak.length > 0);
  for (const key of keycloak) assert.ok(!adapterKeys.has(key), key);
});

test("the linked shape is exactly the default scopes the adapter requires", () => {
  assert.deepEqual(javaSet("LINKED_SCOPES"), adapterLinkedScopes());
});

test("the created shape is the create request's scopes and Keycloak's service_account", () => {
  const created = adapterCreateScopes();
  assert.deepEqual(created, ["basic"]);
  assert.deepEqual(
    javaSet("CREATED_SCOPES"),
    [...created, "service_account"].sort(),
  );
  assert.deepEqual(
    javaSet("LINKED_SCOPES"),
    [...javaSet("CREATED_SCOPES"), everythingAppScope].sort(),
  );
});

test("the provider accepts only the two shapes, not any subset of their scopes", () => {
  const recognize = between(
    provider,
    /private String requireGeneratedScoped\(/,
    "\n  }\n",
  );
  assert.match(
    recognize,
    /scopes\.keySet\(\)\.equals\(CREATED_SCOPES\)\s*\|\|\s*scopes\.keySet\(\)\.equals\(LINKED_SCOPES\)/,
  );
  assert.doesNotMatch(provider, /containsAll\(c\.getClientScopes/);
});

test("a replace removes only scoped clients the backup owner's plan names, each with its checked app and owner", () => {
  const replace = between(
    provider,
    /private void replace\(Snapshot old, Snapshot next, List<Planned> plan\)/,
    "\n  }\n",
  );
  const check = replace.search(
    /require\(p != null && p\.app\(\)\.equals\(s\.app\(\)\) && p\.owner\(\)\.equals\(s\.owner\(\)\)\)/,
  );
  const removal = replace.indexOf("manager.removeClient(realm, scoped)");
  assert.ok(check > 0 && removal > check, "the plan is checked before removal");
  // A replace without a plan has an empty one, which refuses while any scoped client exists.
  assert.match(provider, /if \(r\.remove\(\) != null\) plan = r\.remove\(\);/);
  // The local inventory is its own resource, never part of a snapshot.
  assert.match(provider, /@Path\("scoped"\)/);
  assert.match(
    provider,
    /public record Snapshot\(int format, List<Person> users, List<App> apps\) \{\}/,
  );
});
