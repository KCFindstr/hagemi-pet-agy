import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { runGit, samePath, Updater, UPDATE_REPO } from '../sidecars/pet/lib/updater.mjs';

const sha = c => c.repeat(40);
// GitHub as the updater sees it: the latest release, the commit its tag names, and a comparison.
function github({ latest, status = 'ahead', tag = 'v0.1.2', released = true, onRequest = () => {} }) {
  return async url => {
    onRequest(url);
    if (url.endsWith('/releases/latest')) return released ? { ok: true, json: async () => ({ tag_name: tag, name: tag, draft: false, prerelease: false }) } : { ok: false, status: 404 };
    if (url.includes('/compare/')) return { ok: true, json: async () => ({ status }) };
    if (url.endsWith(`/commits/${encodeURIComponent(tag)}`)) return { ok: true, json: async () => ({ sha: latest }) };
    return { ok: false, status: 404 };
  };
}
function fake({ current = sha('a'), latest = sha('b'), status = 'ahead', dirty = false, installed = true, released = true, tag, autoInstall, fetchFn, gitFn } = {}) {
  const calls = [], root = join(tmpdir(), 'hagemi-updater-unit');
  let restarted = 0, head = current;
  const git = async (path, args) => {
    calls.push(args);
    if (gitFn) return gitFn(path, args);
    if (args.includes('merge')) head = args.at(-1);
    if (args[0] === 'rev-parse') return args[1] === '--show-toplevel' ? root : head;
    if (args[0] === 'status') return dirty ? ' M plugin.json' : '';
    return '';
  };
  const updater = new Updater({ root, installedRoot: installed ? root : join(root, 'other'), git, fetchFn: fetchFn || github({ latest, status, released, tag }), autoInstall, onInstalled: () => restarted++ });
  return { updater, calls, get restarted() { return restarted; } };
}

test('the latest release is offered by its version', async () => {
  const { updater } = fake();
  assert.equal((await updater.check()).phase, 'available');
  assert.equal(updater.state.canInstall, true);
  assert.equal(updater.state.latestSha, sha('b'));
  assert.equal(updater.state.latestVersion, '0.1.2');
  const { updater: named } = fake({ tag: 'release-7' });
  await named.check();
  assert.equal(named.state.latestVersion, 'release-7', 'only a leading v before a number is dropped');
});

test('the release itself, and commits newer than it, are already current', async () => {
  assert.equal((await fake({ latest: sha('a') }).updater.check()).phase, 'current');
  assert.equal((await fake({ status: 'behind' }).updater.check()).phase, 'current');
});

test('before the first release there is nothing to offer, and that is not an error', async () => {
  const { updater, calls } = fake({ released: false, autoInstall: () => true });
  const state = await updater.check({ auto: true });
  assert.equal(state.phase, 'current');
  assert.equal(state.reason, '');
  assert.ok(!calls.some(args => args[0] === 'fetch'));
});

test('a background check installs a new release by itself', async () => {
  const f = fake({ autoInstall: () => true });
  const state = await f.updater.check({ auto: true });
  assert.equal(state.phase, 'installed');
  assert.ok(f.calls.some(args => args[0] === 'fetch' && args[3] === sha('b')));
  assert.equal(f.restarted, 1);
});

test('auto-install waits for permission, a background check, and a copy it may touch', async () => {
  const off = fake({ autoInstall: () => false });
  assert.equal((await off.updater.check({ auto: true })).phase, 'available', 'turned off: the card offers it instead');
  const manual = fake({ autoInstall: () => true });
  assert.equal((await manual.updater.check()).phase, 'available', 'a click on Check only checks');
  for (const options of [{ dirty: true }, { status: 'diverged' }, { installed: false }]) {
    const f = fake({ ...options, autoInstall: () => true });
    await f.updater.check({ auto: true });
    assert.ok(!f.calls.some(args => args[0] === 'fetch'), JSON.stringify(options));
    assert.equal(f.restarted, 0);
  }
});

test('odd release tags are refused before they reach a URL', async () => {
  for (const tag of ['../main', 'v1 2', '-v1', '']) {
    const { updater } = fake({ fetchFn: async url => (url.endsWith('/releases/latest') ? { ok: true, json: async () => ({ tag_name: tag }) } : assert.fail(`asked for ${url}`)) });
    assert.equal((await updater.check()).phase, 'error', tag);
  }
});

test('dirty, divergent and development copies cannot install', async () => {
  for (const [options, reason] of [[{ dirty: true }, 'local_changes'], [{ status: 'diverged' }, 'diverged'], [{ installed: false }, 'checkout']]) {
    const { updater, calls } = fake(options);
    await updater.check();
    assert.equal(updater.state.reason, reason);
    assert.equal(updater.state.canInstall, false);
    await updater.install();
    assert.ok(!calls.some(args => args[0] === 'fetch'));
  }
});

