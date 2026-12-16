import { useEffect, useState } from "react";

const COPIED_MS = 2000;

// The Copy button of prompt blocks on visitor pages, and of share links, where `label` tells screen
// readers which one it copies. The clipboard is missing outside secure
// contexts and may refuse; then nothing happens.
export function CopyButton({
  text,
  label,
  onCopy,
}: {
  text: string;
  label?: string;
  onCopy?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      if (!navigator.clipboard) return;
      await navigator.clipboard.writeText(text);
      setCopied(true);
      onCopy?.();
    } catch {
      setCopied(false);
    }
  };
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="rounded-full border border-border px-2 py-0.5 text-xs text-ink hover:bg-subtle"
    >
      {copied ? "Copied" : "Copy"}
      {label && <span className="sr-only"> {label}</span>}
    </button>
  );
}
