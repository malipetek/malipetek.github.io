/**
 * Start the admin superagent conversation.
 *
 * The superagent is a Harness session, not a second chat: the Host registers
 * the admin tools, so starting one means creating a session, sending the admin
 * brief as its first prompt, and handing it to the main view. The reference is
 * released as soon as the prompt is accepted — the main view retains its own.
 *
 * @param {object} options
 * @param {object} options.sessions - The client Sessions service (`ctx.sessions`).
 * @param {(sessionId: string) => void} [options.open] - Opens the conversation in the main view.
 * @param {string} options.brief - The first prompt, verbatim.
 * @param {string} [options.title] - Names the conversation, so the tab and the
 *   session list do not show the brief's first line.
 * @param {string|string[]} [options.preset] - Permission preset the
 *   conversation runs under, or presets to try in order (the first one the
 *   host knows wins). It has to ask, or the admin gate's approval card is
 *   never shown and every gated write fails closed.
 * @param {string} [options.cwd] - Folder the conversation runs in, so the
 *   sidebar groups admin conversations instead of dropping them in Unsorted.
 * @param {(sessionId: string) => void} [options.remember] - Records the id for "continue".
 * @returns {Promise<string>} The conversation id.
 */
/** True when `/permission` did not switch (unknown preset or a failed call). */
function refused(result) {
  if (result?.ok === false) return true;
  const value = result?.value ?? result;
  if (value?.kind === 'error') return true;
  return /unknown preset/i.test(String(value?.text ?? ''));
}

export async function startSuperagent({ sessions, open, brief, title, preset, cwd, remember }) {
  if (typeof sessions?.create !== 'function') throw new Error('This host cannot start a conversation.');
  const sessionId = await sessions.create(cwd ? { cwd } : {});
  const reference = sessions.retain(sessionId, { source: 'workspaceOperation' });
  try {
    await reference.ready;
    const session = reference.binding.session;
    // The card only appears under a preset that asks. A host without the
    // command keeps its own preset and the gate stays closed on writes.
    if (preset && typeof session.command === 'function') {
      for (const name of [preset].flat().filter(Boolean)) {
        const result = await session.command(`/permission ${name}`).catch(() => ({ ok: false }));
        if (!refused(result)) break;
      }
    }
    const result = await session.prompt([{ type: 'text', text: String(brief) }], 'queue');
    if (result?.ok === false) throw new Error(result.error?.message ?? 'The conversation rejected the brief.');
    // A name is cosmetic: the brief still went out if the rename fails.
    if (title && typeof session.rename === 'function') {
      await session.rename(title).catch(() => undefined);
    }
    if (typeof open === 'function') open(sessionId);
  } finally {
    reference.release();
  }
  if (typeof remember === 'function') remember(sessionId);
  return String(sessionId);
}
