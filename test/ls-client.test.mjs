import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverFromHub, LanguageServer } from '../sidecars/pet/lib/ls-client.mjs';

test('discoverFromHub picks the live pid among stale hub files and verifies GetStatus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-hub-'));
  try {
    writeFileSync(join(dir, 'hub_10001.json'), JSON.stringify({ pid: 1111, httpPort: 10001, csrfToken: 'stale' }));
    writeFileSync(join(dir, 'hub_bad.json'), '{not json');
    writeFileSync(join(dir, 'hub_10002.json'), JSON.stringify({ pid: 2222, httpPort: 10002 })); // missing token
    writeFileSync(join(dir, 'hub_10003.json'), JSON.stringify({ pid: 3333, httpPort: 10003, csrfToken: 'dead-port' }));
    writeFileSync(join(dir, 'hub_10004.json'), JSON.stringify({ pid: 4444, httpPort: 10004, csrfToken: 'live-token' }));
    writeFileSync(join(dir, 'other.json'), JSON.stringify({ pid: 4444, httpPort: 10005, csrfToken: 'ignored' }));

    const probed = [];
    const transport = async (host, port, csrf, method) => {
      probed.push({ host, port, csrf, method });
      if (port === 10003) throw new Error('ECONNREFUSED');
      return {};
    };
    const found = await discoverFromHub(dir, [2222, 3333, 4444], transport);
    assert.deepEqual(found, { host: '127.0.0.1', port: 10004, csrf: 'live-token' });
    assert.ok(probed.every(p => p.port !== 10001 && p.port !== 10002 && p.port !== 10005));
    assert.equal(probed.find(p => p.port === 10004).method, 'GetStatus');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverFromHub returns null when the daemon directory is missing or no pid matches', async () => {
  assert.equal(await discoverFromHub(join(tmpdir(), 'hagemi-no-such-daemon-dir'), [1234]), null);
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-hub-empty-'));
  try {
    writeFileSync(join(dir, 'hub_10001.json'), JSON.stringify({ pid: 1111, httpPort: 10001, csrfToken: 'old' }));
    assert.equal(await discoverFromHub(dir, [9999]), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LanguageServer re-discovers in dev mode after 401 or connection reset, but keeps host env', async () => {
  let discoveries = 0;
  let calls = 0;
  const dev = new LanguageServer({
    env: {},
    discoverFn: async () => ({ host: '127.0.0.1', port: 50000 + (++discoveries), csrf: `tok-${discoveries}` }),
    transport: async (host, port, csrf, method) => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('401'), { status: 401 });
      return { port, csrf, method };
    },
  });
  await assert.rejects(() => dev.call('GetStatus'), /401/);
  const res = await dev.call('GetStatus');
  assert.equal(discoveries, 2);
  assert.equal(res.port, 50002);

  const hosted = new LanguageServer({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:60000', ANTIGRAVITY_CSRF_TOKEN: 'host-tok' },
    discoverFn: async () => assert.fail('host sidecars never discover'),
    transport: async (host, port, csrf) => {
      if (port === 60000) throw Object.assign(new Error('401'), { status: 401 });
      return { host, port, csrf };
    },
  });
  await assert.rejects(() => hosted.call('GetStatus'), /401/);
  assert.equal(hosted.endpoint.port, 60000);
});
