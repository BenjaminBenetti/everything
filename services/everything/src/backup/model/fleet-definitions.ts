import { isDeepStrictEqual } from "node:util";

type Fields = Record<string, any>;
export interface FleetDefinition {
  name: string;
  remote: string;
  settings: Fields;
}
export interface FleetDefinitions {
  format: 1;
  preferences: Fields;
  connection: Fields;
  fleets: FleetDefinition[];
}
export const fleetLimit = 1 << 20;
export const localCluster = "release-local";
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const text = (v: unknown, n = 4096): v is string =>
  typeof v === "string" && v.length <= n && !v.includes("\0");
const name = (v: unknown): v is string =>
  typeof v === "string" &&
  namePattern.test(v) &&
  v !== "constructor" &&
  v !== "prototype";
const bool = (v: unknown) => typeof v === "boolean";
function reject(): never {
  throw new Error(
    "Fleet definitions include unsupported settings or local execution instructions.",
  );
}
function obj(v: unknown): v is Fields {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function keys(v: unknown, fields: string[]): asserts v is Fields {
  if (!obj(v) || Object.keys(v).some((k) => !fields.includes(k))) reject();
}
function safeRemote(v: unknown) {
  if (v === "") return true;
  if (!text(v, 1024) || /[?#%\\]/.test(v)) return false;
  if (/^file:\/\/\/workspace\/shared(?:\/[A-Za-z0-9_.-]+)+$/.test(v))
    return !v.split("/").some((s) => s === "." || s === "..");
  try {
    const url = new URL(v);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.href === v &&
      /^\/[A-Za-z0-9_.\/-]+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}
const boolSettings = [
  "preferFleetLaunch",
  "buildkitServer",
  "debCacheServer",
  "imageCacheServer",
  "fleetMcp",
];
const localMounts = [
  "claudeCodeMount",
  "codexMount",
  "ghMount",
  "auggieMount",
  "homeDir",
  "customMounts",
  "customMountHostFolders",
];
const prefs: Record<string, string[]> = {
  general: ["tmuxVimKeys", "showHelpText"],
  browser: ["multipleBrowsersPerFleet", "autoSwitch"],
  theme: ["name"],
  claudeCode: ["statusMod"],
  agent: ["toolSelection"],
};
export function preferences(config: Fields) {
  if (
    config.dotfiles?.autoInstall ||
    config.dotfiles?.repo ||
    config.dotfiles?.installScript ||
    Object.keys(config.codespaces ?? {}).some((k) => config.codespaces[k])
  )
    reject();
  return Object.fromEntries(
    Object.keys(prefs)
      .filter((k) => config[k] !== undefined)
      .map((k) => [k, config[k]]),
  );
}
function checkPreferences(value: Fields) {
  keys(value, Object.keys(prefs));
  for (const [group, settings] of Object.entries(value)) {
    keys(settings, prefs[group]!);
    for (const [key, v] of Object.entries(settings)) {
      if (
        key === "name"
          ? !text(v, 80) || !/^[\w -]*$/.test(v)
          : key === "toolSelection"
            ? !["", "claude", "codex", "auggie", "opencode"].includes(String(v))
            : !bool(v)
      )
        reject();
    }
  }
}
export function portableSettings(raw: Fields, cluster: string) {
  const settings = { ...raw };
  for (const k of localMounts) {
    const v = settings[k];
    if (v && (typeof v !== "object" || Object.keys(v).length)) reject();
    delete settings[k];
  }
  if ("agents" in settings)
    settings.agents = settings.agents.map((a: Fields) => ({
      ...a,
      ...(a.kubeCluster
        ? { kubeCluster: a.kubeCluster === cluster ? localCluster : reject() }
        : {}),
    }));
  checkSettings(settings);
  return settings;
}
function checkSettings(settings: Fields) {
  keys(settings, [...boolSettings, "layoutPresets", "agents", "triggers"]);
  for (const k of boolSettings)
    if (k in settings && !bool(settings[k])) reject();
  const agents = new Set<string>();
  for (const [field, limit] of [
    ["agents", 128],
    ["triggers", 128],
    ["layoutPresets", 64],
  ] as const) {
    if (
      field in settings &&
      (!Array.isArray(settings[field]) || settings[field].length > limit)
    )
      reject();
    const names = new Set<string>();
    for (const item of settings[field] ?? []) {
      if (!obj(item) || !name(item.name) || names.has(item.name)) reject();
      names.add(item.name);
      if (field === "agents") {
        keys(item, [
          "name",
          "command",
          "systemPrompt",
          "backend",
          "kubeCluster",
        ]);
        if (
          !["", "claude", "codex", "auggie", "opencode"].includes(
            item.command ?? "",
          ) ||
          !text(item.systemPrompt ?? "", 16000) ||
          ![0, 1, 2, 3, 4].includes(item.backend ?? 0) ||
          (item.kubeCluster &&
            (item.kubeCluster !== localCluster || item.backend !== 4))
        )
          reject();
        agents.add(item.name);
      } else if (field === "layoutPresets") {
        keys(item, ["name", "layout", "paneCommands"]);
        if (
          !text(item.layout, 512) ||
          !/^[a-zA-Z0-9,{}x\[\]_-]+$/.test(item.layout) ||
          ("paneCommands" in item &&
            (!Array.isArray(item.paneCommands) ||
              item.paneCommands.some((c: unknown) => c !== "")))
        )
          reject();
      } else {
        keys(item, [
          "name",
          "type",
          "agentNames",
          "prompt",
          "cron",
          "webhookName",
          "filterType",
          "regex",
          "jsonPath",
          "jsonValue",
          "disabled",
          "script",
        ]);
        if (
          !["cron", "schedule", "webhook"].includes(item.type) ||
          item.script ||
          !Array.isArray(item.agentNames) ||
          !item.agentNames.length ||
          item.agentNames.some((a: string) => !agents.has(a)) ||
          ("disabled" in item && !bool(item.disabled))
        )
          reject();
        for (const [k, v] of Object.entries(item))
          if (
            !["agentNames", "disabled"].includes(k) &&
            !text(v, k === "prompt" ? 16000 : 2048)
          )
            reject();
      }
    }
  }
}
export function checkDefinitions(
  doc: unknown,
): asserts doc is FleetDefinitions {
  keys(doc, ["format", "preferences", "connection", "fleets"]);
  if (
    doc.format !== 1 ||
    !Array.isArray(doc.fleets) ||
    doc.fleets.length > 256 ||
    Buffer.byteLength(JSON.stringify(doc)) > fleetLimit
  )
    reject();
  checkPreferences(doc.preferences);
  keys(doc.connection, [
    "privileged",
    "defaultBackend",
    "defaultCluster",
    "preferences",
  ]);
  if (
    ![false, true, null].includes(doc.connection.privileged) ||
    ![0, 1, 2, 3, 4].includes(doc.connection.defaultBackend) ||
    ![localCluster, ""].includes(doc.connection.defaultCluster) ||
    !obj(doc.connection.preferences)
  )
    reject();
  const names = new Set<string>();
  for (const f of doc.fleets) {
    keys(f, ["name", "remote", "settings"]);
    if (!name(f.name) || names.has(f.name) || !safeRemote(f.remote)) reject();
    names.add(f.name);
    checkSettings(f.settings);
  }
}
/** Keep privileges and connection-local resources on the destination. Require explicit local
 * agreement for reusable connection preferences the pinned daemon cannot safely replace. */
export function checkConnection(source: Fields, target: Fields) {
  if (!isDeepStrictEqual(source, target))
    throw new Error(
      "The destination Fleet connection preferences or privilege intent require review.",
    );
}
