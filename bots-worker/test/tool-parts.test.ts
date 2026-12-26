// B4: cite Think 0.26.1's persistence format — both `tool-<name>` and
// `dynamic-tool` UIMessage parts exist, each with state/input/output. The
// client renders only those parts and never invents a reasoning step.
import test from "node:test";
import assert from "node:assert/strict";
import { messageToolParts, toolActivityOf, toolKnowledgeMatches, toolNameOf } from "../src/client/tool-parts.ts";

const dynamic = {
  type: "dynamic-tool",
  toolName: "knowledge_search",
  toolCallId: "call-1",
  state: "output-available",
  input: { query: "allergens" },
  output: { query: "allergens", matches: [{ title: "Allergens", snippet: "Waffles contain wheat and egg." }], count: 1 },
};
const staticPart = {
  type: "tool-knowledge_search",
  toolCallId: "call-2",
  state: "input-available",
  input: { query: "cart hours" },
};

test("Think tool wire format: both tool-<name> and dynamic-tool are rendered; plain text is not a tool step", () => {
  const parts = messageToolParts([
    { type: "text", text: "Hello" },
    dynamic,
    staticPart,
    { type: "reasoning", text: "not shown" },
    { type: "dynamic-tool", toolName: "knowledge_search", state: "input-streaming", input: {} },
  ]);
  assert.equal(parts.length, 3);
  assert.equal(toolNameOf(dynamic), "knowledge_search");
  assert.equal(toolNameOf(staticPart), "knowledge_search");
  assert.equal(toolNameOf({ type: "tool-something_else" }), "something_else");
  assert.equal(messageToolParts(undefined).length, 0);
});

test("tool activity is truthful: searching, found matches, no match, failed", () => {
  const found = toolActivityOf(dynamic);
  assert.equal(found.done, true);
  assert.equal(found.failed, false);
  assert.equal(found.query, "allergens");
  assert.equal(found.matches?.length, 1);
  assert.match(found.summary, /^Searched the knowledge base — 1 match$/);
  assert.deepEqual(toolKnowledgeMatches(dynamic)?.map((m) => m.title), ["Allergens"]);

  const searching = toolActivityOf(staticPart);
  assert.equal(searching.done, false);
  assert.equal(searching.failed, false);
  assert.equal(searching.summary, "Searching the knowledge base…");

  const noMatch = toolActivityOf({ ...dynamic, output: { matches: [], count: 0 } });
  assert.match(noMatch.summary, /no match/);
  assert.deepEqual(noMatch.matches, []);

  const failed = toolActivityOf({ ...dynamic, state: "output-error", errorText: "nope", output: undefined });
  assert.equal(failed.failed, true);
  assert.equal(failed.summary, "Knowledge search failed");
  assert.equal(failed.matches, null, "a failed call never shows old matches");
});

test("tool activity bounds rendering to three matches and 200-char query", () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ title: `T${i}`, snippet: "x" }));
  assert.equal(toolKnowledgeMatches({ ...dynamic, output: { matches: many } })?.length, 3);
  assert.equal(toolActivityOf({ ...dynamic, input: { query: "q".repeat(500) } }).query?.length, 200);
  assert.equal(toolActivityOf({ type: "tool-unknown", state: "output-available", input: {} }).summary, "Unknown finished");
});

test("B4R P3: malformed persisted tool parts never crash ToolActivity; placeholders/skips are safe", () => {
  const badName = { type: "dynamic-tool", toolName: 42, state: "output-available" } as any;
  assert.equal(toolNameOf(badName), "unknown");
  const badNameView = toolActivityOf(badName);
  assert.equal(badNameView.name, "unknown");
  assert.equal(badNameView.label, "Unknown");
  assert.equal(badNameView.done, true);
  assert.equal(badNameView.summary, "Unknown finished");

  // matches: [null] used to throw "reading 'title'" during render.
  const nullMatch = { ...dynamic, output: { matches: [null, { title: "Kept", snippet: "safe" }, 7, ["x"]] } };
  assert.deepEqual(toolKnowledgeMatches(nullMatch), [{ title: "Kept", snippet: "safe" }]);
  assert.match(toolActivityOf(nullMatch).summary, /1 match/);
  const onlyNull = { ...dynamic, output: { matches: [null] } };
  assert.deepEqual(toolKnowledgeMatches(onlyNull), []);
  assert.match(toolActivityOf(onlyNull).summary, /no match/);

  // Bad state/input/output shapes: normalize to a truthful not-complete view,
  // never throw. An object entry with a non-string title renders a placeholder.
  const badShapes = { type: "dynamic-tool", toolName: "knowledge_search", state: 42, input: ["query"], output: { matches: "not-an-array" } } as any;
  const badView = toolActivityOf(badShapes);
  assert.equal(badView.state, "");
  assert.equal(badView.query, null);
  assert.equal(badView.matches, null);
  assert.equal(badView.done, false);
  assert.equal(badView.summary, "Searching the knowledge base…");

  const badTitle = { ...dynamic, output: { matches: [{ title: 42, snippet: null }] } } as any;
  assert.deepEqual(toolKnowledgeMatches(badTitle), [{ title: "Untitled", snippet: "" }]);

  assert.deepEqual(messageToolParts(undefined), []);
  assert.deepEqual(messageToolParts(null as any), []);
  assert.deepEqual(messageToolParts("bad" as any), []);
});
