import assert from 'node:assert/strict';
import test from 'node:test';
import { trustSystemCerts } from '../sidecars/pet/lib/system-ca.mjs';

test('adds system roots to the defaults without dropping them', () => {
  let set;
  const api = { getCACertificates: kind => (kind === 'system' ? ['sys', 'a'] : ['a', 'b']), setDefaultCACertificates: list => { set = list; } };
  assert.equal(trustSystemCerts(api), true);
  assert.deepEqual(set, ['a', 'b', 'sys']);
});

test('does nothing on runtimes without the API or on errors', () => {
  assert.equal(trustSystemCerts({}), false);
  assert.equal(trustSystemCerts({ getCACertificates: () => { throw new Error('x'); }, setDefaultCACertificates() {} }), false);
});
