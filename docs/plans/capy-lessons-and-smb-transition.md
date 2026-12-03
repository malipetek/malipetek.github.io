# Capy.ai Product & UI Lessons + SMB IT-Team Transition Strategy

Captured from our product review of `capy.ai` and business/social strategy discussion for PTech (`ptechsolutions.net`, `PTech Admin`, `dsh-admin`).

---

## 1. Core Positioning Difference

- **Capy (`capy.ai`)** builds agent swarms for **engineering teams** (CTOs, staff engineers, parallel PRs, 120 threads, cloud microVMs, cron automations).
- **PTech** builds an AI-powered software operating system for **medium-sized businesses and agencies** catching the AI transformation window — buyers who want reliable **outcomes, previews, guardrails, and clear decisions**, not raw DevOps or swarm jargon.
- **Rule 1 applies everywhere:** every lesson below extends an existing PTech primitive rather than adding a parallel system.

---

## 2. Capy Concepts & UI Patterns — Adopted Now (Phase 1)

| Capy Concept | PTech Extension (Existing Path) | Why It Matters |
|---|---|---|
| **Captain "Only what needs you" Digest + 1-line steer** | Top of Admin Project Overview (`packages/admin-ui/src/project.jsx`) & Client Portal `ProjectView` (`src/components/portal/views.jsx`) + `POST /admin/projects/:id/steer` & `POST /portal/projects/:id/steer` | Replaces passive ticket lists with an executive "Waiting on you / In progress / Ready" strip and 1-line commands (`approve #12`, `dismiss #12`, `remember: ...`, `run watchmen`, or file a change). |
| **Guided Review in Chapters + Visual Proof** | `TicketView.jsx` (`ReviewChapters` card) backed by existing `workPacket`, `verify`, `screenshots`, and preview site | Non-technical business owners approve faster when a change reads as **1. What changed → 2. Visual proof → 3. Risk & decision** instead of raw diffs or long message logs. |
| **Persistent "Drive" / Memory ("Remember this rule")** | Existing `projects.house_rules` + `remember_house_rule` tool in `worker/src/onboarding.ts` & `/steer` | Saying *"remember: never change pricing without owner approval"* immediately writes a durable house rule every future agent run obeys. |
| **"Run-when" Plain-English Trigger Filter + Burst Grouping** | Existing `WatchmenConfig` (`runWhen`) in `worker/src/watchmen.ts` + 5-minute Slack burst grouping in `worker/src/frontline.ts` | Makes Watchmen and noisy SMB Slack/support channels safe to connect without spamming duplicate proposals. |
| **Dense, Scannable Rows + Visual Cadence** | Admin Project Overview & Watchmen setup card (`project.jsx`, `styles.js`) | Crisp 4-token rows (Title · State · Source/Runner · Age) and a clean daily cadence/cap strip — zero card-inside-card clutter, full `--ui-*` token compliance. |

---

## 3. Capy Ideas Intentionally Deferred (Phase 2+)

Keep these out of the non-technical client path until there is pulled demand:

1. **BYO Model Subscriptions & Live Quota Bars:** Connect a customer's or operator's own Claude/Codex/Copilot/DeepSeek keys/subscriptions with zero markup and live usage bars. Strong fit for `PTech Admin` desktop app & `users.advanced` agency accounts.
2. **Automated Browser & Mobile Click-Through Video QA:** Running a cloud browser / iOS simulator pass after each build and attaching a short walkthrough clip directly to Chapter 2 (Visual Proof) of the Review Card.
3. **Multiplayer Shared Captains Across Orgs:** Multiple client stakeholders + PTech operators steering one shared project captain with mention notifications and cross-project handoffs.
4. **Raw Developer Swarm Controls (`120 threads`, VM sizing, raw cron):** Keep hidden behind `users.advanced` or Admin Workbench only — never expose to regular SMB clients.

---

## 4. Social & Business Strategy: SMB IT-Team Transitions

### The Real Objection
Medium-sized business owners (10–150 people) often hesitate on AI software transformation for two intertwined reasons:
1. **Moral guilt & loyalty:** Letting go of 1–3 long-time IT staff feels wrong and damages company culture.
2. **Tribal knowledge fear:** Those employees hold undocumented domain context, DNS/Apple/hosting credentials, and legacy quirks — and they are the exact people needed to connect GitHub, Cloudflare, and App Store Connect during onboarding.

### Why NOT to Build a Fractional Hiring Marketplace Yet
- **No demand floor yet:** Promising displaced staff *"fractional work on PTech"* before PTech has 15–20+ active paying clients risks an empty promise (worse morally than being candid).
- **Two businesses at once:** A two-sided talent marketplace introduces payroll, contractor classification, vetting, utilization guarantees, and dispute overhead that would stall core product traction.
- **Adverse handover psychology:** Framing PTech as *"the tool replacing you"* turns the internal IT person into an adversary instead of an onboarding ally.

### The Two-Phase Humane Playbook

#### Phase 1 (Now — 0 to 15 paying clients)
1. **Primary Sales Framing — "Multiply your IT team / freeze hiring":**
   - Position PTech to turn 1–3 overloaded IT generalists into a 10-person software factory (stopping $150k–$300k/yr in new hires or agency burn).
   - Turns internal IT into the **champion** who connects keys, sets House Rules, and approves previews.
2. **When a Company Genuinely Must Downsize — 60–90 Day Transition Operator Seat:**
   - Give the outgoing engineer an **Approver / Operator seat** on PTech (`user_projects.project_role = 'approver'`, already built).
   - Their *own* employer keeps them on a light 5–10 hr/wk transition retainer for 60–90 days to codify tribal knowledge into PTech **House Rules** and approve the first wave of AI previews while they transition cleanly to their next role or independent consulting.
   - Zero payroll or utilization liability for PTech; maximum peace of mind for the business owner; dignified off-ramp for the employee.

#### Phase 2 (Once Active Paying Clients ≥ 15–20 and Operator Review Queue Overflows)
- **PTech Certified Operator Network:**
  - Invite the strongest ex-client engineers and independent technical leads onto multi-project operator seats in `PTech Admin` (already supports project-scoped access).
  - One strong operator oversees 5–10 SMB projects (reviewing chaptered previews, steering agents, handling escalations) on a real revenue-share / per-client retainer backed by live paying demand.
  - Converts AI displacement into leverage and real multi-client income — only once the demand engine is proven.
