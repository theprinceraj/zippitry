import type { ComponentProps } from "react";

const tones = {
  neutral: "bg-subtle text-ink",
  success: "bg-success-soft text-success",
  danger: "bg-danger-soft text-danger",
};

export type PillProps = ComponentProps<"span"> & { tone?: keyof typeof tones };

export function Pill({ tone = "neutral", className = "", ...props }: PillProps) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${tones[tone]} ${className}`}
      {...props}
    />
  );
}
