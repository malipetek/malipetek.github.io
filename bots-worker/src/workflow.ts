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

import { KNOWLEDGE_SEARCH_RESULTS, KNOWLEDGE_SNIPPET_CHARS } from "./workflow-shape.ts";
import type { KnowledgeEntry, KnowledgeHit, WorkflowSpec } from "./workflow-shape.ts";
export { WORKFLOW_TOOL_NAMES, KNOWLEDGE_LIMITS, KNOWLEDGE_SEARCH_RESULTS, KNOWLEDGE_SNIPPET_CHARS, validateWorkflow, workflowOf } from "./workflow-shape.ts";
export type { WorkflowToolName, KnowledgeEntry, WorkflowSpec, KnowledgeHit } from "./workflow-shape.ts";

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
