import { useEffect, useRef } from "react";

import { Art, type ArtName } from "~/components/art";
import { Icon } from "~/components/icons";

// Moves the pupils towards the pointer. Without JavaScript, or with reduced motion, they look ahead.
function useFollowPointer() {
  const face = useRef<SVGGElement>(null);
  const pupils = useRef<SVGGElement>(null);
  useEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return undefined;
    const look = (event: PointerEvent) => {
      if (!face.current || !pupils.current) return;
      const box = face.current.getBoundingClientRect();
      const x = event.clientX - box.left - box.width / 2;
      const y = event.clientY - box.top - box.height / 2;
      const distance = Math.hypot(x, y) || 1;
      const reach = Math.min(15, distance / 14);
      pupils.current.setAttribute(
        "transform",
        `translate(${(x / distance) * reach} ${(y / distance) * reach})`,
      );
    };
    addEventListener("pointermove", look, { passive: true });
    return () => removeEventListener("pointermove", look);
  }, []);
  return { face, pupils };
}

function Row({ y, art, title }: { y: number; art: ArtName; title: string }) {
  return (
    <g transform={`translate(192 ${y})`}>
      <rect width="236" height="62" rx="14" className="fill-subtle" />
      <Art name={art} x={8} y={8} width={46} height={46} />
      <text x="72" y="37" fontSize="14" fontWeight="600" className="fill-ink">
        {title}
      </text>
    </g>
  );
}

function Step({
  y,
  icon,
  label,
  done,
}: {
  y: number;
  icon: "instagram" | "heart";
  label: string;
  done?: boolean;
}) {
  return (
    <g transform={`translate(16 ${y})`}>
      <rect
        width="202"
        height="44"
        rx="12"
        className={done ? "fill-success-soft" : "fill-subtle"}
      />
      <circle cx="24" cy="22" r="13" className={done ? "fill-brand" : "fill-surface"} />
      {done ? (
        <Icon name="check" x={16} y={14} width={16} height={16} className="text-[#fff]" />
      ) : (
        <text x="24" y="27" fontSize="14" fontWeight="600" textAnchor="middle" className="fill-ink">
          2
        </text>
      )}
      <text x="46" y="27" fontSize="14.5" fontWeight="500" className="fill-ink">
        {label}
      </text>
      <Icon name={icon} x={172} y={12} width={20} height={20} className="text-muted" />
    </g>
  );
}

// The lock character holding up a phone with a made-up creator page, its unlock steps beside it. A
// picture: nothing in it works, so screen readers skip it. Render it once per page (clip-path ids).
export function LockScene({ className }: { className?: string }) {
  const { face, pupils } = useFollowPointer();
  return (
    <svg viewBox="0 0 620 740" aria-hidden className={`select-none ${className}`}>
      <defs>
        <clipPath id="lock-scene-screen">
          <rect x="176" y="381" width="268" height="560" rx="36" />
        </clipPath>
        <clipPath id="lock-scene-avatar">
          <circle cx="228" cy="520" r="32" />
        </clipPath>
      </defs>
      <circle cx="310" cy="450" r="280" className="fill-violet" />

      <g ref={face}>
        <path
          d="M220 200V120a90 90 0 0 1 180 0v26"
          fill="none"
          strokeWidth="48"
          strokeLinecap="round"
          className="stroke-brand-ink"
        />
        <rect x="150" y="190" width="320" height="220" rx="56" fill="#19c794" />
        <circle cx="250" cy="268" r="33" fill="#fff" />
        <circle cx="370" cy="268" r="33" fill="#fff" />
        <g ref={pupils} fill="#191325">
          <circle cx="250" cy="268" r="13" />
          <circle cx="370" cy="268" r="13" />
        </g>
        <path d="M268 322q42 48 84 0z" fill="#ff6f61" />
      </g>

      <rect x="167" y="372" width="286" height="580" rx="45" fill="#191325" />
      <g clipPath="url(#lock-scene-screen)">
        <path d="M176 381h268v560H176z" className="fill-surface" />
        <Art name="hills" x={176} y={381} width={268} height={132} />
        <circle cx="228" cy="520" r="36" className="fill-surface" />
        <g clipPath="url(#lock-scene-avatar)">
          <path fill="#b8a1ff" d="M196 488h64v64h-64z" />
          <path fill="#1f1030" d="M212 520c-2-26 34-26 32 0l2 24h-36z" />
          <path fill="#4b2bb0" d="M202 556c0-18 12-22 26-22s26 4 26 22z" />
          <path fill="#8d4f32" d="M223 526h10v12a5 5 0 0 1-10 0z" />
          <ellipse cx="228" cy="519" rx="11" ry="13" fill="#8d4f32" />
          <path fill="#1f1030" d="M216 516c3-12 21-12 24 0-6-1-10-5-13-6-2 4-6 5-11 6z" />
        </g>
        <text x="274" y="541" fontSize="19" fontWeight="650" className="fill-ink">
          Mara Lind
        </text>
        <Row y={568} art="quote" title="Reel hooks that work" />
        <Row y={638} art="film" title="Warm film presets" />
        <Row y={708} art="planner" title="30-day planner" />
      </g>
      <rect x="143" y="452" width="42" height="72" rx="21" fill="#ffe27a" />
      <rect x="435" y="452" width="42" height="72" rx="21" fill="#ffe27a" />

      <g transform="translate(4 556) rotate(-4)">
        <rect y="6" width="234" height="166" rx="20" fill="#1f0f57" opacity="0.18" />
        <rect width="234" height="166" rx="20" className="fill-surface stroke-border" />
        <text x="18" y="36" fontSize="19" fontWeight="650" className="fill-ink">
          Unlock in 2 steps
        </text>
        <Step y={52} icon="instagram" label="Follow @maralind" done />
        <Step y={104} icon="heart" label="Like the post" />
      </g>

      <g transform="translate(398 396) rotate(3)">
        <rect y="5" width="206" height="54" rx="27" fill="#1f0f57" opacity="0.18" />
        <rect width="206" height="54" rx="27" className="fill-surface stroke-border" />
        <circle cx="28" cy="27" r="18" fill="#7de3bd" />
        <text x="28" y="33" fontSize="16" fontWeight="650" textAnchor="middle" fill="#04231b">
          R
        </text>
        <text x="56" y="23" fontSize="14" fontWeight="650" className="fill-ink">
          New email
        </text>
        <text x="56" y="41" fontSize="13.5" className="fill-muted">
          ravi@example.com
        </text>
      </g>
    </svg>
  );
}
