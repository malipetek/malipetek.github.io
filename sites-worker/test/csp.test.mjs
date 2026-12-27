import test from 'node:test';
import assert from 'node:assert/strict';
import { baseHeaders } from '../src/index.ts';

const directive = (csp, name) => csp.split('; ').find((part) => part.startsWith(`${name} `));

test('site responses allow framing only by the portal, in production and preview', () => {
  for (const preview of [false, true]) {
    const headers = baseHeaders(preview);
    const csp = headers['content-security-policy'];
    const frameAncestors = directive(csp, 'frame-ancestors');
    assert.equal(frameAncestors, 'frame-ancestors https://ptechsolutions.net');
    assert.doesNotMatch(frameAncestors, /\*|'none'/);
    assert.equal(headers['x-frame-options'], undefined);
    if (preview) assert.equal(headers['x-robots-tag'], 'noindex');
    else assert.equal(headers['x-robots-tag'], undefined);
  }
});
