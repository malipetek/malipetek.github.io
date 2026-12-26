/**
 * One slug rule set for the ptechsolutions.dev host namespace (sites + bots).
 *
 * A slug is one DNS label: 3–63 lowercase letters, digits or ASCII hyphens,
 * starting and ending alphanumeric. `--` is the preview marker, so it can
 * never be part of a slug (otherwise `poppy--preview` would mean the preview
 * channel of a bot called "poppy").
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "www",
  "api",
  "admin",
  "portal",
  "mail",
  "preview",
  "sites",
]);

/** 3–63 chars, starts and ends alphanumeric; no `--`. */
export const SLUG_LABEL = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/;

export function cleanSlug(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const slug = value.trim().toLowerCase();
  return SLUG_LABEL.test(slug) && !slug.includes("--") && !RESERVED_SLUGS.has(slug) ? slug : null;
}
