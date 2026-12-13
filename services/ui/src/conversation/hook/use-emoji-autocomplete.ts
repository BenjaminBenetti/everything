import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { messageTextMaxLength } from "@everything/conversation-contracts";
import {
  emojiChoices,
  exactEmoji,
  type EmojiChoice,
} from "../model/emoji-catalog.js";
import { emojiToken, type EmojiToken } from "../model/emoji-token.js";

/** A menu belongs to one edit, even if another edit later produces the same query. */
interface EmojiMenu {
  readonly draft: string;
  readonly token: EmojiToken;
  readonly choices: EmojiChoice[];
  readonly active: number;
}

/** Whether the user is still editing exactly the token that opened the menu. */
function current(field: HTMLTextAreaElement, menu: EmojiMenu): boolean {
  return (
    field === document.activeElement &&
    field.value === menu.draft &&
    field.selectionStart === menu.token.end &&
    field.selectionEnd === menu.token.end
  );
}

/**
 * Keep autocomplete local to typing in the textarea. Pasting, undo, dictation, IME updates
 * and moving the selection never expand text or open a menu on existing message content.
 */
export function useEmojiAutocomplete(
  field: RefObject<HTMLTextAreaElement | null>,
  draft: string,
  enabled: boolean,
  edit: (input: HTMLTextAreaElement, composing: boolean) => void,
) {
  const [pending, setPending] = useState<EmojiMenu | null>(null);
  const composing = useRef(false);
  const menu = enabled && pending?.draft === draft ? pending : null;

  // Cancelling dictation can restore the exact same text, but the old menu is no longer active.
  useEffect(() => {
    if (!enabled) setPending(null);
  }, [enabled]);

  function dismiss(): void {
    setPending(null);
  }

  /**
   * Native insertion gives the browser an undo step and sends the usual input event through
   * the composer. Browsers without that editing command need an explicit reducer edit.
   */
  function insert(
    input: HTMLTextAreaElement,
    start: number,
    emoji: string,
  ): void {
    dismiss();
    input.setSelectionRange(start, input.selectionEnd);
    if (
      document.activeElement === input &&
      document.execCommand?.("insertText", false, emoji)
    )
      return;
    input.setRangeText(emoji, start, input.selectionEnd, "end");
    edit(input, false);
  }

  /** Filter with keystrokes and backspace. Only a newly typed colon can complete a name. */
  function change(event: ChangeEvent<HTMLTextAreaElement>): void {
    const input = event.currentTarget;
    const { inputType, data, isComposing } = event.nativeEvent as InputEvent;
    const { value, selectionEnd: caret } = input;
    const typing =
      inputType === "insertText" &&
      data?.length === 1 &&
      value.length === draft.length + 1;
    const deleting =
      inputType === "deleteContentBackward" &&
      value.length === draft.length - 1;
    const ime = composing.current || !!isComposing;
    const closing = typing && data === ":";
    const token =
      enabled && !ime && (typing || deleting) && input.selectionStart === caret
        ? emojiToken(value, closing ? caret - 1 : caret)
        : null;
    if (!token) {
      dismiss();
      edit(input, ime);
      return;
    }

    const capacity = messageTextMaxLength - value.length + caret - token.start;
    if (closing) {
      const exact = exactEmoji(token.query);
      if (exact && exact.emoji.length <= capacity)
        return insert(input, token.start, exact.emoji);
      dismiss();
    } else {
      const choices = emojiChoices(token.query, capacity);
      setPending(
        choices.length ? { draft: value, token, choices, active: 0 } : null,
      );
    }
    edit(input, false);
  }

  /** Recheck the DOM selection in case a pointer or a shortcut moved it before React's select. */
  function choose(choice: EmojiChoice): void {
    const input = field.current;
    if (!menu || !input || composing.current || !current(input, menu)) {
      dismiss();
      return;
    }
    insert(input, menu.token.start, choice.emoji);
  }

  /** Leave modified shortcuts, including Shift+Enter, to the composer and browser. */
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (
      composing.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return true;
    if (
      !menu ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    )
      return false;
    const { key } = event;
    if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : -1;
      const count = menu.choices.length;
      setPending({ ...menu, active: (menu.active + step + count) % count });
    } else if (key === "Enter" || key === "Tab") {
      choose(menu.choices[menu.active]!);
    } else if (key === "Escape") {
      dismiss();
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  return {
    menu,
    choose,
    change,
    keyDown,
    dismiss,
    select(input: HTMLTextAreaElement) {
      if (menu && !current(input, menu)) dismiss();
    },
    compositionStart() {
      composing.current = true;
      dismiss();
    },
    compositionEnd() {
      composing.current = false;
    },
  };
}
