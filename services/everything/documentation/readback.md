# Read teammate replies aloud with Grok

## Choose a voice

Open **Edit teammate**, expand **Model settings** and select **Voice**. The voice works with any chat provider. A teammate using Claude, for example, can speak with a Grok AI voice. Voice changes save separately from the teammate’s name, avatar, model and instructions. Saving or canceling returns you to **Voice** in the expanded settings with your other edits intact.

1. In **Model providers**, connect **Grok** with your plan or **Grok API** with an xAI API key. **Voice** shows your selected connection, for example **Grok plan · Connected**. If both are available, choose **Grok plan** or **Grok API · xAI key**. Everything uses only that choice until you change it.
2. **Connected** confirms that the connection was verified. For the first voice, after **Remove voice**, or when switching between the plan and API key, choose a voice and select **Preview**. This checks speech access and plays a short sample. After it succeeds, select **Save voice**. If the preview expires, play it again. A failed speech request leaves the chat connection and model alone.
3. **To change a saved voice on the same connection**, choose another voice and select **Save voice**. Preview is optional. You can change voices again the same way.
4. **Rewrite actions in first person** starts off. Playback skips text between single asterisks, including `*waves*`, `*really*` and any speech cues inside them. To hear actions, turn the switch on and select **Save voice**. Changing just this switch on a saved voice needs no preview.

With rewriting on, `*I wave* Ready?` sounds like “I wave. Ready?” Playback reads an action directly if its filtered text is a single phrase starting with `I`, `I'm`, `I'd`, `I'll` or `I've` followed by another word. Curly apostrophes work too. A lone `I` or a word like `Iris` doesn’t qualify.

For other actions, the teammate’s saved model is asked to keep the original language and omit ordinary emphasis. For example, `*gives you a little wave*` can sound like “I give you a little wave.” Each action keeps its place in the spoken reply. Chat, search, notifications and history keep the original words.

Bold text, underscores, list items and visible link labels remain readable. Playback omits emoji, inline and fenced code, images, raw URLs and HTML. Replies with only emoji, punctuation or speech cues stay silent.

**Remove voice** clears this teammate’s selection. Saving a preference, browsing voices and polling for new replies never synthesize speech.

## Listen in a chat

Listening starts off. Select the speaker next to **Attach files** in a direct chat or beside **Send** in a channel to read new replies aloud. **This browser remembers your choice separately for each teammate and channel in your account.** When you return or reload, new replies can use your plan or incur API charges. Select the speaker again to cancel pending audio and keep listening off for this chat, including after reload.

During playback, use **Pause playback** or **Resume playback** beside the speaker to keep your place. Leaving the chat stops playback and discards the queue. Returning starts a fresh check, so replies that arrived while you were away stay silent.

**Volume:** Right-click the speaker, press and hold it on a touch screen, or focus it and press **Shift+F10**. Adjust the slider to change the volume of replies and voice previews in this browser. A setting of 0% silences the sound but leaves listening on, so speech requests can still count toward usage. Tap the speaker once to stop listening.

In a channel, each new post uses the sender’s saved voice and connection. Teammates without a voice stay silent. If no one has a voice, the speaker points you to **Edit teammate → Model settings → Voice**. If a saved connection is unavailable, reconnect it in **Model providers** or explicitly choose and preview a different connection in **Voice**.

Listening starts after a fresh check of the latest saved messages. Earlier pages, your own messages and replies already present at that check stay silent. Playback follows publication order, one reply at a time. A gap in the latest page or more than 20 waiting replies stops listening. Turn the speaker on again to listen for new replies.

Hiding the page, opening a dialog, signing out, resetting the chat, going offline or starting dictation stops the current listener. These interruptions leave your saved choice alone. If the voice, connection or channel membership has changed, check the settings and turn the speaker on again. The browser needs Web Audio and Web Locks in a secure context. Only one tab on the same origin can listen at once. If the browser blocks audio, use **Tap to resume**. Speech requests wait for audio access.

## Expressive replies

While the speaker is on, the teammate gets a short system instruction at the start of each new turn, including reminders and follow-ups. It asks the teammate to use optional Grok speech cues sparingly in natural replies. In a channel, only teammates with a voice in that channel get the instruction. It stays out of other chats, private work, saved instructions and message history. Pausing keeps listening on. Stopping removes the instruction from the next turn. A turn already in progress keeps its original instructions.

Choosing or previewing a voice leaves listening off. Switching listening on or off never starts a model turn or contacts Grok.

For example, a teammate can send `Wait… [pause] <whisper>Did you hear that?</whisper> *leans in*`. The chat shows “Wait… Did you hear that? *leans in*”. With rewriting off, Grok receives `Wait… [pause] <whisper>Did you hear that?</whisper>`.

