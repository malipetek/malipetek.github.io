/**
 * The bot template's safe GFM renderer (B0 §2.7.1).
 *
 * Raw HTML is never interpreted: the parser builds React nodes from text only.
 * Links accept http(s), mailto and same-app relative paths; everything else is
 * inert text. Model-authored images become a plain link labelled "Image: alt".
 */
import { useState, type ReactNode } from "react";
import { Icon } from "./icons";
import { announce } from "./a11y";

interface SafeLink {
  href: string;
  external: boolean;
}

const RELATIVE_BASE = "https://same-app.invalid/";

export function safeHref(raw: string): SafeLink | null {
  const value = raw.trim();
  if (!value) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  // Browsers treat `\` like `/` in URL paths; `[x](/\evil.example)` would
  // resolve off-origin while merely looking like a relative link.
  if (value.includes("\\") || /%5c/i.test(value)) return null;
  if (value.startsWith("//")) return null;
  try {
    // Absolute http(s) is an explicit external link.
    if (/^https?:/i.test(value)) {
      const absolute = new URL(value);
      return { href: value, external: true };
    }
    const relative = new URL(value, RELATIVE_BASE);
    if (relative.protocol === "mailto:") return { href: value, external: false };
    if (relative.protocol !== "http:" && relative.protocol !== "https:") return null;
    if (relative.origin !== new URL(RELATIVE_BASE).origin) return null;
    return { href: value, external: false };
  } catch {
    return null;
  }
}

function linkNode(href: string, label: ReactNode, key: string): ReactNode {
  const safe = safeHref(href);
  if (!safe) return <span key={key}>{label}</span>;
  if (safe.external) {
    return (
      <a key={key} href={safe.href} target="_blank" rel="noopener noreferrer">
        {label}
        <Icon name="external" className="ext-arrow" />
      </a>
    );
  }
  return <a key={key} href={safe.href}>{label}</a>;
}

function inline(source: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  let buffer = "";
  let n = 0;
  const flush = () => {
    if (buffer) {
      out.push(buffer);
      buffer = "";
    }
  };
  while (i < source.length) {
    const rest = source.slice(i);

    if (rest[0] === "\\" && rest.length > 1) {
      buffer += rest[1];
      i += 2;
      continue;
    }

    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^(`+)([\s\S]*?)\1(?!`)/))) {
      flush();
      let code = m[2].replace(/\n/g, " ");
      if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      out.push(<code key={`${key}-c${n++}`}>{code}</code>);
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^!\[([^\]]*)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"]*)")?\s*\)/))) {
      flush();
      const label = `Image: ${m[1] || "image"}`;
      out.push(<span key={`${key}-img${n++}`}>{linkNode(m[2], label, `${key}-il${n}`)}</span>);
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^\[([^\]]+)\]\(\s*((?:[^\s()]|\([^\s()]*\))+)(?:\s+"([^"]*)")?\s*\)/))) {
      flush();
      out.push(linkNode(m[2], <>{inline(m[1], `${key}-l${n}`)}</>, `${key}-lk${n++}`));
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^<((?:https?:\/\/|mailto:)[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/))) {
      flush();
      const href = /^(https?:|mailto:)/.test(m[1]) ? m[1] : `mailto:${m[1]}`;
      out.push(linkNode(href, m[1], `${key}-al${n++}`));
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^(\*\*|__)(?=\S)([\s\S]+?)\1/))) {
      flush();
      out.push(<strong key={`${key}-b${n++}`}>{inline(m[2], `${key}-bi${n}`)}</strong>);
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^~~(?=\S)([\s\S]+?)~~/))) {
      flush();
      out.push(<del key={`${key}-d${n++}`}>{inline(m[1], `${key}-di${n}`)}</del>);
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^\*(?=[^\s*])([^\n*]+?)\*/))) {
      flush();
      out.push(<em key={`${key}-e${n++}`}>{inline(m[1], `${key}-ei${n}`)}</em>);
      i += m[0].length;
      continue;
    }
    if ((m = rest.match(/^_(?=[^\s_])([^\n_]+?)_(?![A-Za-z0-9])/))) {
      flush();
      out.push(<em key={`${key}-e${n++}`}>{inline(m[1], `${key}-ei${n}`)}</em>);
      i += m[0].length;
      continue;
    }

    buffer += rest[0];
    i++;
  }
  flush();
  return out;
}

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setFailed(false);
      announce("Code copied.");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setFailed(true);
      window.setTimeout(() => setFailed(false), 3000);
    }
  }

  const label = (lang || "CODE").toUpperCase();
  return (
    <div className="codeblock">
      <div className="code-head">
        <span className="code-lang">{label || "CODE"}</span>
        <button type="button" className="code-copy" onClick={copy}>
          <Icon name={copied ? "check" : "copy"} />
          <span>{copied ? "Copied" : failed ? "Couldn't copy" : "Copy"}</span>
        </button>
      </div>
      <pre tabIndex={0} aria-label={`${label || "CODE"} code`}><code>{code}</code></pre>
    </div>
  );
}

type ListData = { ordered: boolean; items: Array<{ text: string; task: boolean | null; children: ListData | null }> };

