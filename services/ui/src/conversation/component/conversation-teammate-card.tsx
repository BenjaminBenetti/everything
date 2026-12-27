import type { Agent } from "@everything/agent-contracts";
import { IconButton } from "@everything/ui/button";
import { Pencil } from "lucide-react";
import type { MainActivity } from "../model/main-activity.js";
import { TeammatePresence } from "./teammate-presence.js";
import { effortLabels } from "../../agent/model/inference-options.js";
import { providerOptions } from "../../provider/model/provider-options.js";
import { ContextRow } from "../../agent/component/context-row.js";
import { useContextBudget } from "../../agent/hook/use-context-budget.js";
import { ReadbackToggle } from "../../readback/component/chat-readback.js";

/**
 * Show teammate details with an animated background indicator only while its count is positive; the
 * avatar blinks at rest, thinks while the main teammate works, and watches while only monitors run.
 */
export function ConversationTeammateCard({
  agent,
  activity,
  backgroundCount,
  onEdit,
}: {
  agent: Agent;
  activity: MainActivity;
  backgroundCount: number;
  onEdit: () => void;
}) {
  const context = useContextBudget(agent);
  return (
    <aside
      className="chat-teammate-card"
      aria-label={`${agent.name} teammate info`}
    >
      <div className="chat-teammate-identity">
        <TeammatePresence agent={agent} activity={activity} resting="idle" />
        <h1>{agent.name}</h1>
        <IconButton label={`Edit ${agent.name}`} onClick={onEdit}>
          <Pencil aria-hidden="true" />
        </IconButton>
      </div>
      {agent.inference ? (
        <dl className="chat-teammate-model">
          <div>
            <dt>Provider</dt>
            <dd>{providerOptions[agent.inference.provider].title}</dd>
          </div>
          <div>
            <dt>Model</dt>
            <dd>{agent.inference.model}</dd>
          </div>
          <div>
            <dt>Effort</dt>
            <dd>{effortLabels[agent.inference.effort]}</dd>
          </div>
          <ContextRow tokens={context} limit={agent.inference.contextLimit} />
        </dl>
      ) : (
        <p className="chat-teammate-setup">
          Choose a model to start messaging.
        </p>
      )}
      <ReadbackToggle />
      {backgroundCount > 0 && (
        <p
          className="chat-teammate-background"
          role="status"
          aria-label="Active background teammates"
        >
          <span className="chat-teammate-background-dot" aria-hidden="true" />
          {backgroundCount} background
        </p>
      )}
    </aside>
  );
}
