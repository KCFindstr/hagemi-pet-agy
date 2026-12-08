// Remote collector streamed over `ssh <host> node -` by the local Hagemi sidecar.
// Prefers querying the remote Antigravity language server (`daemon/{ls,hub}_*.json`)
// for authoritative conversation/subagent state, and falls back to watching
// ~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl when no
// remote language server is reachable. Emits newline-delimited JSON on stdout.
'use strict';

const { open, readdir, readFile, stat } = require('node:fs/promises');
const http = require('node:http');
const { homedir, hostname } = require('node:os');
const { join, resolve } = require('node:path');

const TAIL_WINDOW = 48 * 1024;
const ACTIVE_WINDOW_MS = 30 * 60 * 1000;
const STALE_RUNNING_MS = 3 * 60 * 1000;
const CATEGORY_STALE_MS = 12 * 1000;
const LS_DISCOVER_INTERVAL_MS = 15 * 1000;
const LS_TIMEOUT_MS = 3000;
const MAX_DAEMON_FILES = 12;
const MAX_STEP_CACHE = 500;
const SERVICE = '/exa.language_server_pb.LanguageServerService/';
const REQUEST = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;

const TOOL_CATEGORY = new Map(Object.entries({
  read_file: 'reading', view_file: 'reading', view_file_outline: 'reading', view_code_item: 'reading', view_content_chunk: 'reading',
  list_dir: 'reading', list_directory: 'reading', find_by_name: 'reading', grep_search: 'reading', code_search: 'reading', find_all_references: 'reading',
  write_file: 'writing', write_to_file: 'writing', edit_file: 'writing', replace_file_content: 'writing', multi_replace_file_content: 'writing', edit_notebook: 'writing',
  run_command: 'running', command_status: 'running', send_command_input: 'running', read_terminal: 'running', execute_notebook: 'running',
  search_web: 'searching', read_url_content: 'searching', open_browser_url: 'searching', read_browser_page: 'searching', browser_subagent: 'searching', search_marketplace: 'searching',
  generate_image: 'drawing',
  invoke_subagent: 'delegating', define_subagent: 'delegating', manage_subagents: 'delegating', send_message: 'delegating',
  ask_question: 'asking', ask_permission: 'asking',
}));
const QUIET_TOOLS = new Set(['manage_task', 'schedule', 'list_permissions', 'task_boundary', 'notify_user', 'finish', 'wait', 'checkpoint']);

function toolCategory(name) {
  if (!name || QUIET_TOOLS.has(name)) return null;
  const known = TOOL_CATEGORY.get(name);
  if (known) return known;
  if (/image|draw|paint/.test(name)) return 'drawing';
  if (/subagent|delegate/.test(name)) return 'delegating';
  if (/browser|web|url|fetch/.test(name)) return 'searching';
  if (/write|edit|replace|patch|create/.test(name)) return 'writing';
  if (/read|view|list|grep|find|search|glob/.test(name)) return 'reading';
  return 'running';
}

const statusOf = raw => (/RUNNING|BUSY|CANCELING/.test(raw || '') ? 'running' : 'idle');
const millis = value => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
};

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    process.exit(0);
  }
}

process.stdout.on('error', () => process.exit(0));
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => process.exit(0));

const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR || join(homedir(), '.gemini');
const appDataDir = resolve(geminiDir, process.env.ANTIGRAVITY_APP_DATA_DIR || 'antigravity');
const brainDir = join(appDataDir, 'brain');
const annotationsDir = join(appDataDir, 'annotations');
const daemonDir = join(appDataDir, 'daemon');
const stateFile = join(appDataDir, 'antigravity_state.pbtxt');

