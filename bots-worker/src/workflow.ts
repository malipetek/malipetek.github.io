/**
 * B4 — the bounded workflow v1.
 *
 * The manifest may carry a small, curated knowledge list and an explicit
 * allowlist of safe built-in tools. There is no arbitrary code, shell,
 * filesystem, workspace, MCP, web access or outbound email here.
 *
 * Knowledge rule: entries are NOT added to the system prompt. They are reachable
 * only by calling `knowledge_search`, and only when that tool is in
 * `workflow.tools`. The tool returns up to three short snippets.
 */
import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";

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

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function termsOf(text: string): string[] {
  return [...new Set((normalise(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length >= 2))].slice(0, 12);
}

function snippetAround(text: string, needles: string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let index = -1;
  let length = 0;
  for (const needle of needles) {
    const at = needle ? lower.indexOf(needle) : -1;
    if (at >= 0 && (index < 0 || at < index)) {
      index = at;
      length = needle.length;
    }
  }
  if (index < 0) index = 0;
  const start = Math.max(0, index - 80);
  const end = Math.min(flat.length, index + Math.max(length, 1) + 160);
  const clipped = flat.slice(start, end);
  return `${start > 0 ? "…" : ""}${clipped}${end < flat.length ? "…" : ""}`.slice(0, KNOWLEDGE_SNIPPET_CHARS);
}

/**
 * Deterministic, bounded, case-insensitive keyword search over the bot's own
 * entries. No embeddings, network or model call. Returns at most 3 snippets.
 */
export function searchKnowledge(entries: KnowledgeEntry[], query: string, limit = KNOWLEDGE_SEARCH_RESULTS): KnowledgeHit[] {
  const phrase = normalise(query);
  if (!phrase) return [];
  const terms = termsOf(query);
  const scored: Array<{ entry: KnowledgeEntry; score: number; order: number; needles: string[] }> = [];
  entries.forEach((entry, order) => {
    const title = normalise(entry.title);
    const body = normalise(entry.text);
    let score = 0;
    const needles: string[] = [];
    if (title.includes(phrase)) { score += 8; needles.push(phrase); }
    if (body.includes(phrase)) { score += 4; needles.push(phrase); }
    for (const term of terms) {
      if (title.includes(term)) { score += 2; needles.push(term); }
      if (body.includes(term)) { score += 1; needles.push(term); }
    }
    if (score > 0) scored.push({ entry, score, order, needles });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const capped = Math.max(1, Math.min(KNOWLEDGE_SEARCH_RESULTS, Math.floor(limit)));
  return scored.slice(0, capped).map(({ entry, needles }) => ({ title: entry.title, snippet: snippetAround(entry.text, needles) }));
}

/** The only workflow tools: created only when the manifest allowlists them. */
export function workflowTools(workflow: WorkflowSpec): ToolSet {
  const tools: ToolSet = {};
  if (workflow.tools.includes("knowledge_search")) {
    tools.knowledge_search = tool({
      description:
        "Search this bot's own knowledge base (the curated entries in its manifest). Use it for questions about the organization, services, policies or facts this bot was given. Returns at most three short snippets. It cannot browse the web, read files or call other tools. If nothing matches, say you do not know.",
      inputSchema: z.object({
        query: z.string().trim().min(2).max(200).describe("A short natural-language search query."),
      }),
      execute: async ({ query }) => {
        const entries = workflow.knowledge;
        const matches = searchKnowledge(entries, query);
        return { query, matches, count: matches.length, availableEntries: entries.length };
      },
    });
  }
  return tools;
}
