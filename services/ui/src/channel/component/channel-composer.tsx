import { useRef, type FormEvent, type KeyboardEvent } from "react";
import { ArrowUp } from "lucide-react";
import { Button } from "@everything/ui/button";
import { InputSurface } from "@everything/ui/input-surface";
import {
  ChatReadback,
  type ChatReadbackProps,
} from "../../readback/component/chat-readback.js";
import { messageTextMaxLength } from "@everything/conversation-contracts";
import { useComposerSize } from "../../conversation/hook/use-composer-size.js";
import { useEmojiAutocomplete } from "../../conversation/hook/use-emoji-autocomplete.js";
import {
  EmojiSuggestions,
  emojiListId,
} from "../../conversation/component/emoji-suggestions.js";

/** A text-only channel draft. Teammate-specific file uploads and dictation stay in direct chat. */
export function ChannelComposer({
  name,
  readback,
  disabled,
  blocked,
  sending,
  draft,
  onChange,
  onSend,
}: {
  name: string;
  readback: ChatReadbackProps;
  disabled: boolean;
  blocked: boolean;
  sending: boolean;
  draft: string;
  onChange: (text: string) => void;
  onSend: () => Promise<void>;
}) {
  const submitting = useRef(false);
  const field = useComposerSize(draft);
  const emoji = useEmojiAutocomplete(field, draft, !disabled, (input) =>
    onChange(input.value),
  );
  const ready = !!draft.trim() && !disabled && !sending && !blocked;

  /** Preserve the draft on failure and any edits made while sending. */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!ready || submitting.current) return;
    submitting.current = true;
    emoji.dismiss();
    try {
      await onSend();
    } catch {
      // The channel shows the error alongside the editable draft.
    } finally {
      submitting.current = false;
    }
  }

  /** Give input methods and emoji suggestions first use of Enter. */
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (emoji.keyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (ready && !event.repeat) event.currentTarget.form?.requestSubmit();
    }
  }

  return (
    <InputSurface
      as="form"
      className="chat-composer"
      onSubmit={(event) => void submit(event)}
    >
      <label className="sr-only" htmlFor="channel-message">
        Message {name}
      </label>
      <textarea
        id="channel-message"
        ref={field}
        rows={1}
        value={draft}
        onChange={emoji.change}
        onKeyDown={keyDown}
        onSelect={(event) => emoji.select(event.currentTarget)}
        onBlur={emoji.dismiss}
        onCompositionStart={emoji.compositionStart}
        onCompositionEnd={emoji.compositionEnd}
        maxLength={messageTextMaxLength}
        disabled={disabled}
        placeholder={`Message ${name}…`}
        aria-autocomplete="list"
        aria-controls={emoji.menu ? emojiListId : undefined}
        aria-activedescendant={
          emoji.menu ? `${emojiListId}-${emoji.menu.active}` : undefined
        }
        aria-describedby="channel-composer-help"
      />
      {emoji.menu && (
        <EmojiSuggestions
          choices={emoji.menu.choices}
          active={emoji.menu.active}
          onChoose={emoji.choose}
        />
      )}
      <div className="chat-composer-actions">
        <p id="channel-composer-help">
          {emoji.menu
            ? "↑↓ to choose · Enter or Tab to insert · Esc to dismiss"
            : "Enter to send · Shift+Enter for a new line"}
        </p>
        <ChatReadback {...readback} />
        <Button type="submit" disabled={!ready} aria-label="Send message">
          <ArrowUp aria-hidden="true" />
          <span>{sending ? "Sending…" : "Send"}</span>
        </Button>
      </div>
    </InputSurface>
  );
}
