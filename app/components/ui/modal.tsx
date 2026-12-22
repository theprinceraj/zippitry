import { useEffect, useId, useRef, type ReactNode } from "react";

import { Button } from "./button";

export type ModalProps = {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
};

// Native <dialog>: showModal() traps focus and makes the page inert; the browser
// returns focus to the opener on close. Escape and the Close button both end in the native "close"
// event, the only path to onClose. The backdrop colour is literal: ::backdrop does not inherit
// custom properties before Chrome 122 / Safari 17.4.
export function Modal({ open, onClose, title, description, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  // No deps: re-sync with the prop on every render, so a parent that left `open` true after an
  // Escape still reopens the dialog on its next render.
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  });

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onClose={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-border bg-surface p-6 text-ink shadow-card backdrop:bg-[rgb(17_14_24/0.55)]"
    >
      <h2 id={titleId} className="font-semibold tracking-tight text-3xl">
        {title}
      </h2>
      {description && (
        <p id={descriptionId} className="mt-1 text-sm text-muted">
          {description}
        </p>
      )}
      {children && <div className="mt-4">{children}</div>}
      <div className="mt-6 flex justify-end">
        <Button variant="secondary" onClick={() => ref.current?.close()}>
          Close
        </Button>
      </div>
    </dialog>
  );
}
