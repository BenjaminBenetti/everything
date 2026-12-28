import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useLocation } from "react-router-dom";
import { Volume2, VolumeX } from "lucide-react";
import { IconButton } from "@everything/ui/button";
import { readbackVolume } from "../adapter/readback-volume.js";

interface ReadbackToggleProps {
  speaker: RefObject<HTMLButtonElement | null>;
  hint: string;
  description: string;
  disabled: boolean;
  listening: boolean;
  onToggle: () => void;
}

/** Ordinary activation alone toggles listening. Secondary gestures only adjust local output. */
export function ReadbackToggle({
  speaker,
  hint,
  description,
  disabled,
  listening,
  onToggle,
}: ReadbackToggleProps) {
  const { key } = useLocation();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const level = useSyncExternalStore(
    readbackVolume.subscribe,
    readbackVolume.snapshot,
    readbackVolume.snapshot,
  );
  const hold = useRef<{
    id: number;
    x: number;
    y: number;
    timer: number;
  } | null>(null);
  const consumed = useRef(false);

  // A touch can deliver both a native context menu and a compatibility click after the hold.
  function endHold(cancelled = false) {
    if (!hold.current) return;
    window.clearTimeout(hold.current.timer);
    hold.current = null;
    consumed.current = cancelled;
  }

  function showVolume() {
    endHold();
    consumed.current = true;
    setOpen(true);
  }

  useLayoutEffect(() => {
    function close() {
      endHold(true);
      setOpen(false);
    }
    function visibility() {
      if (document.hidden) close();
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("blur", close);
      close();
    };
  }, [key]);

  // Stay in the composer's tab order, but use the top layer to escape its clipping ancestors.
  useLayoutEffect(() => {
    const popup = panel.current;
    const button = speaker.current;
    if (!open || !popup || !button) return;
    popup.showPopover?.();
    const position = () => {
      const rect = button.getBoundingClientRect();
      const center = rect.left + rect.width / 2;
      const width = popup.offsetWidth;
      const left = Math.min(center - width / 2, window.innerWidth - width - 12);
      popup.style.left = Math.max(12, left) + "px";
      popup.style.top = Math.max(8, rect.top - popup.offsetHeight - 8) + "px";
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !popup.contains(event.target))
        setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      button.focus({ preventScroll: true });
    };
    position();
    slider.current?.focus({ preventScroll: true });
    window.addEventListener("resize", position);
    window.visualViewport?.addEventListener("resize", position);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("resize", position);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, speaker]);

  const label = listening
    ? "Stop reading new replies"
    : "Read new replies aloud with Grok";
  const help =
    (level === 0 ? "Sound is muted. " : "") +
    (hint
      ? ""
      : "This browser remembers your choice for this chat. Playback may use your plan or incur API charges. ") +
    "Right-click, long-press or press Shift+F10 to adjust volume.";
  const muted = listening && level === 0;
  return (
    <>
      <IconButton
        ref={speaker}
        className="readback-toggle"
        label={label}
        title={disabled ? hint : (hint || label) + " · " + help}
        aria-description={description + " " + help}
        aria-keyshortcuts="Shift+F10 ContextMenu"
        aria-controls={open ? id : undefined}
        aria-pressed={listening}
        disabled={disabled}
        onPointerDown={(event) => {
          endHold();
          consumed.current = false;
          if (event.pointerType !== "touch" || event.button !== 0) return;
          hold.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            timer: window.setTimeout(showVolume, 500),
          };
        }}
        onPointerMove={(event) => {
          const press = hold.current;
          if (
            press?.id === event.pointerId &&
            Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10
          )
            endHold(true);
        }}
        onPointerUp={() => endHold()}
        onPointerCancel={() => endHold(true)}
        onLostPointerCapture={() => endHold(true)}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!consumed.current) showVolume();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ")
            consumed.current = false;
          if (
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          ) {
            event.preventDefault();
            showVolume();
          }
        }}
        onMouseDown={(event) => {
          if (consumed.current) event.preventDefault();
        }}
        onClick={(event) => {
          if (event.button === 0 && !consumed.current) onToggle();
        }}
      >
        {listening ? (
          <Volume2 aria-hidden="true" />
        ) : (
          <VolumeX aria-hidden="true" />
        )}
      </IconButton>
      {open && (
        <div className="readback-volume" ref={panel} popover="manual">
          <div>
            <label htmlFor={id}>Volume</label>
            {muted && <small>Listening stays on</small>}
            <span>{level}%</span>
          </div>
          <input
            ref={slider}
            id={id}
            type="range"
            min={0}
            max={100}
            value={level}
            aria-label="Readback volume"
            aria-valuetext={level + "%"}
            aria-description={muted ? "Listening stays on." : undefined}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ")
                event.preventDefault();
            }}
            onChange={(event) =>
              readbackVolume.set(event.currentTarget.valueAsNumber)
            }
          />
        </div>
      )}
    </>
  );
}
