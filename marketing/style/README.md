# Writing style: no machine tells

Everything public in our voice (posts, emails, site copy, bios, replies) goes
through this before it ships. It exists because our generated posts were
accurate and still read as machine-written.

**Start with [`voice.md`](voice.md)**: how Ali writes, as rules (show the
style, never announce it), what he offers, and the rule on stories. This file and the
three skills below are the pass that comes after it: they remove machine tells,
and `voice.md` says what should be left.

The canonical house guide is [docs/anti-slop.md](https://github.com/PTechGroup/ptechsolutions/blob/main/docs/anti-slop.md).
Its source article is [Choosing anti-slop skills for writing and code](https://flaviocopes.com/anti-slop/)
by Flavio Copes (updated 2026-12-14).

Three vendored skills do the heavy lifting. All are MIT-licensed; their licence
files sit next to them.

| Skill | What it is for |
| --- | --- |
| [`humanizer/SKILL.md`](humanizer/SKILL.md) | The catalogue: 26 patterns from Wikipedia's "Signs of AI writing", each with examples, and a method (mark, rewrite, check again). By Siqi Chen (blader/humanizer). |
| [`stop-slop/SKILL.md`](stop-slop/SKILL.md) | The short version: eight rules, a pre-send checklist and a 50-point score. Phrase and structure lists in `references/`. By Hardik Pandya. |
| [`unslop/SKILL.md`](unslop/SKILL.md) | The final prose pass: 28 numbered rules and a strict checklist for stock wording, punctuation and filler. By Lauren Tan (pstack). |

## How to use them

1. Read `voice.md`, then write the draft in that voice from the facts
   (`marketing/launch/proof.md`, `src/lib/offer.js`).
2. Mark every tell in it, using humanizer's catalogue. Strongest first.
3. Rewrite the whole piece around its point. Do not patch phrase by phrase.
4. Score it with stop-slop's five dimensions (Directness, Rhythm, Trust,
   Authenticity, Density). Under 40 of 50: rewrite again. (The skill says 35;
   we hold posts to 40.)
5. Read what is left against [`unslop/SKILL.md`](unslop/SKILL.md) and run its
   checklist as a separate final pass, after the rewrite and the stop-slop
   score. This is mandatory. Fix what it marks without changing a fact, number,
   link or Ali's voice.
6. Read it as the reader: a business owner who has never heard of us.

## Our rules on top of the skills

- **Say what happened, not what it means.** "Three minutes of my time, $5.32"
  beats any sentence about what that number proves.
- **No invented audience.** No "the question I hear most", "people always ask",
  "clients tell me". There are no clients yet; `proof.md` says so. Write what
  you did or what the reader can do. A personal story only when Ali wrote it
  for that purpose (`voice.md`, "Stories and claims").
- **End on a fact, a question, the link, or a flat "that's it".** Never on a
  punchline, a moral, or a one-line paragraph built to be quoted. Ali's way of
  stopping is to let the air out, not to land a line.
- **No staged fragments.** "Wrong opening hours. A broken form. A page that
  fails on a phone." is a slide, not a sentence. Write one sentence with the
  examples in it, and use two examples, not three.
- **Lists are for things a reader will scan.** A post with two bullet lists is
  a brochure. Most posts need none.
- **Name the category once, plainly.** "Vibe contracting" is our term (see
  `marketing/kit.md`, "The name"). Define it in a sentence; do not dramatise it.
- **Plain marks.** Commas, full stops and colons. No em dashes in posts and
  email. Straight quotes.

## What the Worker refuses

`worker/src/content.ts` (`SLOP`) rejects a generated post outright when it
contains one of these, because they are the tells that survived every rewrite
we tried. A refused post is not scheduled, and the cycle note says why.

- an em dash
- "not X, but Y" / "it's not X, it's Y" / "not just X"
- throat-clearing: "here's what", "here's the thing", "here's why", "the truth
  is", "let that sink in", "make no mistake", "full stop"
- stock AI words: delve, tapestry, testament, game-changer, seamless(ly),
  leverage, unlock, elevate, empower, supercharge, robust, pivotal,
  ever-evolving, "in today's", "in a world where", "at its core", additionally,
  crucial, enhance, foster, landscape, showcase, underscore, vibrant
- chatbot lines or canned transitions: "it is worth noting", "in conclusion",
  "let's dive in", "I hope this helps"
- inflated phrases: "serves as", "stands as", "boasts", "plays a crucial role"
- invented audience: "the question I hear most", "people always ask", "clients
  tell me"
- a self-label about style: "I'm bad at sales", "I'm not a marketer", "to be
  honest", "I'll say it plainly"

Everything else in the three skills is judgement, and the score in step 4 is
where it gets applied.
