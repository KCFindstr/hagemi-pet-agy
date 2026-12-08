import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { SettingsStore } from '../sidecars/pet/lib/settings.mjs';
import { collectorSource, mergeFacts, RemoteHostWatcher, sanitizeHosts, SshMonitorPool } from '../sidecars/pet/lib/ssh-monitor.mjs';

test('sanitizeHosts accepts clean aliases and rejects unsafe flags', () => {
  assert.deepEqual(sanitizeHosts('ism-lightspeed-srv, user@dev-box:22, ism-lightspeed-srv'), ['ism-lightspeed-srv', 'user@dev-box:22']);
  assert.deepEqual(sanitizeHosts(['-oProxyCommand=evil', 'ok.host', 'bad host', '', '  good_1  ']), ['ok.host', 'good_1']);
  assert.equal(sanitizeHosts(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']).length, 8);
});

test('mergeFacts prefers active remote session when local is idle', () => {
  const local = {
    waiting: false, running: 0, subagents: 0, title: '', category: null,
    lastTool: null, toolCount: 0, inputTokens: 0, longestRunMs: 0,
    idleMs: 120000, userText: '', agentText: '', connected: true,
  };
  const remote = {
    waiting: false, running: 1, subagents: 0, title: 'Remote build', category: 'running',
    lastTool: 'run_command', toolCount: 3, inputTokens: 9000, longestRunMs: 45000,
    idleMs: 0, userText: 'deploy it', agentText: 'running tests', connected: true,
  };
  const merged = mergeFacts(local, [remote]);
  assert.equal(merged.running, 1);
  assert.equal(merged.title, 'Remote build');
  assert.equal(merged.category, 'running');
  assert.equal(merged.userText, 'deploy it');
  assert.equal(merged.agentText, 'running tests');
  assert.equal(merged.idleMs, 0);
  assert.equal(merged.connected, true);
});

test('mergeFacts keeps recent remote context after turn finishes when local has none', () => {
  const local = {
    waiting: false, running: 0, subagents: 0, title: '', category: null,
    lastTool: null, toolCount: 0, inputTokens: 0, longestRunMs: 0,
    idleMs: 600000, userText: '', agentText: '', connected: true,
  };
  const remote = {
    waiting: false, running: 0, subagents: 0, title: 'SSH fix', category: null,
    lastTool: 'edit_file', toolCount: 4, inputTokens: 5000, longestRunMs: 0,
    idleMs: 8000, userText: 'fix nginx', agentText: 'Updated nginx.conf', connected: true,
  };
  const merged = mergeFacts(local, [remote]);
  assert.equal(merged.title, 'SSH fix');
  assert.equal(merged.userText, 'fix nginx');
  assert.equal(merged.agentText, 'Updated nginx.conf');
  assert.equal(merged.idleMs, 8000);
});

test('mergeFacts ignores disconnected remotes', () => {
  const local = {
    waiting: false, running: 0, subagents: 0, title: 'Local', category: null,
    lastTool: null, toolCount: 0, inputTokens: 0, longestRunMs: 0,
    idleMs: 5000, userText: 'hi', agentText: 'hello', connected: true,
  };
  const remote = {
    waiting: true, running: 2, subagents: 1, title: 'Stale', category: 'writing',
    lastTool: 'edit_file', toolCount: 9, inputTokens: 1000, longestRunMs: 99999,
    idleMs: 0, userText: 'stale', agentText: 'stale', connected: false,
  };
  const merged = mergeFacts(local, [remote]);
  assert.equal(merged.running, 0);
  assert.equal(merged.waiting, false);
  assert.equal(merged.title, 'Local');
});

test('SettingsStore persists sshHosts as an array and restores defaults when cleared', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hagemi-ssh-')), 'settings.json');
  const store = new SettingsStore(file);
  store.patch({ sshHosts: ['ism-lightspeed-srv', 'dev-box'] });
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(raw.sshHosts, ['ism-lightspeed-srv', 'dev-box']);
  assert.deepEqual(new SettingsStore(file).value.sshHosts, ['ism-lightspeed-srv', 'dev-box']);
  store.patch({ sshHosts: [] });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).sshHosts, undefined);
});

