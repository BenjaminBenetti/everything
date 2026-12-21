# Fleet folder backup

The [operator workflow](../../../deployment/documentation/backup.md#fleet-folder) saves Fleet's reusable files without interpreting definitions, remote addresses, login mount preferences or worker records. Fleet owns the meaning of those bytes. The pinned release is 3.2.0-beta. Recheck its path and locking conventions when changing the pin.

## Transfer boundary

The chart sets Fleet's home to `/fleet`. The enrolled Everything process is the only container that mounts it. Only `/fleet/.fleet` participates. Files beside it, including the machine's kubeconfig, Docker login and SSH files, are outside the traversal. The catalog writes an ordinary `fleet-definitions/.fleet/` tree in the existing private projection. It can hold `state.json`, `config.json`, non-JSON data, new settings files, subdirectories or nothing.

`src/backup/model/fleet-files.ts` defines the exclusions. Capture skips them before opening them. The receiver rejects them even in a correctly encrypted file. Restore leaves existing local entries and their parent directories in place.

| Scope | Local entries |
| --- | --- |
| Root of the Fleet folder | `bin`, `kube`, `sync`, `workspaces`, `ssh-agent`, `server.version`, `mcp.port` and `ssh.port` |
| Runtime | `automation/watch.json`, live sockets, names ending in `.sock`, `.socket`, `.pid` or `.lock` |
| Login and machine identity | `mcp.token`, `mcp.env`, `gateway_session.json`, `armada.json`, `daemon_id`, `incarnation.json`, `kube_clusters.json` and `kubeconfig`, including hidden copies and dot or dash suffixes |
| Other login paths | `.aws`, `.kube`, `.docker`, `.ssh`, `.codex`, `.claude`, `.config/gh`, `.netrc`, `.git-credentials`, `credentials.json`, `auth.json`, `.env`, `token`, `access_token`, `access-token` and names ending in `.token` |
| Logs, caches and recovery copies | `logs`, `backup`, `backups`, `cache` and `caches` including hidden variants, `*.log` and its dot or dash rotations, and `config.json.unreadable-*` |

The filter recognizes paths. It cannot redact secrets embedded in arbitrary files or predict what an imported automation will do. Import only trusted backups. The checked release files in `bin` and the destination connection, including its privilege choice, never come from the archive. Normal startup applies this installation's gateway to `config.json` and configures its cluster connection. It can rewrite configuration or retain an unreadable copy, just as after any other restart. References inside opaque state, including source paths, cluster IDs and worker metadata, can require attention on a new installation. The transfer does no worker provisioning, deletion or reconciliation.

## Private transport

The coordinator retains its existing store name, review, session binding, authorization, archive integrity checks and encrypted formats. The catalog and the saved-state host share the existing private Unix socket. Only the host knows the live root. Capture, inspection and activation require the current writer hold ID. The sender gives a single UTF-8 component and size per entry over the socket. The receiver creates a new private tree without applying source ownership or modes. The caller cannot select a command, root, daemon address or path outside that tree.

Linux directory descriptors pin traversal. The reader checks mount IDs, entry types, link counts, identity and file stability. Links, special files, nested mounts and invalid names fail the transfer. New files are 0600 and directories 0700. Replacement requires writable portable directories and same-volume renames. The transfer enforces the archive's content, entry, path metadata, depth and path length bounds and checks for 64 MiB of free space beyond each incoming member. No separate definition count or JSON size limit applies to folder backups.

## Writer lifetime and recovery

1. The host holds Fleet's native `spawn.lock` through startup, backoff, transfers and ordinary client shutdown. Only the enrolled parent supervises fleetd. The ordinary API and tools still drain through the workspace maintenance gate. Readiness checks the holder. Review hashes the sorted names, types, sizes and contents of portable entries with Fleet running. Replacing rechecks that review.
2. For a transfer, cancel startup and retries, stop the child and await its exit. After the 20-second grace period the supervisor sends SIGKILL and still waits. The host also takes `server.lock` before reading for export or installing anything. A competing holder has five seconds to leave. The host never trusts a PID from disk. A failed capture restarts the original setup.
3. Restore stages Fleet last. While stopped, recheck the destination digest and stream a synced candidate into `/fleet/.everything-fleet-next`. The original remains live on disk. Reject conflicts with local files before voting. Cleanup after an unsuccessful copy or an abort removes the candidate and resumes the original startup path.
4. Only the coordinator's durable commit allows retirement. The synced `/fleet/.everything-fleet-decision` records `copying`, `ready`, `retiring`, `installing` or `installed`. Move the old portable entries into `/fleet/.everything-fleet-previous` before installing any new entries. Use same-volume renames and sync both directories. Keep the root and native lock inodes fixed. Clean up both staging directories before clearing the decision and restarting Fleet.
5. On restart, a pending decision keeps Fleet offline and the ordinary API fenced. The coordinator can repeat the same decision after any partial set of moves or a lost reply. A mismatched ID or a rollback after retirement fails closed. Resolve storage and retry coordinator recovery before reopening writers. Never delete the decision or either generation by hand.

## Older archives

Only a standalone `fleet-definitions/definitions.json` selects the legacy RPC reader. It keeps its original validation, document limits, local connection checks and worker conflict rules. Unknown or mixed layouts fail. The compatibility path also understands earlier staged decisions. New captures, probes and folder imports never need a live Fleet protocol connection.

## Verification

Run the Fleet tests in `services/everything/src/backup/test` and the [isolated Settings transfer](../../../deployment/documentation/backup.md#verification). The supervisor tests use a synthetic child, native file locks and a private Unix socket. They verify actual exit before copying, crash backoff, startup cancellation, rollback and the bytes read by the next process.
