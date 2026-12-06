import { useState, type MouseEvent, type ReactNode } from "react";
import { Dialog } from "@everything/ui/dialog";

/** An image a message already shows, as the reader opens it in the viewer. */
export interface ViewedImage {
  /** The address the message loaded the image from; the viewer never resolves another one. */
  readonly src: string;
  /** What the image shows, for people who can't see it. */
  readonly alt: string;
  /** The viewer's heading. */
  readonly title: string;
}

// ===========================================
// Full-screen viewer
// ===========================================

/** Remember the control that opened the viewer, so closing it returns focus there. */
function rememberOpener(opener: HTMLElement): void {
  document
    .querySelector("[data-dialog-return]")
    ?.removeAttribute("data-dialog-return");
  opener.setAttribute("data-dialog-return", "");
}

/**
 * Show one message image whole, as large as the screen allows but never larger than the image
 * itself. Escape, Close, or the space around the image returns to the conversation.
 */
function ImageViewer({
  image,
  onClose,
}: {
  image: ViewedImage;
  onClose: () => void;
}) {
  const [missing, setMissing] = useState(false);
  return (
    <Dialog
      title={image.title}
      description="The whole image, sized to fit your screen. Open it in a new tab to see the original file."
      className="image-viewer"
      onClose={onClose}
      footer={
        <a
          className="button light"
          href={image.src}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open in new tab
        </a>
      }
    >
      <div
        className="image-viewer-stage"
        onClick={(event) => {
          // Pointer users can leave by clicking beside the image, as outside other dialogs.
          if (event.target === event.currentTarget) onClose();
        }}
      >
        {missing ? (
          <p className="image-viewer-unavailable">
            This image is no longer available
          </p>
        ) : (
          <img
            src={image.src}
            alt={image.alt}
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setMissing(true)}
          />
        )}
      </div>
    </Dialog>
  );
}

/** Whether the viewer is open for one image, and the opener focus returns to when it closes. */
function useImageViewer(image: ViewedImage) {
  const [open, setOpen] = useState(false);
  return {
    show(opener: HTMLElement): void {
      rememberOpener(opener);
      setOpen(true);
    },
    viewer: open ? (
      <ImageViewer image={image} onClose={() => setOpen(false)} />
    ) : null,
  };
}

// ===========================================
// Message image controls
// ===========================================

/** A message image that opens in the viewer when activated. */
export function ImageViewerButton({
  image,
  children,
}: {
  image: ViewedImage;
  children: ReactNode;
}) {
  const { show, viewer } = useImageViewer(image);
  return (
    <>
      <button
        type="button"
        className="chat-image-button"
        aria-label={`View ${image.alt || "image"} full screen`}
        aria-haspopup="dialog"
        onClick={(event) => show(event.currentTarget)}
      >
        {children}
      </button>
      {viewer}
    </>
  );
}

/** Whether a click should keep the browser's own link behavior, such as opening a new tab. */
function keepsLinkBehavior(event: MouseEvent): boolean {
  return (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

/**
 * A message image that stays a link to its file: a plain click or Enter opens the viewer, while
 * modified and middle clicks, copying the address, and saving keep working as links do.
 */
export function ImageViewerLink({
  image,
  children,
}: {
  image: ViewedImage;
  children: ReactNode;
}) {
  const { show, viewer } = useImageViewer(image);
  return (
    <>
      <a
        className="chat-image-link"
        href={image.src}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`View ${image.alt || "image"} full screen`}
        aria-haspopup="dialog"
        onClick={(event) => {
          if (keepsLinkBehavior(event)) return;
          event.preventDefault();
          show(event.currentTarget);
        }}
      >
        {children}
      </a>
      {viewer}
    </>
  );
}
