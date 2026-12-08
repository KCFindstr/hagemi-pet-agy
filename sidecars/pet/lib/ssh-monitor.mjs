// Watches Antigravity sessions on remote SSH hosts by streaming a tiny collector over `ssh`.
// Uses the user's existing ~/.ssh/config and key-based auth (BatchMode=yes, never prompts).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKOFF_MS = [5000, 10000, 30000, 60000];
const SAFE_HOST = /^[A-Za-z0-9._@][A-Za-z0-9._@:-]{0,127}$/;
const MAX_HOSTS = 8;

const COLLECTOR_PATH = join(dirname(fileURLToPath(import.meta.url)), 'remote-collector.cjs');
let cachedCollector = null;
export function collectorSource() {
  if (cachedCollector === null) cachedCollector = readFileSync(COLLECTOR_PATH, 'utf8');
  return cachedCollector;
}

export function sanitizeHosts(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const host = item.trim();
    if (!host || host.startsWith('-') || !SAFE_HOST.test(host) || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
    if (out.length >= MAX_HOSTS) break;
  }
  return out;
}

// Combines local Monitor facts with any connected remote SSH host facts into one unified snapshot.
export function mergeFacts(local, remoteFactsList = []) {
  const sources = [];
  if (local) sources.push({ source: 'local', ...local });
  for (const remote of remoteFactsList) {
    if (remote && remote.connected) sources.push({ source: 'remote', ...remote });
  }
  if (!sources.length) {
    return {
      waiting: false, running: 0, subagents: 0, title: '', category: null,
      lastTool: null, toolCount: 0, inputTokens: 0, longestRunMs: 0,
      idleMs: 0, userText: '', agentText: '', connected: false,
    };
  }

  const running = sources.reduce((sum, s) => sum + (s.running || 0), 0);
  const subagents = sources.reduce((sum, s) => sum + (s.subagents || 0), 0);
  const waiting = sources.some(s => !!s.waiting);
  const connected = sources.some(s => !!s.connected);
  const longestRunMs = sources.reduce((max, s) => Math.max(max, s.longestRunMs || 0), 0);
  const idleValues = sources.map(s => (typeof s.idleMs === 'number' ? s.idleMs : Infinity));
  const idleMs = running || subagents ? 0 : Math.min(...idleValues);

  // Pick primary context: prefer actively running sources, otherwise the most recently active
  // source that actually has conversation context (title, userText, or agentText).
  const active = sources.filter(s => (s.running || 0) > 0 || (s.subagents || 0) > 0);
  const withContext = sources.filter(s => s.title || s.userText || s.agentText);
  const candidates = active.length ? active : (withContext.length ? withContext : sources);
  const primary = candidates.slice().sort((a, b) => {
    const idleA = typeof a.idleMs === 'number' ? a.idleMs : Infinity;
    const idleB = typeof b.idleMs === 'number' ? b.idleMs : Infinity;
    if (idleA !== idleB) return idleA - idleB;
    const scoreA = (a.userText ? 2 : 0) + (a.agentText ? 2 : 0) + (a.title ? 1 : 0);
    const scoreB = (b.userText ? 2 : 0) + (b.agentText ? 2 : 0) + (b.title ? 1 : 0);
    return scoreB - scoreA;
  })[0];

  return {
    waiting,
    running,
    subagents,
    title: primary?.title || '',
    category: primary?.category || null,
    lastTool: primary?.lastTool || null,
    toolCount: primary?.toolCount || 0,
    inputTokens: primary?.inputTokens || 0,
    longestRunMs,
    idleMs: Number.isFinite(idleMs) ? idleMs : 0,
    userText: primary?.userText || '',
    agentText: primary?.agentText || '',
    connected,
  };
}

