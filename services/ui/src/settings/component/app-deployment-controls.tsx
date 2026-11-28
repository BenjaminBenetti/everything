import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@everything/ui/button";
import { Select } from "@everything/ui/select";
import { useSession } from "../../session/component/session-provider.js";
import { useWorkspaceSettings } from "./workspace-settings-provider.js";

/** Select a preconfigured cluster without bringing infrastructure credentials into the browser. */
export function AppDeploymentControls() {
  const api = useWorkspaceSettings();
  const { profile } = useSession();
  const queries = useQueryClient();
  const key = ["app-deployment", profile?.subject];
  const status = useQuery({
    queryKey: key,
    queryFn: () => api.deployment(),
    enabled: !!profile,
    retry: false,
  });
  const [choice, choose] = useState<string>();
  const action = useMutation({
    mutationFn: (change: { id: string; activate: boolean }) =>
      api.deployment(change),
    onSuccess: (saved) => queries.setQueryData(key, saved),
  });
  const current = status.data;
  if (!current)
    return (
      <p role="status">
        {status.isPending
          ? "Reading app deployment configuration…"
          : "Couldn’t read app deployment configuration."}
      </p>
    );
  const label =
    current.selected === "local"
      ? "Local cluster"
      : current.selected === current.remote?.id
        ? current.remote.label
        : "Unavailable remote cluster";
  const id = choice ?? current.selected;
  const options = [
    { value: "local", label: "Local cluster" },
    ...(current.remote
      ? [{ value: current.remote.id, label: current.remote.label }]
      : []),
  ];
  return (
    <div className="settings-status">
      <p>
        New builds, publishes and deployments for all apps use{" "}
        <strong>{label}</strong>. Running releases keep their cluster and
        visibility.
      </p>
      {current.canConfigure ? (
        <>
          {!current.remote && (
            <p>
              Install a remote app cluster profile to make it available here.
            </p>
          )}
          <Select
            label="App deployment target"
            placeholder="Select a cluster"
            value={id}
            options={options}
            disabled={action.isPending}
            onValueChange={(value) => {
              choose(value);
              action.reset();
            }}
          />
          {id !== "local" && (
            <Button
              variant="light"
              disabled={action.isPending}
              onClick={() => action.mutate({ id, activate: false })}
            >
              Test connection
            </Button>
          )}
          <Button
            disabled={action.isPending || id === current.selected}
            onClick={() => action.mutate({ id, activate: true })}
          >
            {id === "local" ? "Use local cluster" : "Use remote cluster"}
          </Button>
          {action.isPending && (
            <p role="status">Checking app deployment configuration…</p>
          )}
          {action.isError && (
            <p role="alert">
              Couldn’t verify the target. Check the installation’s operator and
              network settings.
            </p>
          )}
          {action.data?.problem && <p role="alert">{action.data.problem}</p>}
          {action.isSuccess && !action.data.problem && (
            <p role="status">
              {action.variables.activate
                ? "Deployment target saved."
                : "Connection verified."}
            </p>
          )}
        </>
      ) : (
        <p>The installation’s deployment owner can change this setting.</p>
      )}
    </div>
  );
}
