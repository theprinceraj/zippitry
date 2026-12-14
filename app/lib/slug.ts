// Resource slugs (SPEC §5): kebab-case of the title, unique within a tenant.
export const SLUG_MAX = 60;
// Lowercase letters and digits, joined by single inner hyphens.
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FALLBACK = "resource";

// ASCII-folds accents, lowercases, and turns every run of other characters into one hyphen.
export function slugify(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, SLUG_MAX)
    .replace(/^-+|-+$/g, "");
  return slug || FALLBACK;
}

// The n-th candidate for a base slug: `base`, then `base-2`, `base-3`, ... The base is cut
// so the suffixed slug still fits in SLUG_MAX.
export function slugCandidate(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
}
