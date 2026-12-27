# Read teammate replies aloud with Grok

## Choose a voice

Open **Edit teammate**, expand **Model settings** and select **Voice**. The voice works with any chat provider. A teammate using Claude, for example, can speak with a Grok AI voice. Voice changes save separately from the teammate’s name, avatar, model and instructions. Saving or canceling returns you to **Voice** in the expanded settings with your other edits intact.

1. In **Model providers**, connect **Grok** with your plan or **Grok API** with an xAI API key. **Voice** shows your selected connection, for example **Grok plan · Connected**. If both are available, choose **Grok plan** or **Grok API · xAI key**. Everything uses only that choice until you change it.
2. **Connected** confirms that the connection was verified. Pick a voice and select **Preview** to check speech access and hear a short fixed sample. After a successful preview, select **Save voice**. If the preview expires, play it again. A failed speech request leaves the chat connection and model alone.
3. **Skip actions** starts on. It skips single-asterisk emphasis such as `*waves*`, including ordinary emphasis such as `*really*` and any speech cues inside it. Turn it off to hear both. Bold text, underscores, list items and visible link labels remain readable. Playback omits emoji, inline and fenced code, images, raw URLs and HTML. Emoji stay visible in chat. Everything skips replies with only emoji, actions to skip, punctuation or speech cues without contacting Grok.

**Remove voice** clears this teammate’s selection. Saving a preference, browsing voices and polling for new replies never synthesize speech.

## Listen in a chat

Select the speaker next to **Attach files** in a direct chat or beside **Send** in a channel to read new replies aloud. Select it again to stop playback, cancel pending audio and turn listening off for this chat. During playback, use **Pause playback** or **Resume playback** beside the speaker to keep your place.

**Volume:** Right-click the speaker, press and hold it on a touch screen, or focus it and press **Shift+F10**. Adjust the slider to change the volume of replies and voice previews in this browser. A setting of 0% silences the sound but leaves listening on, so speech requests can still count toward usage. Tap the speaker once to stop listening.

In a channel, each new post uses the sender’s saved voice and connection. Teammates without a voice stay silent. If no one has a voice, the speaker points you to **Edit teammate → Model settings → Voice**. If a saved connection is unavailable, reconnect it in **Model providers** or explicitly choose and preview a different connection in **Voice**.

Listening starts after a fresh check of the latest saved messages. Earlier pages, your own messages and replies already present at that check stay silent. Playback follows publication order, one reply at a time. A gap in the latest page or more than 20 waiting replies stops listening. Turn the speaker on again to listen for new replies.

Listening is off by default, including after reload. Changing chats, hiding the page, signing out, resetting the chat or starting dictation stops playback. The browser needs Web Audio and Web Locks in a secure context. Only one tab on the same origin can listen at once. If the browser interrupts audio, use **Tap to resume**.

## Expressive replies

While the speaker is on, the teammate gets a short system instruction at the start of each new turn, including reminders and follow-ups. It asks the teammate to use optional Grok speech cues sparingly in natural replies. In a channel, only teammates with a voice in that channel get the instruction. It stays out of other chats, private work, saved instructions and message history. Pausing keeps listening on. Stopping removes the instruction from the next turn. A turn already in progress keeps its original instructions.

Choosing or previewing a voice leaves listening off. Switching listening on or off never starts a model turn or contacts Grok.

For example, a teammate can send `Wait… [pause] <whisper>Did you hear that?</whisper> *leans in*`. The chat shows “Wait… Did you hear that? *leans in*”. With **Skip actions** on, Grok receives `Wait… [pause] <whisper>Did you hear that?</whisper>`.

