/**
 * B4 — pure bounded-workflow types and validation (no AI SDK import).
 *
 * Kept separate so the main Worker can validate a saved manifest without
 * bundling the bots Worker's `ai` dependency. workflow.ts re-exports it.
 */
export const WORKFLOW_TOOL_NAMES = ["knowledge_search"] as const;
export type WorkflowToolName = (typeof WORKFLOW_TOOL_NAMES)[number];

export const KNOWLEDGE_LIMITS = {
  entries: 20,
  titleChars: 120,
  textChars: 1200,
  totalChars: 12000,
} as const;

export const KNOWLEDGE_SEARCH_RESULTS = 3;
export const KNOWLEDGE_SNIPPET_CHARS = 280;

export interface KnowledgeEntry {
  title: string;
  text: string;
}

export interface WorkflowSpec {
  tools: WorkflowToolName[];
  knowledge: KnowledgeEntry[];
}

export interface KnowledgeHit {
  title: string;
  snippet: string;
}

/** Validate the optional workflow object; null means valid. */
export function validateWorkflow(value: unknown): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "workflow must be an object";
  const w = value as Record<string, unknown>;
  if ("schedules" in w && w.schedules !== undefined) {
    if (!Array.isArray(w.schedules) || w.schedules.length > 0) return "workflow.schedules is not supported in v1 (must be absent or [])";
  }
  const rawTools = w.tools ?? [];
  if (!Array.isArray(rawTools) || rawTools.length > WORKFLOW_TOOL_NAMES.length) return "workflow.tools has too many entries";
  const seen = new Set<string>();
  for (const name of rawTools) {
    if (typeof name !== "string" || !(WORKFLOW_TOOL_NAMES as readonly string[]).includes(name)) {
      return "workflow.tools may contain only: knowledge_search";
    }
    if (seen.has(name)) return "workflow.tools must not repeat a tool";
    seen.add(name);
  }
  const rawKnowledge = w.knowledge ?? [];
  if (!Array.isArray(rawKnowledge)) return "workflow.knowledge must be an array";
  if (rawKnowledge.length > KNOWLEDGE_LIMITS.entries) return `workflow.knowledge is limited to ${KNOWLEDGE_LIMITS.entries} entries`;
  let total = 0;
  for (let i = 0; i < rawKnowledge.length; i++) {
    const entry = rawKnowledge[i] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return `workflow.knowledge[${i}] must be an object`;
    if (typeof entry.title !== "string" || !entry.title.trim() || entry.title.length > KNOWLEDGE_LIMITS.titleChars) {
      return `workflow.knowledge[${i}].title must be 1..${KNOWLEDGE_LIMITS.titleChars} chars`;
    }
    if (typeof entry.text !== "string" || !entry.text.trim() || entry.text.length > KNOWLEDGE_LIMITS.textChars) {
      return `workflow.knowledge[${i}].text must be 1..${KNOWLEDGE_LIMITS.textChars} chars`;
    }
    total += entry.title.length + entry.text.length;
  }
  if (total > KNOWLEDGE_LIMITS.totalChars) return `workflow.knowledge total is limited to ${KNOWLEDGE_LIMITS.totalChars} chars`;
  return null;
}

/** Normalised view of a validated (or legacy, workflow-less) manifest. */
export function workflowOf(value: { workflow?: unknown }): WorkflowSpec {
  const w = (value.workflow ?? {}) as { tools?: unknown; knowledge?: unknown };
  const tools = Array.isArray(w.tools)
    ? w.tools.filter((t): t is WorkflowToolName => (WORKFLOW_TOOL_NAMES as readonly string[]).includes(t as string))
    : [];
  const knowledge = Array.isArray(w.knowledge)
    ? w.knowledge
        .filter((e): e is KnowledgeEntry => !!e && typeof e === "object" && typeof (e as KnowledgeEntry).title === "string" && typeof (e as KnowledgeEntry).text === "string")
        .map((e) => ({ title: e.title, text: e.text }))
    : [];
  return { tools, knowledge };
}
