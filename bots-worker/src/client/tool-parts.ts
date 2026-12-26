/**
 * Pure view helpers for B4 tool activity. No React/DOM assumptions so the
 * wire shapes can be tested in Node.
 *
 * Think 0.26.1 persists AI SDK UIMessage tool parts as either `tool-<name>`
 * (static tool) or `dynamic-tool` with `toolName`; both carry `state`, `input`
 * and (when done) `output` (see think.js evictMediaFromMessage). We handle
 * both, and never invent a step that is not in the message.
 */
export type ToolPartLike = {
  type: string;
  toolName?: string;
  toolCallId?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: unknown;
};

export interface ToolKnowledgeMatch {
  title: string;
  snippet: string;
}

export function messageToolParts(parts: unknown[] | undefined): ToolPartLike[] {
  if (!Array.isArray(parts)) return [];
  return parts.filter(
    (part): part is ToolPartLike => !!part && typeof part === "object" && typeof (part as ToolPartLike).type === "string" &&
      ((part as ToolPartLike).type === "dynamic-tool" || (part as ToolPartLike).type.startsWith("tool-")),
  );
}

export function toolNameOf(part: ToolPartLike): string {
  // Persisted UIMessages can come from older/corrupt storage. A bad toolName
  // (e.g. a number) must not reach toolNameLabel().replace() and break the
  // whole assistant render; fall back to the static tool-<name> type or a
  // visible "unknown" placeholder.
  const named = typeof part.toolName === "string" ? part.toolName.trim() : "";
  if (named) return named.slice(0, 80);
  if (part.type.startsWith("tool-") && part.type.length > 5) return part.type.slice(5).slice(0, 80);
  return "unknown";
}

export function toolInputQuery(part: ToolPartLike): string | null {
  const input = part.input as { query?: unknown } | null | undefined;
  return input && typeof input === "object" && typeof input.query === "string" ? input.query.slice(0, 200) : null;
}

export function toolNameLabel(name: string): string {
  const safe = typeof name === "string" && name.trim() ? name : "unknown";
  if (safe === "knowledge_search") return "Knowledge search";
  return safe.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function toolKnowledgeMatches(part: ToolPartLike): ToolKnowledgeMatch[] | null {
  if (part.state !== "output-available" || toolNameOf(part) !== "knowledge_search") return null;
  const output = part.output as { matches?: unknown } | null | undefined;
  if (!output || typeof output !== "object" || !Array.isArray(output.matches)) return null;
  const valid: ToolKnowledgeMatch[] = [];
  for (const match of output.matches) {
    if (valid.length >= 3) break;
    // Skip null/primitive/array entries rather than dereferencing .title on a
    // malformed persisted match. An object with a bad title still renders a
    // safe placeholder.
    if (!match || typeof match !== "object" || Array.isArray(match)) continue;
    const m = match as { title?: unknown; snippet?: unknown };
    valid.push({ title: typeof m.title === "string" ? m.title : "Untitled", snippet: typeof m.snippet === "string" ? m.snippet : "" });
  }
  return valid;
}

export interface ToolActivityView {
  name: string;
  label: string;
  state: string;
  done: boolean;
  failed: boolean;
  query: string | null;
  matches: ToolKnowledgeMatch[] | null;
  summary: string;
}

/** One truthful line + optional details for a tool part. */
export function toolActivityOf(part: ToolPartLike): ToolActivityView {
  const name = toolNameOf(part);
  const label = toolNameLabel(name);
  const state = typeof part.state === "string" ? part.state : "";
  const done = state === "output-available";
  const failed = state === "output-error" || state === "output-denied";
  const query = toolInputQuery(part);
  const matches = toolKnowledgeMatches(part);
  let summary: string;
  if (name === "knowledge_search") {
    summary = failed
      ? "Knowledge search failed"
      : done
        ? matches && matches.length > 0
          ? `Searched the knowledge base — ${matches.length} match${matches.length === 1 ? "" : "es"}`
          : "Searched the knowledge base — no match"
        : "Searching the knowledge base…";
  } else {
    summary = failed ? `${label} failed` : done ? `${label} finished` : `Using ${label}…`;
  }
  return { name, label, state, done, failed, query, matches, summary };
}