Everything recognizes only the following [Grok speech tags](https://docs.grok.com/developers/model-capabilities/audio/text-to-speech#speech-tags) from the [voice API](https://docs.grok.com/developers/rest-api-reference/inference/voice).

- Inline cues are `[pause]`, `[long-pause]`, `[hum-tune]`, `[laugh]`, `[chuckle]`, `[giggle]`, `[cry]`, `[tsk]`, `[tongue-click]`, `[lip-smack]`, `[breath]`, `[inhale]`, `[exhale]` and `[sigh]`.
- Paired styles are `soft`, `whisper`, `loud`, `build-intensity`, `decrease-intensity`, `higher-pitch`, `lower-pitch`, `slow`, `fast`, `sing-song`, `singing` and `emphasis`. Use lowercase names without attributes. Close each style in reverse order, as in `<slow><soft>Goodnight.</soft></slow>`.

Chat history, notifications, Updates and search excerpts hide recognized markers in teammate prose and keep the words they surround. Your own messages stay unchanged. To show a literal example, use backticks or escape the opening bracket. Code, link and image syntax, filenames, unknown controls and mismatched styles stay literal. Decoded entities and text assembled from separate Markdown elements cannot activate speech cues.

## Privacy and usage

**Previews and playback may use plan allowances or incur API charges.** API usage is billed separately from a Grok plan. Playing a reply sends its speech text to Grok, including when another provider wrote it. A long reply is split into parts of up to 1,500 Unicode characters, including any cues. Styles close and reopen across parts. Each part contains readable content and is requested only when it is time to play it.

If Grok has a temporary problem, Everything automatically tries again **1 second after the first failure** and **3 seconds after the second failure**. Each preview or reply part gets up to three attempts in total, including the first. Retries use the same voice, text and connection. **Each speech request that reaches Grok may count separately toward your plan allowance or API charges**, even if you never hear the audio. Stopping cancels pending requests and retries.

**Rewriting may count separately toward model usage or API charges.** If all actions can be read directly, playback skips the model lookup and request. Otherwise, Everything sends the filtered words of the remaining actions to the speaker’s saved model in one request, even for a multipart reply. The request excludes dialogue, history, profile instructions and attachments. The model choice is independent of the Grok speech connection. Saving, previewing, polling and replies without eligible actions never request a rewrite.

If the model is unavailable, the eight-second deadline expires or the response is invalid, playback skips only the actions that needed rewriting. Dialogue and directly readable phrases still play. Even `*I nod.*` on its own can be read aloud. If the full batch exceeds the limits below, playback skips all actions. There’s no automatic retry or switch to another model. A request already sent may still count if you stop listening.

Everything stores the chosen connection type, voice ID, display name and rewrite preference per owner and teammate. Messages keep their original Markdown. Audio and rewrites are never saved. The server holds a multipart decision in memory until completion, cancellation, invalidation or seven minutes between parts. The browser requests a saved reply by ID and receives only audio and the part count.

After listening starts successfully, the speaker saves a local preference under your account ID, chat type and teammate or channel ID. Its value is a fingerprint used to check that the same voices, connections and channel members still apply. The preference contains no messages, audio, playback position, provider details or session data. Turning the speaker off removes it. If browser storage is blocked, you can still listen, but you may need to turn the speaker on again after reload.

The browser signals which chat is listening to the single Everything runtime. The runtime keeps this in memory for up to 30 seconds after the last successful signal. The open page renews it every 10 seconds and asks to clear it on stop. If the page disappears or loses its connection, a turn may still get the instruction until expiry. The server never starts playback on its own. A restart, a change to the channel or voice settings, or a failed renewal ends listening. Turn it on again to resume.

Sending immediately after a toggle waits briefly for setup or cancellation. Setup has a four-second deadline and cancellation has a one-second deadline. If listening fails, the chat shows a playback notice and you can still send written messages.

## Browser API

These routes require the signed-in owner’s browser session. Writes and synthesis require the application’s origin. App and bearer access are refused, including bearer requests carrying a session cookie. Responses use `Cache-Control: private, no-store`. The routes stay out of the app OpenAPI catalog.

| Method and route | Contract |
| --- | --- |
| `GET /v1/readback/settings` | Owner’s saved settings with teammate ID and revision |
| `PUT /v1/readback/settings/{agentId}` | Send the displayed revision or null for a first choice, with `voice` containing `provider`, `voiceId` and boolean `rewriteActions`, or null to clear. Returns 204 |
| `GET /v1/readback/voices/{provider}` | The chosen connection’s voice IDs, names and optional language labels |
| `POST /v1/readback/preview` | Supply provider and voiceId to hear the fixed MP3 sample |
| `POST /v1/readback/messages` | Supply messageId, revision, consecutive parts starting at zero and either agentId or channelId. Returns MP3 with `X-Readback-Parts`, or 204 for an empty reading |
| `POST /v1/readback/listening` | Reserve a fresh ID. Supply `{ agentId, revision }` for a direct voice or `{ channelId, revision, voices: [{ agentId, revision }, …] }` for a channel. Returns 201 with `{ id }` |
| `PUT /v1/readback/listening/{id}` | Activate or renew this reservation. No body. Returns 204, or 409 for a lost or stale reservation |
| `DELETE /v1/readback/listening/{id}` | End just this reservation. No body. Returns 204 even if it already ended |

The reservation alone does nothing. Activation follows the fresh message check and browser lock. It supersedes earlier reservations for this owner. In a channel the outer revision belongs to the channel and each inner revision belongs to a saved voice. Supply all configured current members exactly once. The runtime checks ownership, membership and revisions again on renewal and before adding guidance. An expired or revoked ID cannot be renewed.

Only saved direct assistant replies and published channel teammate posts are eligible. Rewriting requires a matching active reservation. The server rechecks ownership, publication, speaker and voice revision before dispatch. An interrupted or expired multipart reading cannot restart inference from a later part.

For a first selection or a billing change, the owner’s latest successful preview must match both connection and voice and be less than ten minutes old. Removal and a process restart clear the preview proof. For a replacement on the saved connection, the server checks the ID and reads the display name from that connection’s current voice catalog. It rejects unknown voices and stale revisions. Changing only the rewrite switch uses the existing name without a provider request.

One activation can admit up to 1,024 distinct replies for rewriting, each at most once. A batch can contain up to 12 actions of 240 UTF-16 code units each and 1,024 total, including actions read directly. The request uses minimal reasoning, omits the saved speed override and caps output at the lower of 768 tokens and the model’s limit.

Both `grok` and `xai` use the existing owner connection and trusted `https://api.x.ai/v1` address with redirects refused. The server uses `GET /tts/voices` to validate the selected voice, then `POST /tts` with text, `language` set to `auto` and `voice_id`. It uses the default MP3 response.

Voice lookup and synthesis share the three attempts and **one 45-second deadline** covering credential access, requests, waits and response reads. Once the voice is validated, the server reuses it and rechecks the reply before each synthesis request. Retrying speech never repeats an action rewrite. Listing voices on its own uses the same retry policy. If Grok’s `Retry-After` asks for a longer wait than the next scheduled delay, the server stops and returns the current error. Invalid voices, access or billing refusals and local limits stop immediately.

Speech allows one concurrent synthesis per owner, with a short duplicate guard and a limit of 30 requests per minute per owner on each limited route. Audio is bounded by bytes and duration. Errors expose only safe categories.

## Upgrade and recovery

Take a backup before upgrading. Migration `ReadbackRewrite1794096000000` adds `agent_readback_rewrite` for explicit opt-ins tied to the owner, teammate and voice revision. Existing voices start with rewriting off, regardless of the old `skip_actions` value. Removing a voice or deleting a teammate removes the opt-in. Resetting chat history keeps the voice and preference. Rolling back this migration clears opt-ins and keeps voices.

Current backups preserve explicit opt-ins. Restoring a v0.30.x backup restores voices with rewriting off. The exact pre-readback (v0.29.0) and pre-Channels (v0.25.0) layouts clear voice settings. A pre-Channels restore also clears channel records. The migration list, schema and files must agree. A restored Grok sign-in needs reconnection. Older binaries cannot restore a new catalog. See [Backup and restore](../../../deployment/documentation/backup.md).

## Focused checks

After building shared packages, run the synthetic checks from the repository root.

```sh
pnpm --filter @everything/everything exec node --import tsx --test "src/readback/test/*.test.ts" src/channel/test/channel-catalog.test.ts
pnpm --filter @everything/ui-service exec node --import tsx --test "src/readback/test/*.test.ts"
pnpm --filter @everything/ui-tests test:readback
```

Database tests use the [disposable Channels PostgreSQL harness](channels.md#focused-checks). Set `READBACK_TEST_LOOPBACK=1` to exercise HTTP cancellation on a disposable loopback socket with a synthetic transport. The Playwright suite runs a loopback UI with synthetic accounts, intercepted requests and silent MP3 frames. Set `READBACK_UI_PORT` or `READBACK_UI_OUTPUT` to override the port or screenshot directory.