export class RemoteHostWatcher {
  constructor({ host, onEvent, onFacts, onModel, log = () => {}, spawnFn = spawn, sourceFn = collectorSource }) {
    Object.assign(this, { host, onEvent, onFacts, onModel, log, spawnFn, sourceFn });
    this.child = null;
    this.timer = null;
    this.stopped = false;
    this.connected = false;
    this.failures = 0;
    this.remainder = '';
    this.lastFacts = null;
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  connect() {
    if (this.stopped || this.child) return;
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '--', this.host, 'node', '-',
    ];
    let child;
    try {
      child = this.spawnFn('ssh', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      this.log(`ssh(${this.host}): failed to spawn: ${error.message}`);
      this.scheduleReconnect();
      return;
    }
    this.child = child;
    this.remainder = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.onData(chunk));
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-400); });

    child.on('error', error => {
      if (this.child !== child) return;
      this.log(`ssh(${this.host}): ${error.message}`);
      this.handleDisconnect();
    });
    child.on('close', code => {
      if (this.child !== child) return;
      if (code && !this.stopped) {
        const detail = stderr.trim().split(/\r?\n/).pop() || `exit ${code}`;
        if (this.connected || this.failures === 0) this.log(`ssh(${this.host}): disconnected (${detail})`);
      }
      this.handleDisconnect();
    });

    try {
      child.stdin.write(this.sourceFn());
      child.stdin.end();
    } catch { /* Handled by close/error. */ }
  }

  onData(chunk) {
    const lines = (this.remainder + chunk).split('\n');
    this.remainder = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.t === 'ready') {
        this.connected = true;
        this.failures = 0;
        this.log(`ssh(${this.host}): connected`);
      } else if (msg.t === 'event' && msg.event) {
        this.onEvent?.({ ...msg.event, remoteHost: this.host });
      } else if (msg.t === 'facts' && msg.facts) {
        this.connected = true;
        this.lastFacts = { ...msg.facts, connected: true, remoteHost: this.host };
        this.onFacts?.(this.host, this.lastFacts);
      } else if (msg.t === 'model' && msg.id) {
        this.onModel?.(this.host, msg.id);
      }
    }
  }

  handleDisconnect() {
    this.child = null;
    const wasConnected = this.connected;
    this.connected = false;
    if (this.lastFacts) {
      this.lastFacts = { ...this.lastFacts, connected: false, running: 0, waiting: false, category: null };
      this.onFacts?.(this.host, this.lastFacts);
    } else if (wasConnected) {
      this.onFacts?.(this.host, null);
    }
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
    this.failures++;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.connected = false;
    if (this.child) {
      const child = this.child;
      this.child = null;
      try { child.kill(); } catch { /* Already exited. */ }
    }
  }
}

export class SshMonitorPool {
  constructor({ onEvent, onFacts, onModel, log = () => {}, watcherFactory = null }) {
    Object.assign(this, { onEvent, onFacts, onModel, log, watcherFactory });
    this.watchers = new Map();
    this.remoteFacts = new Map();
  }

  sync(hosts) {
    const wanted = new Set(sanitizeHosts(hosts));
    for (const [host, watcher] of this.watchers) {
      if (!wanted.has(host)) {
        watcher.stop();
        this.watchers.delete(host);
        this.remoteFacts.delete(host);
        this.onFacts?.();
      }
    }
    for (const host of wanted) {
      if (this.watchers.has(host)) continue;
      const options = {
        host,
        onEvent: this.onEvent,
        onFacts: (h, facts) => {
          if (facts && facts.connected) this.remoteFacts.set(h, facts);
          else this.remoteFacts.delete(h);
          this.onFacts?.();
        },
        onModel: this.onModel,
        log: this.log,
      };
      const watcher = this.watcherFactory ? this.watcherFactory(options) : new RemoteHostWatcher(options);
      this.watchers.set(host, watcher);
      watcher.start();
    }
  }

  factsList() {
    return [...this.remoteFacts.values()];
  }

  connectedHosts() {
    return [...this.watchers.values()].filter(w => w.connected).map(w => w.host);
  }

  stop() {
    for (const watcher of this.watchers.values()) watcher.stop();
    this.watchers.clear();
    this.remoteFacts.clear();
  }
}