test('a copied folder never updates its parent repository', async () => {
  const { updater } = fake({ gitFn: async () => tmpdir() });
  await updater.check();
  assert.equal(updater.state.reason, 'no_git');
  assert.equal(updater.state.phase, 'manual');
  assert.equal(updater.state.canInstall, false);
});

test('network failures, rate limits and malformed commit hashes leave the pet usable', async () => {
  for (const [fetchFn, reason] of [
    [async () => { throw new Error('offline'); }, 'network'],
    [async () => ({ ok: false, status: 429 }), 'rate_limited'],
    [async url => ({ ok: true, json: async () => (url.endsWith('/releases/latest') ? { tag_name: 'v1.0.0' } : { sha: '--bad-option' }) }), 'network'],
  ]) {
    const { updater } = fake({ fetchFn });
    assert.equal((await updater.check()).phase, 'error');
    assert.equal(updater.state.reason, reason);
  }
});

test('concurrent checks share a request and successful checks are briefly cached', async () => {
  let requests = 0;
  const { updater } = fake({ fetchFn: github({ latest: sha('a'), onRequest: () => requests++ }) });
  await Promise.all([updater.check(), updater.check(), updater.check()]);
  await updater.check();
  assert.equal(requests, 2, 'one look at the release and one at its commit, shared by all four checks');
});

test('failed checks can be retried immediately', async () => {
  let requests = 0;
  const { updater } = fake({ fetchFn: async () => { requests++; throw new Error('offline'); } });
  await updater.check();
  await updater.check();
  assert.equal(requests, 2);
});

// Exercise real Git in temporary repositories: update exact files, retain settings, and refuse
// edits made after checking. Only the public fetch is redirected to our local test upstream.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-update-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const upstream = join(dir, 'upstream'), root = join(dir, 'installed'), data = join(dir, 'data');
  mkdirSync(upstream); mkdirSync(data);
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(upstream, 'init', '-b', 'main');
  git(upstream, 'config', 'user.name', 'Hagemi Test');
  git(upstream, 'config', 'user.email', 'hagemi@example.invalid');
  writeFileSync(join(upstream, 'plugin.json'), JSON.stringify({ name: 'hagemi-pet-agy', version: '0.1.1' }));
  writeFileSync(join(upstream, 'pet.txt'), 'old paws');
  git(upstream, 'add', '.'); git(upstream, 'commit', '-m', 'Initial');
  git(dir, 'clone', upstream, root);
  const initial = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(upstream, 'pet.txt'), 'fresh paws');
  git(upstream, 'commit', '-am', 'Fresh paws, same version');
  const latest = git(upstream, 'rev-parse', 'HEAD');
  writeFileSync(join(data, 'settings.json'), '{"language":"zhs"}');
  let restarted = 0, fetches = 0;
  const updater = new Updater({
    root, installedRoot: root,
    git: (cwd, args) => {
      if (args[0] === 'fetch') { assert.equal(args[2], UPDATE_REPO); assert.equal(args[3], latest); args = [...args]; args[2] = upstream; fetches++; }
      return runGit(cwd, args);
    },
    fetchFn: github({ latest }),
    autoInstall: () => true,
    onInstalled: () => restarted++,
  });
  return { updater, root, data, git, initial, latest, get restarted() { return restarted; }, get fetches() { return fetches; } };
}

test('a real update fast-forwards once, preserves settings and asks the host to restart', async t => {
  const f = fixture(t);
  await f.updater.check();
  assert.equal(f.updater.state.currentVersion, '0.1.1');
  await Promise.all([f.updater.install(), f.updater.install()]);
  assert.equal(f.updater.state.phase, 'installed');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), f.latest);
  assert.equal(readFileSync(join(f.root, 'pet.txt'), 'utf8'), 'fresh paws');
  assert.equal(readFileSync(join(f.data, 'settings.json'), 'utf8'), '{"language":"zhs"}');
  assert.equal(f.restarted, 1);
  assert.equal(f.fetches, 1);
  assert.equal((await f.updater.check()).phase, 'installed');
});

test('edits made after a check are preserved, and a later check can recover', async t => {
  const f = fixture(t);
  await f.updater.check();
  writeFileSync(join(f.root, 'pet.txt'), 'my paws');
  await f.updater.install();
  assert.equal(f.updater.state.reason, 'local_changes');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(readFileSync(join(f.root, 'pet.txt'), 'utf8'), 'my paws');
  assert.equal(f.restarted, 0);
  f.git(f.root, 'restore', 'pet.txt');
  await f.updater.check();
  assert.equal(f.updater.state.canInstall, true);
});

test('a commit made after checking cannot be reset to upstream', async t => {
  const f = fixture(t);
  await f.updater.check();
  writeFileSync(join(f.root, 'custom.txt'), 'my own work');
  f.git(f.root, 'add', '.');
  f.git(f.root, '-c', 'user.name=Hagemi Test', '-c', 'user.email=hagemi@example.invalid', 'commit', '-m', 'Custom work');
  const custom = f.git(f.root, 'rev-parse', 'HEAD');
  await f.updater.install();
  assert.equal(f.updater.state.reason, 'diverged');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), custom);
  assert.equal(readFileSync(join(f.root, 'custom.txt'), 'utf8'), 'my own work');
  assert.equal(f.restarted, 0);
});

