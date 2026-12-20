import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  prependHistory,
  refreshHistory,
  type HistoryPage,
} from "../model/message-history.js";

/** Merge a polling view with earlier pages fetched on demand, scoped to the mounted chat. */
export function useMessagePages<T extends { readonly id: string }>(
  latest: HistoryPage<T> | undefined,
  readEarlier: (cursor: string) => Promise<HistoryPage<T>>,
) {
  const [history, setHistory] = useState<HistoryPage<T>>();
  useEffect(() => {
    setHistory((current) =>
      latest ? refreshHistory(current, latest) : undefined,
    );
  }, [latest]);
  const older = useMutation({
    mutationFn: readEarlier,
    retry: false,
    /** Ignore a response if a disjoint live refresh replaced its pagination boundary. */
    onSuccess: (page, cursor) =>
      setHistory((current) =>
        current?.nextCursor === cursor
          ? prependHistory(current, page)
          : current,
      ),
  });
  // Detach obsolete requests and errors when the live chat has no earlier messages.
  useEffect(() => {
    if (!latest?.nextCursor) older.reset();
  }, [latest?.nextCursor, older.reset]);
  return { history, older };
}
