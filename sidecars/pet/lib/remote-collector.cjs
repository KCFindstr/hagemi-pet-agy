// Remote collector streamed over `ssh <host> node -` by the local Hagemi sidecar.
// Watches remote ~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl,
// annotations/*.pbtxt, and antigravity_state.pbtxt, emitting newline-delimited JSON on stdout.
'use strict';

const { open, readdir, readFile, stat } = require('node:fs/promises');
const { homedir, hostname } = require('node:os');
const { join, resolve } = require('node:path');

const TAIL_WINDOW = 48 * 1024;
const ACTIVE_WINDOW_MS = 30 * 60 * 1000;
const STALE_RUNNING_MS = 3 * 60 * 1000;
const CATEGORY_STALE_MS = 12 * 1000;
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

class RemoteTail {
  constructor(id, file) {
    this.id = id;
    this.file = file;
    this.offset = null;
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
  }

  async read(info, now) {
    const first = this.offset === null;
    if (first) this.offset = Math.max(0, info.size - TAIL_WINDOW);
    if (info.size < this.offset) { this.offset = 0; this.remainder = ''; }
    if (info.size === this.offset) return [];
    const startedMidFile = first && this.offset > 0;
    const length = Math.min(info.size - this.offset, 1 << 20);
    const handle = await open(this.file, 'r');
    let text = '';
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, this.offset);
      this.offset += length;
      text = this.remainder + buffer.toString('utf8');
    } finally {
      await handle.close();
    }
    this.mtimeMs = info.mtimeMs;
    const lines = text.split('\n');
    this.remainder = lines.pop() || '';
    if (startedMidFile && lines.length) lines.shift();
    const events = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let step;
      try { step = JSON.parse(line); } catch { continue; }
      for (const ev of this.ingest(step, now, first)) {
        if (!first) events.push(ev);
      }
    }
    if (first) this.lastActivityAt = Math.max(this.lastActivityAt, Math.floor(info.mtimeMs));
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
      } else if (step.status === 'DONE' && step.content) {
        if (this.running) {
          const durationMs = this.startedAt ? Math.max(0, now - this.startedAt) : 0;
          this.running = false;
          this.startedAt = 0;
          this.lastCategory = null;
          events.push({
            type: 'turn_end',
            id: this.id,
            termination: 'NO_TOOL_CALL',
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

async function poll() {
  const now = Date.now();
  await pollModel(now);
  let entries = [];
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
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

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const file = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    let info;
    try { info = await stat(file); } catch { continue; }
    const existing = tails.get(id);
    if (!existing && now - info.mtimeMs > ACTIVE_WINDOW_MS) continue;
    const tail = existing || new RemoteTail(id, file);
    if (!existing) tails.set(id, tail);

    const events = await tail.read(info, now);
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
    if (tail.running && now - tail.lastActivityAt > STALE_RUNNING_MS) {
      tail.running = false;
      tail.waiting = false;
      tail.startedAt = 0;
      tail.lastCategory = null;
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
