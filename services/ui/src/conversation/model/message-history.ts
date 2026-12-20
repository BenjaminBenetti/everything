/** Only the stable message ID and page boundary are needed to merge either kind of history. */
export interface HistoryPage<T> {
  readonly messages: readonly T[];
  readonly nextCursor: string | null;
}

/** Merge live messages while retaining loaded history; a disjoint refresh resets pagination to avoid gaps. */
export function refreshHistory<T extends { readonly id: string }>(
  current: HistoryPage<T> | undefined,
  latest: HistoryPage<T>,
): HistoryPage<T> {
  const incoming = new Set(latest.messages.map((message) => message.id));
  if (!current?.messages.some((message) => incoming.has(message.id)))
    return latest;
  return {
    messages: [
      ...current.messages.filter((message) => !incoming.has(message.id)),
      ...latest.messages,
    ],
    nextCursor: current.nextCursor,
  };
}

/** Prepend a historical page without duplicating messages fetched by a concurrent refresh. */
export function prependHistory<T extends { readonly id: string }>(
  current: HistoryPage<T>,
  older: HistoryPage<T>,
): HistoryPage<T> {
  const existing = new Set(current.messages.map((message) => message.id));
  return {
    messages: [
      ...older.messages.filter((message) => !existing.has(message.id)),
      ...current.messages,
    ],
    nextCursor: older.nextCursor,
  };
}