Everything recognizes only the following [Grok speech tags](https://docs.grok.com/developers/model-capabilities/audio/text-to-speech#speech-tags) from the [voice API](https://docs.grok.com/developers/rest-api-reference/inference/voice).

- Inline cues are `[pause]`, `[long-pause]`, `[hum-tune]`, `[laugh]`, `[chuckle]`, `[giggle]`, `[cry]`, `[tsk]`, `[tongue-click]`, `[lip-smack]`, `[breath]`, `[inhale]`, `[exhale]` and `[sigh]`.
- Paired styles are `soft`, `whisper`, `loud`, `build-intensity`, `decrease-intensity`, `higher-pitch`, `lower-pitch`, `slow`, `fast`, `sing-song`, `singing` and `emphasis`. Use lowercase names without attributes. Close each style in reverse order, as in `<slow><soft>Goodnight.</soft></slow>`.

Chat history, notifications, Updates and search excerpts hide recognized markers in teammate prose and keep the words they surround. Your own messages stay unchanged. To show a literal example, use backticks or escape the opening bracket. Code, link and image syntax, filenames, unknown controls and mismatched styles stay literal. Decoded entities and text assembled from separate Markdown elements cannot activate speech cues.

## Privacy and usage

**Previews and playback may use plan allowances or incur API charges.** API usage is billed separately from a Grok plan. Playing a reply sends its speech text to Grok, including when another provider wrote it. A long reply is split into parts of up to 1,500 Unicode characters, including any cues. Styles close and reopen across parts. Each part contains readable content and is requested only when it is time to play it. Stopping cancels pending requests, but a request that reached Grok may already count toward usage. There is no automatic synthesis retry or switch to another connection.

Everything stores the chosen connection type, voice ID, display name and Skip actions setting per owner and teammate. Messages keep their original Markdown in the existing history. Audio is held in memory for playback and is never saved in Everything. Requests identify the saved reply. The browser never needs a provider key, a remote audio URL or an extra copy of the chat log.

The browser signals which chat is listening to the single Everything runtime. The runtime keeps this in memory for up to 30 seconds after the last successful signal. The open page renews it every 10 seconds and asks to clear it on stop. If the page disappears or loses its connection, a turn may still get the instruction until expiry. The server never starts playback on its own. A restart, a change to the channel or voice settings, or a failed renewal ends listening. Turn it on again to resume.

Sending immediately after a toggle waits briefly for setup or cancellation. Setup has a four-second deadline and cancellation has a one-second deadline. If listening fails, the chat shows a playback notice and you can still send written messages.

## Browser API

These routes require the signed-in owner’s browser session. Writes and synthesis require the application’s origin. App and bearer access are refused, including bearer requests carrying a session cookie. Responses use `Cache-Control: private, no-store`. The routes stay out of the app OpenAPI catalog.

| Method and route | Contract |
| --- | --- |
| `GET /v1/readback/settings` | Owner’s saved settings with teammate ID and revision |
| `PUT /v1/readback/settings/{agentId}` | Send the displayed revision or null for a first choice, with `voice` containing provider, voiceId and skipActions, or null to clear. Returns 204 |
| `GET /v1/readback/voices/{provider}` | The chosen connection’s voice IDs, names and optional language labels |
| `POST /v1/readback/preview` | Supply provider and voiceId to hear the fixed MP3 sample |
| `POST /v1/readback/messages` | Supply messageId, revision, zero-based part and either agentId or channelId. Returns MP3 with `X-Readback-Parts`, or 204 for an empty reading |
| `POST /v1/readback/listening` | Reserve a fresh ID. Supply `{ agentId, revision }` for a direct voice or `{ channelId, revision, voices: [{ agentId, revision }, …] }` for a channel. Returns 201 with `{ id }` |
| `PUT /v1/readback/listening/{id}` | Activate or renew this reservation. No body. Returns 204, or 409 for a lost or stale reservation |
| `DELETE /v1/readback/listening/{id}` | End just this reservation. No body. Returns 204 even if it already ended |

The reservation alone does nothing. Activation follows the fresh message check and browser lock. It supersedes earlier reservations for this owner. In a channel the outer revision belongs to the channel and each inner revision belongs to a saved voice. Supply all configured current members exactly once. The runtime checks ownership, membership and revisions again on renewal and before adding guidance. An expired or revoked ID cannot be renewed.

Only saved direct assistant replies and published channel teammate posts are eligible. The server checks ownership, sender and voice revision before sending text. It reads no attachments, workspace files, tools, forks or private runtime history. Changing a voice requires the owner’s latest successful preview of that connection and voice within ten minutes. A process restart can expire this proof.

Both `grok` and `xai` use the existing owner connection and trusted `https://api.x.ai/v1` address with redirects refused. The server uses `GET /tts/voices` to validate the selected voice, then `POST /tts` with text, `language` set to `auto` and `voice_id`. It uses the default MP3 response. Speech has a 45-second provider deadline, one concurrent synthesis per owner, a short duplicate guard and a limit of 30 requests per minute per owner on each limited route. Audio is bounded by bytes and duration. Errors expose only safe categories.

## Upgrade and recovery

Take a backup before upgrading. Startup migration `AgentReadback1794009600000` adds `agent_readback`. Existing teammates start without a voice. Deleting a teammate removes its selection. Resetting chat history keeps the selection.

The Everything catalog accepts current backups and the exact pre-readback (v0.29.0) and pre-Channels (v0.25.0) layouts. The migration list, schema and files must agree. Restoring either older layout clears voice settings. Restoring a pre-Channels layout also clears channel records. A restored Grok sign-in needs reconnection. Older binaries cannot restore a new catalog. Rolling back the migration drops voice settings. See [Backup and restore](../../../deployment/documentation/backup.md).

## Focused checks

After building shared packages, run the synthetic checks from the repository root.

```sh
pnpm --filter @everything/everything exec node --import tsx --test "src/readback/test/*.test.ts" src/channel/test/channel-catalog.test.ts
pnpm --filter @everything/ui-service exec node --import tsx --test "src/readback/test/*.test.ts"
pnpm --filter @everything/ui-tests test:readback
```

Database tests use the [disposable Channels PostgreSQL harness](channels.md#focused-checks). Set `READBACK_TEST_LOOPBACK=1` to exercise HTTP cancellation on a disposable loopback socket with a synthetic transport. The Playwright suite runs a loopback UI with synthetic accounts, intercepted requests and silent MP3 frames. Set `READBACK_UI_PORT` or `READBACK_UI_OUTPUT` to override the port or screenshot directory.