test('failed fetching leaves the installed revision intact', async t => {
  const f = fixture(t);
  await f.updater.check();
  const git = f.updater.git;
  f.updater.git = args => args[0] === 'fetch' ? Promise.reject(new Error('offline')) : git(args);
  await f.updater.install();
  assert.equal(f.updater.state.phase, 'error');
  assert.equal(f.updater.state.reason, 'install_failed');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), f.initial);
  assert.equal(f.restarted, 0);
});

test('a real background update needs no click', async t => {
  const f = fixture(t);
  await f.updater.check({ auto: true });
  assert.equal(f.updater.state.phase, 'installed');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), f.latest);
  assert.equal(readFileSync(join(f.data, 'settings.json'), 'utf8'), '{"language":"zhs"}');
  assert.equal(f.restarted, 1);
});

test('Windows paths match whatever their case', () => {
  assert.equal(samePath(String.raw`C:\Users\Cat\plugins\hagemi`, String.raw`c:\users\cat\PLUGINS\hagemi`, 'win32'), true);
  assert.equal(samePath('/home/cat/hagemi', '/home/cat/Hagemi', 'linux'), false);
  const { updater } = fake();
  const upper = new Updater({ root: updater.root.toUpperCase(), installedRoot: updater.root.toLowerCase(), git: async () => '', fetchFn: github({ latest: sha('b') }), platform: 'win32' });
  assert.equal(upper.isInstalled, true, 'an installed copy is not mistaken for a development checkout');
});

test('a local commit GitHub has never seen is reported as diverged, not as a network error', async () => {
  const fetchFn = async url => {
    if (url.endsWith('/releases/latest')) return { ok: true, json: async () => ({ tag_name: 'v0.2.0' }) };
    if (url.includes('/compare/')) return { ok: false, status: 404 };
    return { ok: true, json: async () => ({ sha: sha('b') }) };
  };
  const { updater } = fake({ fetchFn, autoInstall: () => true });
  const state = await updater.check({ auto: true });
  assert.equal(state.phase, 'available');
  assert.equal(state.reason, 'diverged');
  assert.equal(state.canInstall, false);
});

test('a shallow install whose ancestry is cut off fetches its history once, then updates', async () => {
  let unshallowed = false;
  const f = fake({
    gitFn: async (path, args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return path;
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return unshallowed ? 'false' : 'true';
      if (args[0] === 'rev-parse') return unshallowed ? sha('b') : sha('a');
      if (args[0] === 'merge-base' && !unshallowed) throw new Error('no common history');
      if (args[0] === 'fetch' && args.includes('--unshallow')) unshallowed = true;
      return '';
    },
  });
  await f.updater.check();
  await f.updater.install();
  assert.equal(f.updater.state.phase, 'installed');
  assert.ok(f.calls.some(args => args[0] === 'fetch' && args.includes('--unshallow') && args.includes(UPDATE_REPO)));
});

test('a real shallow clone, as agy plugin install makes, updates by fast-forward', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-shallow-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const upstream = join(dir, 'upstream'), root = join(dir, 'installed');
  mkdirSync(upstream);
  git(upstream, 'init', '-b', 'main');
  git(upstream, 'config', 'user.name', 'Hagemi Test');
  git(upstream, 'config', 'user.email', 'hagemi@example.invalid');
  for (const paws of ['first paws', 'second paws']) {
    writeFileSync(join(upstream, 'pet.txt'), paws);
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-m', paws);
  }
  writeFileSync(join(upstream, 'plugin.json'), JSON.stringify({ version: '0.1.1' }));
  git(upstream, 'add', '.'); git(upstream, 'commit', '-m', 'Version');
  const url = `file://${upstream.split(sep).join('/')}`;
  git(dir, 'clone', '--depth', '1', url, root);
  assert.equal(git(root, 'rev-parse', '--is-shallow-repository'), 'true');
  // Several commits past the clone's one, so the fast-forward crosses history it never had.
  for (const paws of ['fluffier paws', 'shinier paws', 'fresh paws']) {
    writeFileSync(join(upstream, 'pet.txt'), paws);
    git(upstream, 'commit', '-am', paws);
  }
  const latest = git(upstream, 'rev-parse', 'HEAD');
  const updater = new Updater({
    root, installedRoot: root,
    git: (cwd, args) => runGit(cwd, args.map(arg => (arg === UPDATE_REPO ? url : arg))),
    fetchFn: github({ latest }),
  });
  await updater.check();
  assert.equal(updater.state.canInstall, true);
  await updater.install();
  assert.equal(updater.state.phase, 'installed');
  assert.equal(git(root, 'rev-parse', 'HEAD'), latest);
  assert.equal(readFileSync(join(root, 'pet.txt'), 'utf8'), 'fresh paws');
});
