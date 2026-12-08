import assert from 'node:assert/strict';
import test from 'node:test';
import { SESSION_HEADER, apply, isOpenCodeRequest, withOpenCodeSession } from '../index.js';

/** A Headers object, as `llm-pi-ai` hands to the waterfall. */
const fresh = (pairs = []) => new Headers(pairs);

/** Run the plugin's listener the way cordis' waterfall does. */
function run(request, headers, inner = () => headers) {
  let listener;
  const ctx = { on: (name, fn) => { assert.equal(name, 'llm-pi-ai/request-headers'); listener = fn; } };
  apply(ctx);
  assert.equal(typeof listener, 'function', 'the plugin registers a header listener');
  return listener(request, headers, inner);
}

const route = (over = {}) => ({ provider: 'opencode-go-new', model: 'subq-savant-1.4-free', baseURL: 'https://opencode.ai/inference/go/v1', sessionId: 'session-abc', ...over });

test('an OpenCode route gets the session header it was missing', () => {
  const out = run(route(), fresh());
  assert.equal(out.get(SESSION_HEADER), 'session-abc');
});

test('the chat request that failed with MissingSessionID now carries it', () => {
  // The exact shape from the 400: a hand-declared openai-completions route on
  // the Go endpoint, with nothing filling the header in.
  const out = run(route({ provider: 'opencode-go-new', baseURL: 'https://opencode.ai/inference/go/v1' }), fresh());
  assert.equal(out.get(SESSION_HEADER), 'session-abc');
  assert.ok(!out.has('authorization'), 'and adds nothing else');
});

test('every OpenCode route is covered, including new and Anthropic ones', () => {
  for (const provider of ['opencode', 'opencode-go', 'opencode-go-new', 'opencode-go-anthropic']) {
    assert.equal(isOpenCodeRequest({ provider }), true, provider);
    assert.equal(run({ provider, sessionId: 's1' }, fresh()).get(SESSION_HEADER), 's1', provider);
  }
});

test('another vendor is left alone', () => {
  const out = run({ provider: 'acp-devin', baseURL: 'https://api.devin.ai', sessionId: 's1' }, fresh());
  assert.ok(!out.has(SESSION_HEADER));
});

test('a route pointed at opencode.ai under another name still gets it', () => {
  const out = run({ provider: 'my-proxy', baseURL: 'https://opencode.ai/inference/go/v1', sessionId: 's1' }, fresh());
  assert.equal(out.get(SESSION_HEADER), 's1');
});

test('a pinned header is not overwritten', () => {
  const out = run(route(), fresh([[SESSION_HEADER, 'pinned-by-profile']]));
  assert.equal(out.get(SESSION_HEADER), 'pinned-by-profile');
});

test('a value set by an inner listener wins over the fallback', () => {
  const out = run(route(), fresh(), () => fresh([[SESSION_HEADER, 'from-pi-ai']]));
  assert.equal(out.get(SESSION_HEADER), 'from-pi-ai');
});

test('no session id means no header, rather than an empty one', () => {
  assert.ok(!run(route({ sessionId: undefined }), fresh()).has(SESSION_HEADER));
  assert.ok(!run(route({ sessionId: '   ' }), fresh()).has(SESSION_HEADER));
});

test('a numeric session id is sent as text', () => {
  assert.equal(withOpenCodeSession(route({ sessionId: 4242 }), fresh()).get(SESSION_HEADER), '4242');
});

test('junk requests do not throw', () => {
  assert.equal(isOpenCodeRequest(null), false);
  assert.equal(isOpenCodeRequest({}), false);
  assert.ok(!withOpenCodeSession({}, fresh()).has(SESSION_HEADER));
});
