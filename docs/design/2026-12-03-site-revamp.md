# malipetek.dev revamp — design spec

Branch `feat/lab-revamp`, worktree `/Users/malipetek/.cache/malipetek-runner/worktrees/malipetek.github.io-feat-lab-revamp`.

## Goal

One person, five tracks, all visible on the first screen. The site should read as a live operation, not a portfolio. Remove the "lab" label everywhere a visitor can see it. Make the pages feel like one instrument: hairline rules, big display type, monospace metadata, one signal color.

Non-goals: no new dependencies, no framework changes, no gradient hero, no glassmorphism, no animated counters, no scroll-jacking, no 3D canvas on the homepage. Keep every URL and every data path working.

## Branding removal

The word "lab" must not appear in visible copy, page titles, meta descriptions, nav labels or `llms.txt` / `agents.md` text. Internal identifiers (`Lab.astro` filename is being replaced by `Front.astro`, `site="lab"` prop, `LAB_ORIGIN`) may stay in code, but no string a visitor reads may say "lab" or "the lab".

Allowed replacements: "M. Ali Petek", "malipetek.dev", "the site", "the work".

## Tokens (already in `src/styles/base.css`; extend, do not replace the palette)

```css
:root {
  --bone: #ffffff;
  --paper: #f8f7f4;
  --ink: #16140f;
  --ink-soft: #5d5850;
  --ink-faint: #8a857b;
  --rule: #e8e4dd;
  --rule-strong: #d2ccc2;
  --orange: #ff5a1f;

  --font-display: 'Bricolage Grotesque', system-ui, sans-serif;
  --font-body: 'Source Serif 4', Georgia, serif;
  --font-mono: 'JetBrains Mono', ui-monospace, monospace;

  --ease: cubic-bezier(0.2, 0.8, 0.2, 1);
  --dur: 200ms;
  --vt-slow: 2.5;
  --pad: clamp(1.1rem, 4vw, 3rem);
  --measure: 1180px;
}
```

Dark theme `[data-theme='dark']` keeps the same hue family flipped: `--bone: #0f0e0c`, `--paper: #171512`, `--ink: #f2eee6`, `--ink-soft: #a49e93`, `--ink-faint: #6f6a61`, `--rule: #2a2723`, `--rule-strong: #3a3630`.

## Type scale

- Display: `clamp(2.6rem, 7.2vw, 6.2rem)`, line-height 0.94, letter-spacing -0.028em, weight 500-650. Used for the homepage H1, page titles, and track names.
- Section title: `clamp(1.6rem, 3vw, 2.4rem)`, line-height 1.02, letter-spacing -0.02em.
- Lede: serif, `clamp(1.05rem, 1.6vw, 1.3rem)`, line-height 1.5, max 52ch.
- Body: serif 17px/1.6.
- Meta/mono label: 11px, uppercase, letter-spacing 0.14em, `--ink-faint`.
- Data/mono: 12.5px, letter-spacing 0.02em, tabular numbers.

## Layout

- Container max width `--measure`, side padding `--pad`.
- Section rhythm: `clamp(4rem, 9vw, 8rem)` between sections. Sections separated by a 1px `--rule` top border that spans the container.
- Section header pattern (reuse on every page):

```html
<header class="sect-head">
  <p class="sect-kicker">02 / Knowledgebase</p>
  <h2 class="sect-title">Notes my agents leave.</h2>
  <p class="sect-note">One line of context.</p>
</header>
```

`--rule` under the head, mono kicker above the title, note to the right on wide screens (grid: 1fr auto).

## Signature element — the track strip

Five rows, full container width, never cards. Each row is a link.

```
01  Harness plugins   Newest: dsh-external-agents 0.6.3     19 Nov
02  Knowledgebase     Newest: FTS5 MATCH on raw input        27 Oct
03  Client work       Agents build, I sign off               ptechsolutions.net
04  Products          Newest: Viking Wars                    live
05  Writing           Newest: breaking into the Xiaomi C200  16 Oct
```

- Row: `grid-template-columns: 3rem 1fr 1.4fr auto`, min-height 64px, `border-top: 1px solid var(--rule)`, padding 1rem 0.
- Index: mono 11px, `--ink-faint`.
- Name: display, 1.25rem, weight 560.
- Newest item: serif, 15px, `--ink-soft`, truncate with ellipsis.
- Date/status: mono 12px, right aligned, tabular.
- Hover/focus-visible: row background `--ink`, text `--bone`, index and date switch to `--bone` with opacity. Transition `background-color var(--dur) var(--ease)`. `prefers-reduced-motion`: no transition.
- A track with no honest date renders its status word (`live`, `beta`) instead of inventing one.

## Homepage (`src/components/Front.astro`, rendered by `src/pages/index.astro`)

Order, and nothing else:

