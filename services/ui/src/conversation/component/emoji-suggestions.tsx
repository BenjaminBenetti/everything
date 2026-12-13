import { useLayoutEffect, useRef } from "react";
import type { EmojiChoice } from "../model/emoji-catalog.js";

export const emojiListId = "composer-emoji-suggestions";

/** Keep DOM focus in the labelled textarea while the keyboard moves the active option. */
export function EmojiSuggestions({
  choices,
  active,
  onChoose,
}: {
  choices: readonly EmojiChoice[];
  active: number;
  onChoose: (choice: EmojiChoice) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const selected = useRef<HTMLDivElement>(null);

  /** Scroll just the menu, leaving the page and the conversation's reading position alone. */
  function showActive(): void {
    const box = list.current;
    const row = selected.current;
    if (!box || !row) return;
    const bottom = row.offsetTop + row.offsetHeight;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    else if (bottom > box.scrollTop + box.clientHeight)
      box.scrollTop = bottom - box.clientHeight;
  }

  useLayoutEffect(showActive, [active, choices]);
  // The phone keyboard can reduce the space above the composer after the menu opens.
  useLayoutEffect(() => {
    if (!list.current) return;
    const observer = new ResizeObserver(showActive);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      id={emojiListId}
      ref={list}
      className="chat-emoji-suggestions"
      role="listbox"
      aria-label="Emoji suggestions"
      onPointerDown={(event) => event.preventDefault()}
    >
      {choices.map((choice, index) => (
        <div
          key={choice.name}
          ref={index === active ? selected : null}
          id={`${emojiListId}-${index}`}
          role="option"
          aria-selected={index === active}
          onClick={() => onChoose(choice)}
        >
          <span aria-hidden="true">{choice.emoji}</span>
          <span>:{choice.name}:</span>
        </div>
      ))}
    </div>
  );
}
