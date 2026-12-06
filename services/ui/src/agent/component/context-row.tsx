import { contextLimitLabels } from "../model/context-limit.js";

/**
 * One ordinary metadata row; loading and unavailable values stay in the same quiet cell. A context
 * the owner's limit sets says so, while a limit above the model's window is left unmentioned.
 */
export function ContextRow({
  tokens,
  limit,
  flat = false,
}: {
  tokens?: number | undefined;
  limit?: number | undefined;
  flat?: boolean;
}) {
  const cells = (
    <>
      <dt>Context</dt>
      <dd>
        {tokens === undefined
          ? "—"
          : tokens === limit
            ? contextLimitLabels.limited(tokens)
            : `${tokens.toLocaleString("en-US")} tokens`}
      </dd>
    </>
  );
  return flat ? cells : <div>{cells}</div>;
}
