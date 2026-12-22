import { useId, type ComponentProps } from "react";

// `error` replaces the hint and marks the field invalid.
export type InputProps = ComponentProps<"input"> & {
  label: string;
  hint?: string;
  error?: string | null;
};

// Shared by every field: Input, Select and Textarea.
export const fieldClass =
  "rounded-md border border-border-strong bg-surface px-3 text-sm text-ink placeholder:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60";

export function Input({ label, hint, error, id, className = "", ...props }: InputProps) {
  const fallbackId = useId();
  const inputId = id ?? fallbackId;
  const hintId = `${inputId}-hint`;
  const note = error ?? hint;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={inputId} className="text-sm font-medium text-ink">
        {label}
      </label>
      <input
        id={inputId}
        aria-describedby={note ? hintId : undefined}
        aria-invalid={error ? true : undefined}
        className={`h-10 ${fieldClass} ${className}`}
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
