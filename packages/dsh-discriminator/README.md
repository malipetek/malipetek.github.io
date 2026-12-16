# @malipetek/dsh-discriminator

A user-triggered adversarial reviewer for a DeepSeek Harness conversation.

When the main agent's answer feels tailored to what you want to hear, run:

```
/discriminate [optional focus]
```

## Install

```sh
dsh plugin add @malipetek/dsh-discriminator
```

Restart DeepSeek Harness after installing so the Host half and the card renderer load.

The plugin then:

1. **Forks the conversation** into a real child session titled `Discriminator — <focus>`.
2. Marks the forked agent as the **Discriminator** and pins it to
   `opencode-go` / `deepseek-v4.1-flash`. It gets two extra tools:
   - `discriminator_ask_main` sends one pointed question to the main agent in the
     original conversation, waits for the main agent's turn to finish, and returns
     its answer.
   - `discriminator_verdict` records the final structured findings.
3. Lets the Discriminator question the main agent up to **3 times** by default.
   The questions appear in the original chat as collapsed context notices; the
   main agent's answers appear there as normal replies.
4. Returns to the main chat with a **Discriminator card** in the command row showing
   three lists:
   - **What the Discriminator claims** — concrete accusations of sycophancy,
     flattery or sugarcoating, grounded in the transcript or the interrogation.
   - **What the main agent insists on** — what it still stands behind after
     questioning.
   - **What the main agent confessed** — what it actually conceded.
   It also shows the summary, number of questions, and a button to open the
   interrogation fork.

## What is recorded

Everything stays in ordinary Session history. The fork is a normal child session;
the questions are `user/message` events with a `discriminator-question` source
(shown as a context notice, not as a human message); the answers are ordinary
assistant messages; the verdict rides the existing `command/run` / `command/done`
lifecycle of the slash command. No new session event type is added.

## Limits

- One investigation per conversation at a time. The chat must be idle when
  `/discriminate` runs, and there must already be a main-agent answer.
- Each run makes model requests for the Discriminator and for the main agent's
  answers; the default cap is 3 questions. Default whole-run timeout: 10 minutes.
- The forked Discriminator is pinned by default to `opencode-go` /
  `deepseek-v4.1-flash`, regardless of the route selected in the source chat.
- Before its first request, every surviving inherited image is replaced by the
  normal `image/offload` text placeholder: this gateway has repeatedly rejected
  the forked conversation's image payload with an upstream base64 400. The text
  transcript, tools, and model are unchanged. If a turn still ends in an
  upstream `INVALID_REQUEST` / base64 decode error, the plugin retries that
  turn up to twice (offloading any image still present first).
- The Discriminator is told to be evidence-bound and not to modify files. It is
  not otherwise sandboxed: it inherits the forked conversation's tools and model.
  An answer from the main agent can use its normal tools too.
- If the Discriminator stops without calling `discriminator_verdict`, the card
  reports that failure. If the fork exists, its link is still shown.
- Turning the plugin off removes the command and the card renderer. Existing forks
  and their logs remain.

## Configuration

`cordis.patch.yml` in this package sets the defaults:

```yaml
config:
  maxQuestions: 3   # 1–8
  timeoutMs: 600000 # at least 10000; whole investigation
  model:
    provider: opencode-go
    model: deepseek-v4.1-flash
```

Use the plugin's row in the Loader configuration to change them for your profile.

## Files

- `index.js` — Host half: `/discriminate` command, fork orchestration, scoped tools.
- `client.js` — Client half: Chat node Definition and the Discriminator card.
- `cordis.patch.yml` — bundle patch.
- `locale/*.json`, `icon.svg` — Plugin Manager display metadata and artwork.
- `docs/rendered-error-card.webp` — live screenshot of the error card from the busy-turn guard.

## Verification

`node --test test/helpers.test.mjs test/orchestration.test.mjs` — 21 tests covering answer extraction, the model pin, inherited-image offloading, retries, the card payload and cleanup.

Installed and enabled in the `desktop` profile; the slash command, busy-turn guard, and error card were verified in a live Harness session. A full interrogation against live models has not yet completed end-to-end.