function renderList(data: ListData, key: string): ReactNode {
  const Tag = data.ordered ? "ol" : "ul";
  return (
    <Tag key={key}>
      {data.items.map((item, i) => (
        <li key={`${key}-i${i}`} className={item.task !== null ? "task-item" : undefined}>
          {item.task !== null && (
            <span className={item.task ? "md-task is-done" : "md-task"} aria-hidden="true">
              {item.task ? "✓" : ""}
            </span>
          )}
          {inline(item.text, `${key}-i${i}`)}
          {item.children && item.children.items.length > 0 ? renderList(item.children, `${key}-ch${i}`) : null}
        </li>
      ))}
    </Tag>
  );
}

function buildList(lines: string[], key: string): ReactNode {
  const root: ListData = { ordered: false, items: [] };
  const stack: Array<{ indent: number; data: ListData }> = [{ indent: -1, data: root }];
  let lastItem: ListData["items"][number] | null = null;
  for (const line of lines) {
    const m = line.match(/^(\s*)([-+*]|\d+[.)])\s+(.*)$/);
    if (!m) {
      // a wrapped continuation line belongs to the item before it
      if (lastItem && line.trim()) lastItem.text += ` ${line.trim()}`;
      continue;
    }
    const indent = m[1].length;
    const ordered = /\d/.test(m[2]);
    let text = m[3];
    let task: boolean | null = null;
    const taskMatch = text.match(/^\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      task = taskMatch[1].toLowerCase() === "x";
      text = taskMatch[2];
    }
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const top = stack[stack.length - 1].data;
    if (top.items.length === 0) top.ordered = ordered;
    const item = { text, task, children: null as ListData | null };
    top.items.push(item);
    const child: ListData = { ordered, items: [] };
    item.children = child;
    lastItem = item;
    stack.push({ indent, data: child });
  }
  return renderList(root, key);
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
}

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  return t.split("|").map((c) => c.trim());
}

function blocks(source: string, key: string): ReactNode[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let block = 0;
  const next = () => `${key}-${block++}`;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const lang = fence[2] || "";
      const code: string[] = [];
      i++;
      const close = new RegExp(`^\\s{0,3}${marker}{${len},}\\s*$`);
      while (i < lines.length && !close.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      i++;
      out.push(<CodeBlock key={next()} lang={lang} code={code.join("\n")} />);
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length <= 2 ? 2 : heading[1].length === 3 ? 3 : 4;
      const content = inline(heading[2], `${key}-h${block}`);
      if (level === 2) out.push(<h2 key={next()}>{content}</h2>);
      else if (level === 3) out.push(<h3 key={next()}>{content}</h3>);
      else out.push(<h4 key={next()}>{content}</h4>);
      i++;
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={next()} />);
      i++;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        q.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      out.push(<blockquote key={next()}>{blocks(q.join("\n"), `${key}-q${block}`)}</blockquote>);
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push(
        <div className="table-wrap" role="region" aria-label={`Table: ${header[0] ?? ""}`} tabIndex={0} key={next()}>
          <table>
            <thead>
              <tr>
                {header.map((cell, ci) => (
                  <th key={ci} scope="col" style={{ textAlign: aligns[ci] as "left" | "center" | "right" }}>{inline(cell, `${key}-th${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {header.map((_, ci) => (
                    <td key={ci} style={{ textAlign: aligns[ci] as "left" | "center" | "right" }}>{inline(row[ci] ?? "", `${key}-td${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^\s*([-+*]|\d+[.)])\s+/.test(line)) {
      const listLines: string[] = [];
      while (i < lines.length) {
        const l = lines[i];
        if (/^\s*([-+*]|\d+[.)])\s+/.test(l) || (/^\s{2,}\S/.test(l) && listLines.length)) {
          listLines.push(l);
          i++;
          continue;
        }
        if (!l.trim()) {
          // a loose list: a blank line then another item still belongs to the list
          let j = i + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          if (j < lines.length && /^\s*([-+*]|\d+[.)])\s+/.test(lines[j])) {
            listLines.push("");
            i++;
            continue;
          }
        }
        break;
      }
      out.push(buildList(listLines, next()));
      continue;
    }

    // paragraph
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) break;
      if (para.length > 0) {
        if (/^\s{0,3}(`{3,}|~{3,})/.test(l) || /^\s{0,3}#{1,6}\s+/.test(l) || /^\s{0,3}>/.test(l)) break;
        if (/^\s*([-+*]|\d+[.)])\s+/.test(l)) break;
        if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(l)) break;
        if (l.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      }
      para.push(l);
      i++;
    }
    const p: ReactNode[] = [];
    para.forEach((l, idx) => {
      const hard = idx < para.length - 1 && (/\s{2,}$/.test(l) || /\\$/.test(l));
      p.push(...inline(l.replace(/(\s{2,}|\\)$/, ""), `${key}-p${block}-${idx}`));
      if (idx < para.length - 1) p.push(hard ? <br key={`${key}-br${idx}`} /> : " ");
    });
    out.push(<p key={next()}>{p}</p>);
  }
  return out;
}

export function Markdown({ text }: { text: string }) {
  return <>{blocks(text, "md")}</>;
}