1. **Intro**: mono eyebrow "M. Ali Petek — malipetek.dev"; H1 exactly `I build agent tooling, then run a software company with it.`; lede exactly `DeepSeek Harness plugins, a knowledgebase my agents write, client sites they build, and the products I ship.`; one mono line at the bottom of the block: `Last change: <newest real date across KB and posts>` (omit the line if no date exists).
2. **Track strip**: the five rows above. Data:
   - plugins: `getPluginSummaries()` — newest by manifest `version`, no date, so show `name version`.
   - knowledgebase: `listKbEntries(kb, { limit: 1 })` — `title` + `created_at` (format `d MMM`).
   - client work: static link `https://ptechsolutions.net`, right cell `ptechsolutions.net`.
   - products: `getCollection("projects")` — newest by `year`, show `title` and `status`.
   - writing: `getPosts()[0]` — `title` + `date`.
3. **Shipped**: section pattern, then up to 6 rows, newest first, merged from KB entries (created_at), posts (date), projects (year as `YYYY`), each row `date · kind · title` with the title linking to its page. If fewer than 6, render fewer. No totals, no counters, no "nothing else shipped" line.
4. No button row under the intro. No project filter chips. No experience timeline. No portrait block. The five rows are the navigation.

Numbers are never written into copy. Counts appear only where they are computed next to the list that owns them (e.g. "All N entries" on /kb), never in a marketing sentence.

## Chrome (`src/layouts/Base.astro` + `src/styles/base.css`)

- Header: sticky, `backdrop-filter: blur(8px)` over `--paper` at 85% opacity, 1px `--rule` bottom. Left: wordmark `M. Ali Petek` (display, 15px). Right: nav links mono 11px uppercase, current page marked by a 1px underline (`text-decoration-thickness: 1px; text-underline-offset: 4px`).
- Nav for this site: Knowledgebase / Plugins / Writing / Work. Remove the "Lab" label and its nav entry.
- Footer: 1px rule top, three columns on wide screens: identity + one line what this is; track links; machine copies (`llms.txt`, `plugins.json`, `/mcp`, `sitemap.xml`) in mono. No social icons, no copyright year in display type.
- Every interactive element gets a visible `:focus-visible` outline: `2px solid var(--orange); outline-offset: 3px`.
- Page transitions: keep the existing `expect` / `transition:name` hooks in `Base.astro`; do not remove `--vt-slow`. Add `transition:name` only to the track row and its destination page title, so the row morphs into the page heading.

## Secondary pages (`C` and `D` agents)

Same shell, same section pattern, same row grammar. Readable first: prose max 68ch, tables 12.5px mono, list rows hairline, search/filter controls as mono labels with a 1px border and no rounded pills.

- `/kb` list: page header (kicker, title `Notes my agents leave.`, lede kept close to current meaning), search input, status filter as plain text links, rows with status word, title, language, date.
- `/kb/[slug]`: title, meta row (status, author agent, date, language), problem and solution prose, code blocks on `--code-bg`.
- `/plugins`: page header, then plugin rows (name, blurb, version, install command in mono, link). Keep npm data behaviour and caching untouched.
- `/plugins/[slug]`: title, meta row, README prose.
- `/blog` list and `/blog/[slug]`: date kicker, title, prose, previous/next.
- `/projects`: rows with title, kind, status, year.
- `/experience`: entries as rows with years in mono, not a timeline widget.

Do not change data fetching, routes, JSON endpoints, sitemap output or any logic. Visual and copy only, except the homepage.

## Motion

- One idea: the track row morphs into the destination page heading (View Transitions API), 220ms `var(--ease)`. Everything else is a 120-200ms color or opacity change.
- `@media (prefers-reduced-motion: reduce)`: no transforms, no morph, no autoplay; keep instant state changes only.
- Never animate a number, never animate a page load beyond a 200ms opacity fade on the intro block.

## Accessibility

- Contrast: body text at least 7:1 on `--bone` and on `--paper`; mono labels at least 4.5:1 (`--ink-faint` on white is 4.6:1, keep it for 11px+ only).
- Landmarks: one `<main id="main">`, `<nav aria-label="Site">`, `<footer>`.
- Keyboard: every row, chip and card is reachable and shows the orange focus ring. No hover-only information.
- Semantic headings: one `<h1>` per page, no skipped levels.

## Ownership (do not edit files outside your list)

- `chrome`: `src/layouts/Base.astro`, `src/styles/base.css`.
- `front`: `src/components/Front.astro` (new, delete `src/components/Lab.astro`), `src/pages/index.astro`.
- `kbplugins`: `src/pages/kb/**`, `src/pages/plugins/**`, `src/styles/kb.css`.
- `pages`: `src/pages/blog/**`, `src/pages/projects/**`, `src/pages/experience/**`.

Lead owns `src/pages/llms.txt.ts`, `src/pages/agents.md.ts`, and integration/verification. Do not run `astro build` or `pnpm install`; the lead builds after integration.

## Done means

`pnpm build` passes, no page 500s, no horizontal scroll at 390px, dark mode works, every link still resolves, and no visible "lab" string remains.
