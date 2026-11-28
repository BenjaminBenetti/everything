import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AppDeploymentSettings } from "@everything/settings-contracts";
import { SessionProvider } from "../../session/component/session-provider.js";
import { HttpWorkspaceSettings } from "../adapter/http-workspace-settings.js";
import { AppDeploymentControls } from "../component/app-deployment-controls.js";
import { WorkspaceSettingsProvider } from "../component/workspace-settings-provider.js";

/** Render cached, display-only status through the real Settings and session providers. */
function render(status: AppDeploymentSettings) {
  const client = new QueryClient();
  client.setQueryData(["app-deployment", undefined], status);
  const settings = new HttpWorkspaceSettings({
    request: async () => assert.fail("Unexpected network request"),
  });
  const panel = createElement(WorkspaceSettingsProvider, {
    settings,
    children: createElement(AppDeploymentControls),
  });
  const session = {
    initialize: async () => null,
    signIn: async () => assert.fail("Unexpected sign-in"),
    signOut: async () => {},
  };
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client,
      children: createElement(SessionProvider, { session, children: panel }),
    }),
  );
}

test("Settings shows the active global target and reserves target controls for its owner", () => {
  const remote = { id: "fixture-id", label: "Fixture app cluster" };
  const owner = render({ selected: remote.id, remote, canConfigure: true });
  assert.match(owner, /for all apps use <strong>Fixture app cluster/);
  assert.match(owner, /Test connection/);
  const viewer = render({ selected: "local", remote, canConfigure: false });
  assert.match(viewer, /Local cluster/);
  assert.doesNotMatch(
    viewer,
    /Test connection|Use remote cluster|Use local cluster/,
  );
  const missing = render({
    selected: remote.id,
    remote: null,
    canConfigure: true,
  });
  assert.match(missing, /Unavailable remote cluster/);
});
