import { useEffect, useState } from "react";

const COPIED_MS = 2000;

// The prompt block's Copy button on visitor pages. The clipboard is missing outside secure
// contexts and may refuse; then nothing happens.
export function CopyButton({ text }: { text: string }) {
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
    </button>
  );
}
