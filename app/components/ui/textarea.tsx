import { useId, type ComponentProps } from "react";

import { fieldClass } from "./input";

// `error` replaces the hint and marks the field invalid.
export type TextareaProps = ComponentProps<"textarea"> & {
  label: string;
  hint?: string;
  error?: string | null;
};

export function Textarea({ label, hint, error, id, className = "", ...props }: TextareaProps) {
  const fallbackId = useId();
  const fieldId = id ?? fallbackId;
  const hintId = `${fieldId}-hint`;
  const note = error ?? hint;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={fieldId} className="text-sm font-medium text-ink">
        {label}
      </label>
      <textarea
        id={fieldId}
        aria-describedby={note ? hintId : undefined}
        aria-invalid={error ? true : undefined}
        className={`py-2 ${fieldClass} ${className}`}
        {...props}
      />
      {note && (
        <p id={hintId} className={`text-sm ${error ? "text-danger" : "text-muted"}`}>
          {note}
        </p>
      )}
    </div>
  );
}
