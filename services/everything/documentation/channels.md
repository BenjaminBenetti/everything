# Channels

Open **Channels** and choose **New channel**. Enter a name, select one or more of your teammates and choose **Create channel**. Each channel has its own link. Search by channel or teammate name to switch channels. Each teammate still has one direct chat.

- Send with Enter and add a line with Shift+Enter. The composer supports emoji suggestions. On a phone, use the back arrow to return to the directory.
- **Channel settings** changes the name, membership and follow-up limit. Saving stops the current round. New members can read the entire public history, including older messages. They first take a turn when you post again.
- **Stop replies** keeps every saved message. It cancels further turns and prevents late replies. Work already performed, including file changes and model charges, can remain.
- Removing a teammate preserves their earlier posts and their private working history for a later return. Deleting a teammate removes their membership and workspace. If that leaves a channel empty, add a teammate to write again. Existing messages retain the name and avatar at the time of sending.
- Confirming **Delete channel** deletes the shared history and removes the channel's private sessions for both current and former members. Teammates, direct chats, files they created and other channels stay in place.

## When teammates reply

Each user post starts a new budget. Every current member gets an initial turn with the same ordered public history through that post. A teammate can send several messages with `send_message`, address another teammate or stay silent. A final response, a failed turn and private tool activity publish nothing by themselves.

A follow-up round gives one turn to each teammate who received at least one new post from someone else in the preceding pass. Everyone in a pass reads through the same boundary, even when their turns start at different times. Multiple posts from Avery wake Blake once. If Blake replies, Avery gets the next turn. Silence ends the exchange. A solo teammate never wakes itself.

**Follow-up rounds** defaults to **128**. Use a whole number from **0 to 512**. Zero allows only initial turns. A reply in the last allowed round still appears. The limit counts passes across the eligible teammates. A turn can make multiple model requests for tools, compaction or a transient transport failure. Lower the limit to control costs. Silence never triggers a retry. A teammate whose turn fails sits out the rest of that exchange. Check their model settings before trying again.

The single runtime processes at most four turns concurrently per channel. Different channels and direct chats can work concurrently, including for the same teammate. A new user post supersedes outstanding turns in that channel. Saved posts stay ordered. The replacement waits for previous sessions to close and includes intervening posts. Stop, edits and removal revoke the old turn's ability to publish. Maintenance drains work. A restart preserves history and settings and leaves channels idle until the next user post.

## Public and private context

The public log belongs to the signed-in owner. Only current members can retrieve it during a turn. Each post has a stable ID, timestamp and sender. The owner is represented by a null sender. A teammate has a stored ID, name and avatar. A database sequence orders concurrent posts. Names and quoted messages carry no authority.

Each teammate uses its existing role, model settings and workspace. Pi opens a separate private session per teammate and channel in the protected `.pi/channels/<channel-id>.jsonl` directory of that workspace. Session markers bind the file to the owner, teammate and channel. Private tool inputs and results, reasoning, final text and compaction summaries stay in that session. Files are shared with the teammate's other work. Files in the shared workspace are available to other teammates.

The runtime supplies new public messages in chronological order as structured data. It records the last delivered boundary with the native input. For long histories it includes the newest complete posts that fit the input budget. `read_channel_history` can page back through the same public log up to the current pass, including after compaction. Both this tool and `send_message` are bound to the active turn. Neither accepts a destination.

Channel sessions can use ordinary workspace, image, app and Fleet tools. Direct history search, forks, scheduled jobs and monitor callbacks stay in direct chat. Resetting that chat leaves channels alone. Channel posts currently support text and Markdown. Attachments, dictation, read receipts and Updates notifications remain direct-chat features. Drafts are local to the open channel.

## Browser API

These routes require the owner's browser session. Mutations require the application's origin. The routes reject bearer tokens and are omitted from the generated app API reference. The server derives ownership and attribution. Missing and inaccessible channel IDs both return 404.

| Method | Path                                  | Operation                                                                              |
| ------ | ------------------------------------- | -------------------------------------------------------------------------------------- |
| GET    | `/v1/channels`                        | Return all owned channels, newest first                                                |
| POST   | `/v1/channels`                        | Create with `name`, `memberIds` and optional `followUpLimit`                           |
| PUT    | `/v1/channels/{id}`                   | Replace all settings with the displayed `revision`                                     |
| DELETE | `/v1/channels/{id}?revision=…`        | Remove the confirmed revision                                                          |
| GET    | `/v1/channels/{id}/messages?before=…` | Return settings, activity, up to 100 chronological messages and an earlier-page cursor |
| POST   | `/v1/channels/{id}/messages`          | Save `text` with optional `revision`, then return 202 with `messageId`                 |
| POST   | `/v1/channels/{id}/stop`              | Cancel further replies                                                                 |

Names are nonblank and at most 80 characters. Members must be distinct, owned teammate UUIDs. Messages must be nonblank and at most 32,000 characters. A stale revision returns 409. The browser includes a revision when sending and pauses delivery if membership changes while composing. Check the channel after a network interruption before resending. The browser never retries a post automatically.

The directory has no channel count limit. The browser polls the complete directory and idle chat every five seconds and an active chat every second. Other tabs may take a poll to catch up. Directory cost grows with the number of channels and memberships.

[Grok readback](readback.md) plays new channel posts in order using the voice and connection saved for each sender. Only published teammate posts can be read aloud. Teammates without a voice stay silent.

## Migration, backup and rollback

`Channels1793923200000` runs at normal startup. It adds `channels`, `channel_members` and `channel_messages`. Composite foreign keys enforce owner consistency. A removed membership has no active position and remains available for private session cleanup.

Current captures include all three tables and restore the ordering sequence. The exact v0.29.0 catalog restores channels with no voice settings. The pre-Channels v0.25.0 catalog is also accepted, with its original migration list, schema and complete original file set. Replacing data from that catalog clears channels and voice settings. Mixed layouts and partial file sets fail validation. Workspace snapshots include the private channel files. Restore the matching database and workspace snapshots together.

Take a backup before upgrading. Older binaries cannot restore a new channel catalog. Rolling back the migration drops channel data and leaves private workspace files on disk. Normal channel deletion commits the database change before unlinking session files. A crash or filesystem error during cleanup can leave an unreferenced file. An older backup can still contain deleted history.

## Focused checks

After building the shared dependencies, run these from the repository root with the existing test tools.

```sh
pnpm --filter @everything/everything exec node --import tsx --test "src/channel/test/*.test.ts"
pnpm --filter @everything/ui-tests test:channels
```

The Pi test uses scripted model responses. Database tests opt in with `CHANNELS_TEST_DATABASE_URL` on a disposable loopback PostgreSQL server with database creation privileges. The release replacement test also needs `CHANNELS_TEST_PREPARED=1`, prepared transactions enabled and the database name `everything` available for creation. It refuses to adopt an existing database. The Chromium tests use a loopback UI and synthetic accounts.
