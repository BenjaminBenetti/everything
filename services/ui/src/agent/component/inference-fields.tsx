import { useEffect, useId, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { ProviderId } from "@everything/provider-contracts";
import {
  isActiveProvider,
  type InferenceEffort,
  type InferenceSelection,
  type InferenceSpeed,
} from "@everything/provider-contracts/inference";
import { Button } from "@everything/ui/button";
import { Select } from "@everything/ui/select";
import { Switch } from "@everything/ui/switch";
import {
  useProviderConnections,
  useProviders,
} from "../../provider/component/provider-connections-context.js";
import { providerOptions } from "../../provider/model/provider-options.js";
import { useSession } from "../../session/component/session-provider.js";
import {
  effortLabels,
  effortUnsupported,
  fastModeLabels,
  speedLabels,
} from "../model/inference-options.js";
import {
  isSupportedDraft,
  speedControl,
  unsupportedDraftEffort,
  withContextLimit,
  withModel,
  withProvider,
  type InferenceDraft,
} from "../model/inference-draft.js";
import {
  contextLimitChoices,
  contextLimitLabels,
  contextLimitUnused,
} from "../model/context-limit.js";

/**
 * Keep model settings collapsed, explain required selections, and offer active providers and the
 * settings the chosen model supports, including Fast mode and Ultrafast only where they are offered,
 * and a context limit below the model's own window for any provider.
 */
export function InferenceFields({
  value,
  saved,
  required = false,
  disabled,
  initiallyOpen = false,
  children,
  onChange,
  onValidityChange,
}: {
  value: InferenceDraft;
  saved: InferenceSelection | null;
  required?: boolean;
  disabled: boolean;
  initiallyOpen?: boolean;
  children?: ReactNode;
  onChange: (value: InferenceDraft) => void;
  onValidityChange: (valid: boolean) => void;
}) {
  const fieldId = useId();
  const providers = useProviders();
  const connections = useProviderConnections();
  const { profile } = useSession();
  const active = (providers.data ?? []).filter(isActiveProvider);
  const connection = active.find((item) => item.provider === value.provider);
  const models = useQuery({
    queryKey: [
      "provider-models",
      profile?.subject,
      value.provider,
      connection?.verifiedAt,
      connection?.baseUrl,
    ],
    queryFn: ({ signal }) =>
      connections.models(value.provider as ProviderId, signal),
    enabled: !!connection,
    staleTime: 0,
    retry: false,
  });
  const model = models.data?.find((item) => item.id === value.model);
  const providerName = value.provider
    ? providerOptions[value.provider].title
    : "";
  const modelName = (model?.name ?? value.model) || "Choose a model";
  const effortName =
    value.effort === "off"
      ? "Default"
      : value.effort
        ? effortLabels[value.effort]
        : "";
  const paidSpeed = value.speed !== "standard" ? value.speed : undefined;
  const speedName = paidSpeed ? speedLabels.summary[paidSpeed] : "";
  const limitName =
    value.contextLimit !== undefined
      ? contextLimitLabels.summary(value.contextLimit)
      : "";
  const selectionSummary = value.provider
    ? [providerName, modelName, effortName, speedName, limitName]
        .filter(Boolean)
        .join(" · ")
    : required
      ? "Choose a model (required)"
      : "Not set";
  const valid =
    !!connection && !models.isError && isSupportedDraft(value, model);
  useEffect(() => onValidityChange(valid), [valid, onValidityChange]);
  const unavailable = !!value.provider && !providers.isPending && !connection;
  const speed = speedControl(value.speed, model);
  const unsupportedEffort = unsupportedDraftEffort(value, model);
  const limit = value.contextLimit ?? null;
  const limits = contextLimitChoices(model, limit);

  /** Changing providers clears every dependent setting instead of silently retaining an invalid choice. */
  function changeProvider(provider: ProviderId | ""): void {
    onChange(withProvider(value, provider));
  }

  /** Use this model's supported default effort, with Fast mode off, when choosing a different model. */
  function changeModel(id: string): void {
    onChange(
      withModel(
        value,
        id,
        models.data?.find((item) => item.id === id),
      ),
    );
  }

  return (
    <details className="teammate-inference" open={initiallyOpen}>
      <summary className="teammate-inference-summary">
        <span className="teammate-inference-title">Model settings</span>
        <span className="teammate-inference-selection" title={selectionSummary}>
          {value.provider ? (
            <>
              <span className="teammate-inference-value">{providerName}</span>
              <span aria-hidden="true">·</span>
              <span className="teammate-inference-value">{modelName}</span>
              {effortName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="teammate-inference-effort">
                    {effortName}
                  </span>
                </>
              )}
              {speedName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="teammate-inference-effort">{speedName}</span>
                </>
              )}
              {limitName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="teammate-inference-effort">{limitName}</span>
                </>
              )}
            </>
          ) : (
            <span className="teammate-inference-value">{selectionSummary}</span>
          )}
        </span>
        <ChevronRight
          className="teammate-inference-chevron"
          aria-hidden="true"
        />
      </summary>
      <fieldset
        className="teammate-inference-fields"
        aria-label="Model settings"
        disabled={disabled}
      >
        {children}
        <div className="field">
          <label htmlFor={`${fieldId}-provider`}>Provider</label>
          <Select
            id={`${fieldId}-provider`}
            label="Provider"
            required={required}
            value={connection ? value.provider : ""}
            onValueChange={(provider) =>
              changeProvider(provider as ProviderId | "")
            }
            disabled={disabled || providers.isPending || providers.isError}
            placeholder={
              providers.isPending ? "Loading providers…" : "Choose a provider"
            }
            options={[
              { value: "", label: "Choose a provider" },
              ...active.map((item) => ({
                value: item.provider,
                label: providerOptions[item.provider].title,
              })),
            ]}
          />
        </div>
        {providers.isError ? (
          <p className="form-error" role="alert">
            Could not load providers.{" "}
            <Button variant="light" onClick={() => void providers.refetch()}>
              Try again
            </Button>
          </p>
        ) : (
          !providers.isPending &&
          active.length === 0 && (
            <p className="muted">
              Connect and check a provider in Model providers to choose a model
              for this teammate.
            </p>
          )
        )}
        {unavailable && saved && (
          <p className="form-error" role="status">
            The saved provider, {providerOptions[saved.provider].title}, is
            unavailable. Reconnect it in Model providers or choose another
            provider.
          </p>
        )}
        <div className="field">
          <label htmlFor={`${fieldId}-model`}>Model</label>
          <Select
            id={`${fieldId}-model`}
            label="Model"
            required={required}
            value={model ? value.model : ""}
            onValueChange={changeModel}
            disabled={
              disabled || !connection || models.isPending || models.isError
            }
            placeholder={
              connection && models.isPending
                ? "Loading models…"
                : "Choose a model"
            }
            options={[
              { value: "", label: "Choose a model" },
              ...(models.data ?? []).map((item) => ({
                value: item.id,
                label: item.name,
              })),
            ]}
          />
        </div>
        {connection && models.isError && (
          <p className="form-error" role="alert">
            Could not load models. {models.error.message}{" "}
            <Button variant="light" onClick={() => void models.refetch()}>
              Retry models
            </Button>
          </p>
        )}
        {connection && models.isSuccess && models.data.length === 0 && (
          <p role="status" className="muted">
            This provider has no available models. Check its settings in Model
            providers.
          </p>
        )}
        {connection && models.isSuccess && value.model && !model && (
          <p role="status" className="form-error">
            The saved model is unavailable. Choose another model.
          </p>
        )}
        <div className="field">
          <label htmlFor={`${fieldId}-effort`}>Effort level</label>
          <Select
            id={`${fieldId}-effort`}
            label="Effort level"
            required={required}
            describedBy={`${fieldId}-effort-hint`}
            value={
              model && value.effort && model.efforts.includes(value.effort)
                ? value.effort
                : ""
            }
            onValueChange={(effort) =>
              onChange({
                ...value,
                effort: effort as InferenceEffort | "",
              })
            }
            disabled={disabled || !model || !connection || models.isError}
            placeholder="Choose an effort level"
            options={[
              { value: "", label: "Choose an effort level" },
              ...(model?.efforts ?? []).map((effort) => ({
                value: effort,
                label: effortLabels[effort],
              })),
            ]}
          />
          <small id={`${fieldId}-effort-hint`}>
            {model?.efforts.length === 1 && model.efforts[0] === "off"
              ? model.effortSource === "unknown"
                ? "The provider doesn’t list effort levels for this model, so it uses the provider’s default effort."
                : "This model does not expose an adjustable effort level."
              : "Higher effort can improve complex work and take more time."}
          </small>
        </div>
        {unsupportedEffort && (
          <p role="status" className="form-error">
            {effortUnsupported(effortLabels[unsupportedEffort])}
          </p>
        )}
        {connection && speed.kind === "menu" && (
          <div className="field">
            <label htmlFor={`${fieldId}-speed`}>{speedLabels.field}</label>
            <Select
              id={`${fieldId}-speed`}
              label={speedLabels.field}
              describedBy={`${fieldId}-speed-hint`}
              value={value.speed}
              onValueChange={(choice) =>
                onChange({ ...value, speed: choice as InferenceSpeed })
              }
              disabled={disabled || models.isError}
              placeholder={speedLabels.placeholder}
              options={speed.choices.map(({ speed: choice, offered }) => ({
                value: choice,
                label: offered
                  ? speedLabels.options[choice]
                  : `${speedLabels.options[choice]} (${speedLabels.unavailable})`,
                disabled: !offered,
              }))}
            />
            <small id={`${fieldId}-speed-hint`}>{speedLabels.warning}</small>
          </div>
        )}
        {connection && speed.kind === "switch" && (
          <Switch
            className="teammate-inference-speed"
            label={fastModeLabels.switch}
            description={fastModeLabels.warning}
            checked={value.speed === "fast"}
            disabled={disabled || models.isError}
            onChange={(fast) =>
              onChange({ ...value, speed: fast ? "fast" : "standard" })
            }
          />
        )}
        {speed.unsupported && (
          <p role="status" className="form-error">
            {speed.kind === "menu"
              ? speedLabels.unsupported[speed.unsupported]
              : fastModeLabels.unsupported}
          </p>
        )}
        {connection && model && (
          <div className="field">
            <label htmlFor={`${fieldId}-context`}>
              {contextLimitLabels.field}
            </label>
            <Select
              id={`${fieldId}-context`}
              label={contextLimitLabels.field}
              describedBy={`${fieldId}-context-hint`}
              value={limit === null ? "" : String(limit)}
              onValueChange={(choice) =>
                onChange(
                  withContextLimit(
                    value,
                    choice === "" ? null : Number(choice),
                  ),
                )
              }
              disabled={disabled || models.isError}
              placeholder={contextLimitLabels.full(model)}
              options={[
                { value: "", label: contextLimitLabels.full(model) },
                ...limits.map((tokens) => ({
                  value: String(tokens),
                  label: contextLimitLabels.option(tokens),
                })),
              ]}
            />
            <small id={`${fieldId}-context-hint`}>
              {contextLimitUnused(model, limit)
                ? contextLimitLabels.unused
                : contextLimitLabels.hint}
            </small>
          </div>
        )}
      </fieldset>
    </details>
  );
}
