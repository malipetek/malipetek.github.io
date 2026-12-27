import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { HOUSE_WRITING_RULE } from "../../shared/house-writing-rule.ts";

const poppy = JSON.parse(readFileSync(new URL("../manifest/poppy.json", import.meta.url), "utf8"));
const waffle = JSON.parse(readFileSync(new URL("../manifest/waffle.json", import.meta.url), "utf8"));

const CF_STUB =
  "class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n" +
  "class RpcTarget {}\nclass WorkerEntrypoint {}\nclass WorkflowEntrypoint {}\nclass EmailMessage {}\n" +
  "const env = {};\nmodule.exports = { DurableObject, RpcTarget, WorkerEntrypoint, WorkflowEntrypoint, EmailMessage, env };";

const bundled = await build({
  entryPoints: [new URL("../src/agent.ts", import.meta.url).pathname],
  bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent",
  banner: { js: 'import { createRequire as __ptechCreateRequire } from "node:module"; globalThis.require = __ptechCreateRequire(import.meta.url);' },
  plugins: [{ name: "cf", setup(b) {
    b.onResolve({ filter: /^cloudflare:/ }, (a) => ({ path: a.path, namespace: "cfstub" }));
    b.onLoad({ filter: /.*/, namespace: "cfstub" }, () => ({ contents: CF_STUB, loader: "js" }));
  } }],
});
const tmp = join(import.meta.dirname, ".tmp-house-writing.mjs");
writeFileSync(tmp, bundled.outputFiles[0].text);
const { BotAgent } = (await import(pathToFileURL(tmp).href)) as { BotAgent: any };
try { unlinkSync(tmp); } catch {}

function promptFor(manifest: unknown): string {
  const agent = Object.create(BotAgent.prototype) as any;
  Object.defineProperty(agent, "cachedManifest", { value: manifest });
  return agent.getSystemPrompt();
}

const count = (text: string) => text.split(HOUSE_WRITING_RULE).length - 1;

test("house writing rule: every plain bot prompt gets the versioned rule once", () => {
  assert.match(HOUSE_WRITING_RULE, /^House writing rule v1:/);
  const plain = { ...poppy, persona: { ...poppy.persona, systemPrompt: "You are a plain test bot." } };
  assert.equal(promptFor(plain), `You are a plain test bot.\n\n${HOUSE_WRITING_RULE}`);
});

test("house writing rule: it follows the operator prompt and knowledge_search hint", () => {
  const prompt = promptFor(waffle);
  assert.match(prompt, /knowledge_search tool/);
  assert.ok(prompt.indexOf("knowledge_search tool") < prompt.indexOf(HOUSE_WRITING_RULE));
  assert.ok(prompt.endsWith(`\n\n${HOUSE_WRITING_RULE}`));
  assert.equal(prompt.includes(waffle.workflow.knowledge[0].text), false);
});

test("house writing rule: an existing copy in the bot prompt is not duplicated", () => {
  const existing = `${poppy.persona.systemPrompt}\n\n${HOUSE_WRITING_RULE}\n\nKeep this custom line.`;
  const manifest = { ...poppy, persona: { ...poppy.persona, systemPrompt: existing } };
  const prompt = promptFor(manifest);
  assert.equal(prompt, existing);
  assert.equal(count(prompt), 1);
});
