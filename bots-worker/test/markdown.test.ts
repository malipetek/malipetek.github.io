// The Markdown renderer is a .tsx module; bundle it with esbuild for Node and
// render to static HTML (no browser needed) to check the safety contract.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const bundle = await build({
  entryPoints: [new URL("../src/client/markdown.tsx", import.meta.url).pathname],
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  packages: "external",
  write: false,
});
const tmp = join(import.meta.dirname, ".tmp-markdown.mjs");
writeFileSync(tmp, bundle.outputFiles[0].text);
const { Markdown } = await import(pathToFileURL(tmp).href + `?${Date.now()}`);
const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

test("raw HTML is text, never elements; javascript: links are inert", () => {
  const html = render('<img src=x onerror=alert(1)> and [x](javascript:alert(1)) and [ok](https://example.com)');
  assert.equal(html.includes("<img"), false);
  assert.equal(html.includes("&lt;img"), true);
  assert.equal(html.includes('href="javascript'), false);
  assert.equal(html.includes("</span>)"), false);
  assert.equal(html.includes('href="https://example.com"'), true);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
});

test("image tokens become a safe link labelled with alt text", () => {
  const html = render("![a chart](https://example.com/chart.png)");
  assert.match(html, /href="https:\/\/example\.com\/chart\.png"/);
  assert.match(html, />Image: a chart</);
  assert.equal(html.includes("<img"), false);
});

test("loose ordered lists stay one numbered list (not one list per item)", () => {
  const html = render("1. **one**\n\n2. two\n\n3. three");
  assert.equal((html.match(/<ol/g) || []).length, 1);
  assert.equal((html.match(/<li/g) || []).length, 3);
  assert.equal(html.includes("<ol></ol>"), false);
  assert.match(html, /<ol><li><strong>one<\/strong><\/li><li>two<\/li>/);
});

test("nested lists and task lists render", () => {
  const html = render("- parent\n  - child\n- sibling\n\n- [x] done\n- [ ] open");
  assert.equal((html.match(/<ul/g) || []).length, 2);
  assert.equal(html.includes("child"), true);
  assert.equal(html.includes("md-task is-done"), true);
  assert.equal(html.includes("task-item"), true);
});

test("GFM table is a labelled keyboard region; headings are h2/h3/h4 only", () => {
  const html = render("| Check | Result |\n| --- | --- |\n| DNS | Pass |\n\n# Big\n\n### Three\n\n##### Five");
  assert.match(html, /role="region" aria-label="Table: Check" tabindex="0"/);
  assert.equal((html.match(/<th[ >]/g) || []).length, 2);
  assert.equal(html.includes("<h1"), false);
  assert.equal(html.includes("<h2>Big</h2>"), true);
  assert.equal(html.includes("<h3>Three</h3>"), true);
  assert.equal(html.includes("<h4>Five</h4>"), true);
});

test("fenced code has a language label, copy button and a labelled scrollable pre", () => {
  const html = render("```ts\nconst x = 1 < 2;\n```");
  assert.match(html, /class="codeblock"/);
  assert.match(html, /class="code-lang">TS</);
  assert.match(html, /class="code-copy"/);
  assert.match(html, /<pre tabindex="0" aria-label="TS code">/);
  assert.equal(html.includes("1 &lt; 2"), true);
});

test("hard breaks and autolinks", () => {
  const html = render("line one  \nline two\n\n<https://ptechsolutions.net>");
  assert.equal(html.includes("<br/>"), true);
  assert.equal(html.includes('<a href="https://ptechsolutions.net"'), true);
});

test("link policy only allows same-origin relative hrefs (backslash/encoded-backslash bypasses are rejected)", () => {
  // [x](/\evil.example) used to pass startsWith('/') but new URL resolves it to https://evil.example/.
  const bad = render("[x](/\\evil.example) and [y](/%5cevil.example) and [z](//evil.example)");
  assert.equal(bad.includes("evil.example\""), false);
  assert.equal(bad.includes("href=\"https://evil.example"), false);
  assert.equal(bad.includes("href=\"/\\evil"), false);
  assert.equal(bad.includes("href=\"/%5c"), false);
  assert.equal(bad.includes(">x</span>"), true);
  assert.equal(bad.includes(">y</span>"), true);
  assert.equal(bad.includes(">z</span>"), true);
  const good = render("[docs](/docs/guide?q=1#top) and [mail](mailto:hi@example.com) and [ext](https://example.com/x)");
  assert.equal(good.includes('href="/docs/guide?q=1#top"'), true);
  assert.equal(good.includes('href="mailto:hi@example.com"'), true);
  assert.match(good, /href="https:\/\/example\.com\/x" target="_blank"/);
  // URL parsing normalizes `/a/../b`; it stays same-origin and is safe.
  const normalized = render("[n](/a/../b)");
  assert.equal(normalized.includes('href="/a/../b"'), true);
});