test('RemoteHostWatcher streams chunked JSONL messages and cleans up on stop', () => {
  const events = [], models = [], factsUpdates = [];
  let killed = false;
  const fakeChild = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() { killed = true; this.emit('close', 0); },
  });
  const watcher = new RemoteHostWatcher({
    host: 'box1',
    onEvent: e => events.push(e),
    onModel: (h, id) => models.push([h, id]),
    onFacts: (h, f) => factsUpdates.push([h, f]),
    spawnFn: () => fakeChild,
    sourceFn: () => 'console.log("ok")',
  });
  watcher.start();
  const payload = `${JSON.stringify({ t: 'ready', host: 'box1' })}\n${JSON.stringify({ t: 'model', id: 'MODEL_X' })}\n${JSON.stringify({ t: 'event', event: { type: 'turn_start', id: 'c1' } })}\n${JSON.stringify({ t: 'facts', facts: { running: 1, title: 'T' } })}\n`;
  fakeChild.stdout.write(payload.slice(0, 35));
  fakeChild.stdout.write(payload.slice(35));
  assert.equal(watcher.connected, true);
  assert.deepEqual(models, [['box1', 'MODEL_X']]);
  assert.equal(events.length, 1);
  assert.equal(events[0].remoteHost, 'box1');
  assert.equal(factsUpdates.at(-1)[1].title, 'T');
  watcher.stop();
  assert.equal(killed, true);
  assert.equal(watcher.connected, false);
});

test('SshMonitorPool sync adds and removes watchers cleanly', () => {
  const started = [], stopped = [];
  const pool = new SshMonitorPool({
    watcherFactory: ({ host }) => ({
      host,
      connected: true,
      start() { started.push(host); },
      stop() { stopped.push(host); },
    }),
  });
  pool.sync(['a', 'b']);
  assert.deepEqual(started, ['a', 'b']);
  pool.sync(['b', 'c']);
  assert.deepEqual(stopped, ['a']);
  assert.deepEqual(started, ['a', 'b', 'c']);
  pool.stop();
  assert.deepEqual(stopped, ['a', 'b', 'c']);
});

test('remote-collector.cjs tails transcripts, reads title/model, and emits turn events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hagemi-collector-'));
  const appDir = join(root, 'antigravity');
  const convId = 'conv-123';
  const logDir = join(appDir, 'brain', convId, '.system_generated', 'logs');
  const annDir = join(appDir, 'annotations');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(annDir, { recursive: true });
  writeFileSync(join(annDir, `${convId}.pbtxt`), 'title: "SSH Test Chat"\n');
  writeFileSync(join(appDir, 'antigravity_state.pbtxt'), 'last_selected_agent_model: MODEL_TEST_1\n');
  const transcript = join(logDir, 'transcript.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\ninitial\n</USER_REQUEST>', created_at: '2026-12-08T01:00:00Z' })}\n`);

  const child = spawn(process.execPath, ['-'], {
    env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: root, ANTIGRAVITY_APP_DATA_DIR: 'antigravity' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.write(collectorSource());
  child.stdin.end();

  const messages = [];
  let buf = '';
  let sentFollowup = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timed out; got ${JSON.stringify(messages)}`)); }, 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        messages.push(msg);
        if (msg.t === 'facts' && !sentFollowup) {
          sentFollowup = true;
          appendFileSync(transcript, [
            JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nrun deploy\n</USER_REQUEST>', created_at: new Date().toISOString() }),
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 4200, tool_calls: [{ name: 'run_command' }], created_at: new Date().toISOString() }),
            JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Deploy succeeded!', tool_calls: [], created_at: new Date().toISOString() }),
          ].join('\n') + '\n');
        }
        if (msg.t === 'event' && msg.event.type === 'turn_end') {
          clearTimeout(timer);
          child.kill();
          resolve();
        }
      }
    });
    child.on('error', err => { clearTimeout(timer); reject(err); });
  });

  assert.ok(messages.some(m => m.t === 'ready'));
  assert.ok(messages.some(m => m.t === 'model' && m.id === 'MODEL_TEST_1'));
  const toolEvent = messages.find(m => m.t === 'event' && m.event.type === 'tool');
  assert.equal(toolEvent?.event.name, 'run_command');
  assert.equal(toolEvent?.event.title, 'SSH Test Chat');
  const endEvent = messages.find(m => m.t === 'event' && m.event.type === 'turn_end');
  assert.equal(endEvent?.event.userText, 'run deploy');
  assert.equal(endEvent?.event.agentText, 'Deploy succeeded!');
  assert.equal(endEvent?.event.toolCount, 1);
});