const titles = new Map();
async function readTitle(id) {
  const file = join(annotationsDir, `${id}.pbtxt`);
  try {
    const info = await stat(file);
    const cached = titles.get(id);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.title;
    const raw = await readFile(file, 'utf8');
    const match = raw.match(/^title:\s*"((?:[^"\\]|\\.)*)"/m);
    const title = match ? match[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\\\/g, '\\') : '';
    titles.set(id, { mtimeMs: info.mtimeMs, title });
    return title;
  } catch {
    return titles.get(id)?.title || '';
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function postLs(port, csrf, method, body, timeoutMs = LS_TIMEOUT_MS) {
  return new Promise((resolvePromise, rejectPromise) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: SERVICE + method,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrf,
        'Content-Length': Buffer.byteLength(data),
      },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          const error = new Error(`${method} returned ${res.statusCode}`);
          error.status = res.statusCode;
          rejectPromise(error);
          return;
        }
        try {
          resolvePromise(text ? JSON.parse(text) : {});
        } catch {
          rejectPromise(new Error(`${method} returned malformed JSON`));
        }
      });
    });
    req.on('error', rejectPromise);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${method} timed out`)));
    req.end(data);
  });
}

let cachedLsEndpoints = [];
let lastLsDiscoverAt = 0;

async function discoverLsEndpoints(now, force = false) {
  if (!force && now - lastLsDiscoverAt < LS_DISCOVER_INTERVAL_MS) return cachedLsEndpoints;
  lastLsDiscoverAt = now;
  let names = [];
  try {
    names = await readdir(daemonDir);
  } catch {
    cachedLsEndpoints = [];
    return [];
  }
  const candidates = [];
  for (const name of names) {
    if (!/^(?:ls|hub)_.*\.json$/.test(name)) continue;
    const file = join(daemonDir, name);
    try {
      const info = await stat(file);
      candidates.push({ file, mtimeMs: info.mtimeMs });
    } catch { /* File disappeared mid-scan. */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const endpoints = [];
  const seenPorts = new Set();
  for (const item of candidates.slice(0, MAX_DAEMON_FILES)) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(item.file, 'utf8'));
    } catch { continue; }
    const port = Number(parsed?.httpPort);
    const csrf = typeof parsed?.csrfToken === 'string' ? parsed.csrfToken : '';
    const pid = Number(parsed?.pid);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !csrf || seenPorts.has(port)) continue;
    if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) continue;
    seenPorts.add(port);
    endpoints.push({ port, csrf, pid });
  }
  cachedLsEndpoints = endpoints;
  return endpoints;
}

function parseConversations(summaries) {
  const conversations = new Map();
  for (const [id, value] of Object.entries(summaries || {})) {
    const metadata = value.trajectoryMetadata || {};
    conversations.set(id, {
      id,
      title: value.annotations?.title || value.summary || '',
      status: statusOf(value.status),
      steps: Number(value.stepCount) || 0,
      modifiedAt: millis(value.lastModifiedTime),
      userInputAt: millis(value.lastUserInputTime),
      parentId: metadata.parentConversationId || null,
      termination: (value.latestExecutorTerminationReason || '').replace('EXECUTOR_TERMINATION_REASON_', ''),
      waiting: Array.isArray(value.waitingSteps) && value.waitingSteps.length > 0,
    });
  }
  return conversations;
}

function diffConversations(previous, next, now) {
  const events = [];
  if (!previous) return events;
  for (const [id, current] of next) {
    const before = previous.get(id);
    const wasRunning = before?.status === 'running', isRunning = current.status === 'running';
    if (current.parentId) {
      if (!wasRunning && isRunning) events.push({ type: 'subagent_start', id, parentId: current.parentId });
      if (wasRunning && !isRunning) events.push({ type: 'subagent_done', id, parentId: current.parentId, termination: current.termination });
      continue;
    }
    if (!wasRunning && isRunning) events.push({ type: 'turn_start', id, title: current.title, fresh: !before });
    if (wasRunning && !isRunning) events.push({ type: 'turn_end', id, title: current.title, termination: current.termination, steps: current.steps - (before?.steps || 0) });
    if (before && current.userInputAt > before.userInputAt && now - current.userInputAt < 60000) events.push({ type: 'user_input', id, title: current.title });
  }
  return events;
}

async function fetchLsConversations(now) {
  let endpoints = cachedLsEndpoints.length ? cachedLsEndpoints : await discoverLsEndpoints(now);
  if (!endpoints.length) return null;

  const merged = {};
  const healthy = [];
  for (const ep of endpoints) {
    try {
      const response = await postLs(ep.port, ep.csrf, 'GetAllCascadeTrajectories', { excludeSubtrajectories: false });
      healthy.push(ep);
      for (const [id, value] of Object.entries(response?.trajectorySummaries || {})) {
        const existing = merged[id];
        if (!existing || millis(value.lastModifiedTime) >= millis(existing.lastModifiedTime)) {
          merged[id] = value;
        }
      }
    } catch { /* Endpoint gone or restarted; re-discover below if none responded. */ }
  }

  if (healthy.length) {
    cachedLsEndpoints = healthy;
    return parseConversations(merged);
  }

  // All cached endpoints failed: force one fresh discovery in case LS restarted on a new port.
  cachedLsEndpoints = [];
  endpoints = await discoverLsEndpoints(now, true);
  for (const ep of endpoints) {
    try {
      const response = await postLs(ep.port, ep.csrf, 'GetAllCascadeTrajectories', { excludeSubtrajectories: false });
      healthy.push(ep);
      for (const [id, value] of Object.entries(response?.trajectorySummaries || {})) {
        const existing = merged[id];
        if (!existing || millis(value.lastModifiedTime) >= millis(existing.lastModifiedTime)) {
          merged[id] = value;
        }
      }
    } catch { /* Still unavailable. */ }
  }
  if (!healthy.length) return null;
  cachedLsEndpoints = healthy;
  return parseConversations(merged);
}

class RemoteTail {
  constructor(id, file, since = Infinity) {
    this.id = id;
    this.file = file;
    this.since = since;
    this.offset = null;
    this.ino = null;
    this.remainder = '';
    this.lastTool = null;
    this.toolCount = 0;
    this.errors = 0;
    this.inputTokens = 0;
    this.lastUserText = '';
    this.lastAgentText = '';
    this.running = false;
    this.waiting = false;
    this.startedAt = 0;
    this.lastActivityAt = 0;
    this.lastCategory = null;
    this.lastCategoryAt = 0;
    this.mtimeMs = 0;
    this.lastLineOffset = null;
    this.lastRunningLineOffset = null;
    this.stepStatuses = new Map();
  }

  rememberStep(step) {
    if (typeof step.step_index !== 'number') return true;
    const status = String(step.status || '');
    const key = `${step.step_index}`;
    const prev = this.stepStatuses.get(key);
    if (prev !== undefined && prev === status) return false;
    this.stepStatuses.set(key, status);
    if (this.stepStatuses.size > MAX_STEP_CACHE) {
      const oldest = this.stepStatuses.keys().next().value;
      this.stepStatuses.delete(oldest);
    }
    return true;
  }

  async readSlice(startOffset, length) {
    const handle = await open(this.file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, startOffset);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async read(info, now, emitHistoricalSince = false) {
    if (!info) {
      try { info = await stat(this.file); } catch { return []; }
    }
    const first = this.offset === null;
    const inoChanged = this.ino !== null && info.ino !== undefined && info.ino !== this.ino;
    let rescan = false;

    if (first) {
      this.offset = Math.max(0, info.size - TAIL_WINDOW);
    } else if (inoChanged || info.size < this.offset) {
      this.offset = Math.max(0, info.size - TAIL_WINDOW);
      this.remainder = '';
      this.lastRunningLineOffset = null;
      rescan = true;
    } else if (this.lastRunningLineOffset !== null && (info.size !== this.offset || info.mtimeMs !== this.mtimeMs)) {
      // Antigravity updates in-flight steps in place (RUNNING -> DONE), growing the line
      // before our previous EOF offset. Rewind to the start of that RUNNING line.
      this.offset = Math.min(this.lastRunningLineOffset, info.size);
      this.remainder = '';
    } else if (info.size === this.offset && info.mtimeMs === this.mtimeMs) {
      return [];
    } else if (info.size === this.offset && info.mtimeMs !== this.mtimeMs) {
      this.offset = this.lastLineOffset !== null ? Math.min(this.lastLineOffset, info.size) : Math.max(0, info.size - TAIL_WINDOW);
      this.remainder = '';
      rescan = true;
    }

    const events = await this.readFromOffset(info, now, first, rescan, emitHistoricalSince, false);
    if (first) this.lastActivityAt = Math.max(this.lastActivityAt, Math.floor(info.mtimeMs));
    return events;
  }

  async readFromOffset(info, now, first, rescan, emitHistoricalSince, retried) {
    if (info.size <= this.offset) {
      this.mtimeMs = info.mtimeMs;
      this.ino = info.ino ?? this.ino;
      return [];
    }
    let startOffset = this.offset;
    const startedMidFile = (first || rescan) && startOffset > 0;
    const length = Math.min(info.size - startOffset, 1 << 20);
    let buf = await this.readSlice(startOffset, length);
    this.offset = startOffset + buf.length;
    this.mtimeMs = info.mtimeMs;
    this.ino = info.ino ?? this.ino;

    if (startedMidFile) {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return [];
      startOffset += nl + 1;
      buf = buf.subarray(nl + 1);
      this.remainder = '';
    }

    const prevRemainderBytes = Buffer.byteLength(this.remainder, 'utf8');
    const text = this.remainder + buf.toString('utf8');
    const lines = text.split('\n');
    this.remainder = lines.pop() || '';

    let cursorByte = startOffset - prevRemainderBytes;
    const events = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineStart = cursorByte;
      cursorByte += Buffer.byteLength(line, 'utf8') + 1;
      if (!line.trim()) continue;
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        // An in-place edit shifted bytes earlier in the file so our offset landed mid-line.
        // Re-scan the tail window once using step_index deduplication.
        if (!first && !retried) {
          this.offset = Math.max(0, info.size - TAIL_WINDOW);
          this.remainder = '';
          this.lastRunningLineOffset = null;
          return this.readFromOffset(info, now, false, true, emitHistoricalSince, true);
        }
        continue;
      }
      this.lastLineOffset = lineStart;
      if (step.status === 'RUNNING') {
        this.lastRunningLineOffset = lineStart;
      } else if (this.lastRunningLineOffset !== null && lineStart >= this.lastRunningLineOffset) {
        this.lastRunningLineOffset = null;
      }
      if (!this.rememberStep(step)) continue;
      const stepAt = Date.parse(step.created_at || '') || 0;
      for (const ev of this.ingest(step, now, first)) {
        if (!first || (emitHistoricalSince && stepAt >= this.since)) events.push(ev);
      }
    }
    return events;
  }

  ingest(step, now, first) {
    const events = [];
    const stepAt = Date.parse(step.created_at || '') || now;
    this.lastActivityAt = Math.max(this.lastActivityAt, first ? stepAt : now);
    this.waiting = false;

    if (step.type === 'USER_INPUT') {
      const match = String(step.content || '').match(REQUEST);
      if (match) this.lastUserText = match[1];
      this.toolCount = 0;
      this.errors = 0;
      this.lastTool = null;
      this.lastCategory = null;
      const wasRunning = this.running;
      this.running = true;
      this.startedAt = first ? stepAt : now;
      if (!wasRunning) events.push({ type: 'turn_start', id: this.id, fresh: false });
    } else if (step.type === 'GENERIC' && step.source === 'MODEL' && step.content) {
      this.lastAgentText = String(step.content);
    } else if (step.type === 'CHECKPOINT') {
      this.lastCategory = 'compacting';
      this.lastCategoryAt = now;
      events.push({ type: 'compact', id: this.id });
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (step.input_tokens) this.inputTokens = Number(step.input_tokens) || this.inputTokens;
      if (step.content) this.lastAgentText = String(step.content);
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        if (!this.running) {
          this.running = true;
          this.startedAt = first ? stepAt : now;
          events.push({ type: 'turn_start', id: this.id, fresh: false });
        }
        for (const call of calls) {
          const category = toolCategory(call.name);
          if (category) {
            this.lastTool = call.name;
            this.toolCount++;
            this.lastCategory = category;
            this.lastCategoryAt = now;
            if (category === 'asking') this.waiting = true;
            events.push({ type: 'tool', id: this.id, name: call.name, category });
          }
        }
      } else if ((step.status === 'DONE' && step.content) || step.status === 'CANCELED' || step.status === 'CANCELLED' || step.status === 'ERROR') {
        if (this.running) {
          const durationMs = this.startedAt ? Math.max(0, now - this.startedAt) : 0;
          this.running = false;
          this.startedAt = 0;
          this.lastCategory = null;
          const termination = step.status === 'ERROR'
            ? 'ERROR'
            : (step.status === 'CANCELED' || step.status === 'CANCELLED')
              ? 'USER_CANCELED'
              : 'NO_TOOL_CALL';
          events.push({
            type: 'turn_end',
            id: this.id,
            termination,
            durationMs,
            toolCount: this.toolCount,
            errors: this.errors,
            userText: this.lastUserText,
            agentText: this.lastAgentText,
          });
        }
      }
    }

    if (step.status === 'ERROR' || step.type === 'ERROR_MESSAGE') {
      this.errors++;
      events.push({ type: 'step_error', id: this.id });
    }
    return events;
  }
}

const tails = new Map();
const bigContextWarned = new Set();
const lsStarts = new Map();
let prevLsConversations = null;
let lsCategory = null;
let lsCategoryAt = 0;
let lastMode = null;
let lastActivityAt = 0;
let lastStateMtime = 0;
let lastModelPoll = 0;

async function pollModel(now) {
  if (now - lastModelPoll < 15000) return;
  lastModelPoll = now;
  try {
    const info = await stat(stateFile);
    if (info.mtimeMs === lastStateMtime) return;
    lastStateMtime = info.mtimeMs;
    const raw = await readFile(stateFile, 'utf8');
    const id = raw.match(/last_selected_agent_model:\s*(\S+)/)?.[1];
    if (id) send({ t: 'model', id });
  } catch { /* No state file yet. */ }
}

async function pollFromLanguageServer(next, now) {
  if (lastMode !== 'ls') {
    tails.clear();
    lsStarts.clear();
    prevLsConversations = null;
    lsCategory = null;
    lsCategoryAt = 0;
    lastMode = 'ls';
  }

  const events = diffConversations(prevLsConversations, next, now);
  const firstPoll = !prevLsConversations;
  prevLsConversations = next;

  for (const event of events) {
    if (event.type === 'turn_start') lsStarts.set(event.id, now);
    if (event.type === 'turn_end') {
      const started = lsStarts.get(event.id);
      event.durationMs = started ? now - started : 0;
      const tail = tails.get(event.id);
      if (tail) {
        for (const late of await tail.read(null, now, true)) {
          if (late.type !== 'turn_start' && late.type !== 'turn_end') {
            send({ t: 'event', event: { ...late, id: event.id, title: event.title } });
          }
        }
        event.toolCount = tail.toolCount;
        event.errors = tail.errors;
        event.agentText = tail.lastAgentText;
        event.userText = tail.lastUserText;
      }
      lsStarts.delete(event.id);
    }
    lastActivityAt = now;
  }

  const runningAll = [...next.values()].filter(c => c.status === 'running');
  if (firstPoll) {
    for (const c of runningAll) if (!c.parentId) lsStarts.set(c.id, now);
  }
  const since = firstPoll ? Infinity : now - 15000;
  for (const conversation of runningAll) {
    let tail = tails.get(conversation.id);
    if (!tail) {
      tail = new RemoteTail(
        conversation.id,
        join(brainDir, conversation.id, '.system_generated', 'logs', 'transcript.jsonl'),
        since,
      );
      tails.set(conversation.id, tail);
    }
    for (const ev of await tail.read(null, now, true)) {
      if (ev.type === 'turn_start' || ev.type === 'turn_end') continue;
      send({ t: 'event', event: { ...ev, id: conversation.id, title: conversation.title, isSubagent: !!conversation.parentId } });
      if (ev.type === 'tool') {
        if (!conversation.parentId || !lsCategory) { lsCategory = ev.category; lsCategoryAt = now; }
        lastActivityAt = now;
      }
      if (ev.type === 'compact') { lsCategory = 'compacting'; lsCategoryAt = now; }
    }
    if (!conversation.parentId && tail.inputTokens >= 400000 && !bigContextWarned.has(conversation.id)) {
      bigContextWarned.add(conversation.id);
      send({ t: 'event', event: { type: 'context_big', id: conversation.id, title: conversation.title, tokens: tail.inputTokens } });
    }
  }

  // Forget tails and start timestamps for finished or deleted conversations.
  for (const id of tails.keys()) {
    if (next.get(id)?.status !== 'running' && !events.some(e => e.id === id)) tails.delete(id);
  }
  for (const id of lsStarts.keys()) {
    if (next.get(id)?.status !== 'running') lsStarts.delete(id);
  }

  for (const event of events) send({ t: 'event', event });

  const all = [...next.values()];
  const roots = all.filter(c => c.status === 'running' && !c.parentId);
  const subagents = all.filter(c => c.status === 'running' && c.parentId);
  if (!roots.length && !subagents.length) lsCategory = null;
  const recentRoots = all.filter(c => !c.parentId);
  const primary = (roots.length ? roots : recentRoots).slice().sort((a, b) => b.modifiedAt - a.modifiedAt)[0];
  const tail = primary && tails.get(primary.id);
  const longestRunMs = roots.reduce((max, c) => Math.max(max, now - (lsStarts.get(c.id) || now)), 0);
  const stale = now - lsCategoryAt > CATEGORY_STALE_MS;
  const effectiveLastActivity = Math.max(lastActivityAt, primary?.modifiedAt || 0);

  send({
    t: 'facts',
    facts: {
      waiting: all.some(c => c.status === 'running' && c.waiting),
      running: roots.length,
      subagents: subagents.length,
      title: primary?.title || '',
      category: (roots.length || subagents.length) && (!stale || lsCategory === 'delegating') ? lsCategory : null,
      lastTool: tail?.lastTool || null,
      toolCount: tail?.toolCount || 0,
      inputTokens: tail?.inputTokens || 0,
      longestRunMs,
      idleMs: roots.length || subagents.length ? 0 : (effectiveLastActivity ? Math.max(0, now - effectiveLastActivity) : 1e9),
      userText: tail?.lastUserText || '',
      agentText: tail?.lastAgentText || '',
      connected: true,
    },
  });
  return runningAll.length > 0;
}

async function pollFromTranscripts(now) {
  if (lastMode !== 'fs') {
    tails.clear();
    lsStarts.clear();
    prevLsConversations = null;
    lastMode = 'fs';
  }

  let entries = [];
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    tails.clear();
    send({
      t: 'facts',
      facts: {
        waiting: false, running: 0, subagents: 0, title: '', category: null,
        lastTool: null, toolCount: 0, inputTokens: 0, longestRunMs: 0,
        idleMs: lastActivityAt ? now - lastActivityAt : 1e9,
        userText: '', agentText: '', connected: true,
      },
    });
    return false;
  }

  const seen = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const file = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    let info;
    try { info = await stat(file); } catch { continue; }
    seen.add(id);
    const existing = tails.get(id);
    if (!existing && now - info.mtimeMs > ACTIVE_WINDOW_MS) continue;
    const tail = existing || new RemoteTail(id, file);
    if (!existing) tails.set(id, tail);

    const events = await tail.read(info, now, false);
    if (events.length) {
      const title = await readTitle(id);
      for (const ev of events) {
        lastActivityAt = now;
        send({ t: 'event', event: { ...ev, title } });
      }
    }
    if (tail.inputTokens >= 400000 && !bigContextWarned.has(id)) {
      bigContextWarned.add(id);
      const title = await readTitle(id);
      send({ t: 'event', event: { type: 'context_big', id, title, tokens: tail.inputTokens } });
    }
  }

  // Prune deleted conversations and expire stale running states across ALL tracked tails.
  for (const [id, tail] of tails) {
    if (!seen.has(id)) {
      tails.delete(id);
      titles.delete(id);
      bigContextWarned.delete(id);
      continue;
    }
    if (tail.running && now - tail.lastActivityAt > STALE_RUNNING_MS) {
      tail.running = false;
      tail.waiting = false;
      tail.startedAt = 0;
      tail.lastCategory = null;
    }
    if (!tail.running && now - tail.mtimeMs > ACTIVE_WINDOW_MS) {
      tails.delete(id);
      titles.delete(id);
    }
  }

  const all = [...tails.values()];
  const running = all.filter(t => t.running);
  const primary = (running.length ? running : all)
    .slice()
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
  const primaryTitle = primary ? await readTitle(primary.id) : '';
  const longestRunMs = running.reduce((max, t) => Math.max(max, t.startedAt ? now - t.startedAt : 0), 0);
  const stale = !primary || (now - primary.lastCategoryAt > CATEGORY_STALE_MS);
  const effectiveLastActivity = Math.max(lastActivityAt, primary?.lastActivityAt || 0);

  send({
    t: 'facts',
    facts: {
      waiting: running.some(t => t.waiting),
      running: running.length,
      subagents: 0,
      title: primaryTitle,
      category: running.length && !stale ? primary.lastCategory : null,
      lastTool: primary?.lastTool || null,
      toolCount: primary?.toolCount || 0,
      inputTokens: primary?.inputTokens || 0,
      longestRunMs,
      idleMs: running.length ? 0 : (effectiveLastActivity ? Math.max(0, now - effectiveLastActivity) : 1e9),
      userText: primary?.lastUserText || '',
      agentText: primary?.lastAgentText || '',
      connected: true,
    },
  });
  return running.length > 0;
}

async function poll() {
  const now = Date.now();
  await pollModel(now);
  const lsConversations = await fetchLsConversations(now);
  if (lsConversations) return pollFromLanguageServer(lsConversations, now);
  return pollFromTranscripts(now);
}

send({ t: 'ready', host: hostname(), brainDir });

let stopped = false;
async function loop() {
  if (stopped) return;
  let active = false;
  try { active = await poll(); } catch { /* Keep polling across transient fs errors. */ }
  if (stopped) return;
  setTimeout(loop, active ? 2000 : 4000);
}
loop();
