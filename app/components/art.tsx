// Flat drawings standing in for creators' covers, each 400 x 300. Decoration: hidden from screen readers.
const ART = {
  hills: (
    <>
      <path fill="#ffd2b8" d="M0 0h400v300H0z" />
      <circle cx="270" cy="120" r="62" fill="#ff7a4d" />
      <path fill="#8b5cf6" d="M0 190Q90 110 190 180T400 150V300H0z" />
      <path fill="#4b2bb0" d="M0 235Q120 160 230 225T400 205V300H0z" />
      <path fill="#1f0f57" d="M0 275Q150 220 400 262V300H0z" />
    </>
  ),
  film: (
    <>
      <path fill="#ff9d7a" d="M0 0h400v300H0z" />
      <circle cx="200" cy="150" r="104" fill="#191325" />
      <circle cx="200" cy="150" r="22" fill="#ff9d7a" />
      <g fill="#ffe9df">
        <circle cx="262" cy="150" r="24" />
        <circle cx="219" cy="209" r="24" />
        <circle cx="150" cy="186" r="24" />
        <circle cx="150" cy="114" r="24" />
        <circle cx="219" cy="91" r="24" />
      </g>
    </>
  ),
  planner: (
    <>
      <path fill="#bff0dc" d="M0 0h400v300H0z" />
      <g fill="#fff">
        {[56, 122, 188].flatMap((y) =>
          [40, 106, 172, 238, 304].map((x) => (
            <rect key={`${x}-${y}`} x={x} y={y} width="56" height="56" rx="10" />
          )),
        )}
      </g>
      <rect x="106" y="56" width="56" height="56" rx="10" fill="#00a77b" />
      <rect x="238" y="122" width="56" height="56" rx="10" fill="#ff7a4d" />
      <rect x="40" y="188" width="122" height="56" rx="10" fill="#4b2bb0" />
    </>
  ),
  quote: (
    <>
      <path fill="#4b2bb0" d="M0 0h400v300H0z" />
      <path
        fill="#ffe27a"
        d="M90 90h84v84q0 54-62 62v-34q24-6 24-28H90zM220 90h84v84q0 54-62 62v-34q24-6 24-28h-46z"
      />
    </>
  ),
};

export type ArtName = keyof typeof ART;

export function Art({
  name,
  className,
  ...position
}: {
  name: ArtName;
  className?: string;
  // For a drawing inside another SVG.
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}) {
  return (
    <svg
      viewBox="0 0 400 300"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden
      className={className}
      {...position}
    >
      {ART[name]}
    </svg>
  );
}

// A solid heart: its side is the same shape repeated at small offsets.
export function Heart({ className }: { className?: string }) {
  const d = "M50 90S10 64 10 36a21 21 0 0 1 40-10 21 21 0 0 1 40 10c0 28-40 54-40 54z";
  return (
    <svg viewBox="6 10 104 96" aria-hidden className={className}>
      <g fill="#a32c22">
        {Array.from({ length: 16 }, (_, i) => (
          <path key={i} d={d} transform={`translate(${16 - i} ${(16 - i) * 0.8})`} />
        ))}
      </g>
      <path fill="#ff6f61" d={d} />
    </svg>
  );
}
