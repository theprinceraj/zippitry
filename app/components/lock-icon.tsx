// The padlock of the logo in one colour: closed for what is locked, open for what is not.
export function LockIcon({ open, className = "size-3" }: { open?: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={`shrink-0 ${className}`}>
      <path
        d={open ? "M5 8V5a3 3 0 0 1 6 0" : "M5 8V5a3 3 0 0 1 6 0v3"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <rect x="2.5" y="7" width="11" height="8" rx="2" fill="currentColor" />
    </svg>
  );
}
