import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFollowUp, buildPrompt, factorySection, reviewSummary } from './prompt.mjs';

const ticket = { id: 12, title: 'Paint the hallway', kind: 'client', budget_usd_left: 5 };
const messages = [{ author: 'client', body: 'Please paint it green.', created_at: 1 }];

test('factorySection is empty when the ticket carries nothing', () => {
  assert.equal(factorySection(), '');
  assert.equal(factorySection({}), '');
  assert.equal(factorySection({ houseRules: [], protectedAreas: [], workPacket: null }), '');
  assert.equal(factorySection({ houseRules: ['  ', 42], protectedAreas: ['', {}], workPacket: {} }), '');
});

test('factorySection renders house rules, protected areas and the work packet', () => {
  const text = factorySection({
    houseRules: ['Never edit generated files.', 'Keep copy in English.'],
    protectedAreas: [{ path: 'src/lib/pricing.js', note: 'prices are contractual' }, 'public/vendor/'],
    workPacket: {
      why: 'The client asked for green.',
      doneChecks: ['Hallway is green', 'No drips on the floor'],
      protectedAreas: [{ path: 'src/lib/pricing.js' }],
    },
  });
  assert.match(text, /## Project House Rules\n\n1\. Never edit generated files\.\n2\. Keep copy in English\./);
  assert.match(text, /MUST be obeyed/);
  assert.match(text, /## Protected Areas \(Frozen Corners\)/);
  assert.match(text, /- `src\/lib\/pricing\.js` — prices are contractual/);
  assert.match(text, /- `public\/vendor\/`/);
  assert.match(text, /Do NOT modify files in these paths unless this ticket explicitly asks for it\./);
  assert.match(text, /## Work Packet/);
  assert.match(text, /\*\*Why\*\*\n\nThe client asked for green\./);
  assert.match(text, /- \[ \] Hallway is green\n- \[ \] No drips on the floor/);
  assert.match(text, /summarize the outcome clearly/);
});

test('factorySection renders an outcome-only work packet', () => {
  const text = factorySection({ workPacket: { outcome: 'Customers can order a cake online.' } });
  assert.match(text, /## Work Packet/);
  assert.match(text, /\*\*Requested outcome\*\*\n\nCustomers can order a cake online\./);
  assert.doesNotMatch(text, /\*\*Why\*\*/);
  assert.match(text, /Do not claim delivery from a passing check\./);
});

test('factorySection renders the outcome alongside the done checks', () => {
  const text = factorySection({
    workPacket: {
      outcome: 'Checkout is reliable.',
      why: 'Customers abandon broken orders.',
      doneChecks: ['A test order completes', 'Payment failures explain themselves'],
    },
  });
  assert.ok(text.indexOf('**Requested outcome**') < text.indexOf('**Why**'), text);
  assert.ok(text.indexOf('**Why**') < text.indexOf('**What done looks like**'), text);
  assert.match(text, /report passed, failed, or not tested/);
});

test('factorySection renders each piece on its own', () => {
  const rulesOnly = factorySection({ houseRules: ['one rule'] });
  assert.match(rulesOnly, /## Project House Rules/);
  assert.doesNotMatch(rulesOnly, /Work Packet/);

  const areasOnly = factorySection({ protectedAreas: ['frozen/'] });
  assert.match(areasOnly, /## Protected Areas \(Frozen Corners\)/);
  assert.doesNotMatch(areasOnly, /House Rules/);

  const packetOnly = factorySection({ workPacket: { why: 'because' } });
  assert.match(packetOnly, /## Work Packet/);
  assert.match(packetOnly, /because/);
  assert.doesNotMatch(packetOnly, /Frozen Corners/);
});

test('the factory section fits into the initial and follow-up prompts', () => {
  const factory = factorySection({
    houseRules: ['Never edit generated files.'],
    workPacket: { why: 'The client asked for green.', doneChecks: ['Hallway is green'] },
  });
  const initial = [buildPrompt(ticket, messages), factory].filter(Boolean).join('\n\n');
  assert.match(initial, /Ticket #12: Paint the hallway/);
  assert.match(initial, /## Project House Rules/);
  assert.match(initial, /## Work Packet/);

  const followUp = [buildFollowUp(ticket, messages, [{ id: 1, finished_at: 2, status: 'done', executor: 'dsh-go', summary: 'started' }]), factory]
    .filter(Boolean)
    .join('\n\n');
  assert.match(followUp, /Ticket #12 is running again/);
  assert.match(followUp, /## Project House Rules/);
  assert.match(followUp, /## Work Packet/);

  // And with no factory content the prompts are unchanged in shape.
  const bare = [buildPrompt(ticket, messages), factorySection({})].filter(Boolean).join('\n\n');
  assert.equal(bare, buildPrompt(ticket, messages));
});

test('reviewSummary keeps the last <review> block only', () => {
  const text = 'Working.→ git status\n→ failed\nlots of narration\n<review>\nOld\n</review>\nmore\n<review>\nRestyled the home tab.\nHow to test:\n1. Open Radar.\n</review>';
  assert.equal(reviewSummary(text), 'Restyled the home tab.\nHow to test:\n1. Open Radar.');
});

test('reviewSummary without a block keeps the text after the last tool step, bounded', () => {
  const text = 'Starting.→ git status --short\n→ failed\nWriting code.→ Write a.swift\nThe restyle is done.\nCheck the tabs.';
  assert.equal(reviewSummary(text), 'The restyle is done.\nCheck the tabs.');
  assert.ok(reviewSummary('x'.repeat(9000)).length <= 4001);
});

test('a run is finished only with a non-empty report block', async () => {
  const { hasReport, FINISH_PROMPT } = await import('./prompt.mjs');
  assert.equal(hasReport('Building in the background; I will check when it is done.'), false);
  assert.equal(hasReport('<review>\n</review>'), false);
  assert.equal(hasReport('done\n<review>Edit works now.</review>'), true);
  assert.match(FINISH_PROMPT, /wait for it now/);
});

test('the report is the "## Report" section; an old <review> block still counts', async () => {
  const { hasReport, reviewSummary } = await import('./prompt.mjs');
  const text = 'Working…\n→ Bash xcodebuild\nDone.\n\n## Report\nEditing works now.\n\n**How to test**\n1. Open a document';
  assert.equal(hasReport(text), true);
  assert.match(reviewSummary(text), /^Editing works now\.\n\n\*\*How to test\*\*/);
  assert.equal(hasReport('## Report\n'), false);
});
