import { useId, type ComponentProps } from "react";

import { fieldClass } from "./input";

export type SelectProps = ComponentProps<"select"> & { label: string };

// `children` are the options.
export function Select({ label, id, className = "", ...props }: SelectProps) {
  const fallbackId = useId();
  const selectId = id ?? fallbackId;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={selectId} className="text-sm font-medium text-ink">
        {label}
      </label>
      <select id={selectId} className={`h-10 max-w-full ${fieldClass} ${className}`} {...props} />
    </div>
  );
}
