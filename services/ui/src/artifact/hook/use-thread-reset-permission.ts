import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  ArtifactSummary,
  ThreadResetPermissionInput,
} from "@everything/artifact-contracts";
import {
  useArtifactLibrary,
  useArtifactQueryKey,
} from "../component/artifact-library-provider.js";

/** Apply the server's acknowledgement only to the reviewed release, then refresh even on conflict. */
export function useThreadResetPermission(id: string) {
  const library = useArtifactLibrary();
  const queryKey = useArtifactQueryKey();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (input: ThreadResetPermissionInput) =>
      library.setThreadResetPermission(id, input),
    retry: false,
    onMutate: () => cache.cancelQueries({ queryKey }),
    onSuccess: async (_, { release, allowed }) => {
      await cache.cancelQueries({ queryKey });
      cache.setQueryData<readonly ArtifactSummary[]>(queryKey, (items) =>
        items?.map((app) =>
          app.id === id && app.release === release
            ? { ...app, threadResetPermission: allowed ? "allowed" : "pending" }
            : app,
        ),
      );
    },
    onSettled: () => cache.invalidateQueries({ queryKey }),
  });
}
