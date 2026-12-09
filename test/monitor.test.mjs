import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diffConversations, Monitor, parseConversations, toolCategory, TranscriptTail } from '../sidecars/pet/lib/monitor.mjs';

const summary = (status, extra = {}) => ({
  status: `CASCADE_RUN_STATUS_${status}`, stepCount: 3, lastModifiedTime: '2026-11-03T08:00:00Z', lastUserInputTime: '2026-11-03T08:00:00Z',
  annotations: { title: 'Fix the bug' }, latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL', ...extra,
});
const parse = map => parseConversations({ trajectorySummaries: map });

test('parseConversations normalizes the server shape', () => {
  const list = parse({
    a: summary('RUNNING'),
    b: summary('IDLE', { trajectoryMetadata: { parentConversationId: 'a' } }),
    c: summary('BUSY', { waitingSteps: [{}] }),
    d: summary('CANCELING'),
  });
  assert.equal(list.get('a').status, 'running');
  assert.equal(list.get('a').title, 'Fix the bug');
  assert.equal(list.get('a').termination, 'NO_TOOL_CALL');
  assert.equal(list.get('b').status, 'idle');
  assert.equal(list.get('b').parentId, 'a');
  assert.equal(list.get('c').waiting, true);
  assert.equal(list.get('d').status, 'running');
});

test('a malformed response is an empty list, not a crash', () => {
  assert.equal(parseConversations(null).size, 0);
  assert.equal(parseConversations({ trajectorySummaries: {} }).size, 0);
});

test('the first poll is only a baseline', () => {
  assert.deepEqual(diffConversations(null, parse({ a: summary('RUNNING') }), Date.now()), []);
});

test('turns start and end', () => {
  const idle = parse({ a: summary('IDLE') }), running = parse({ a: summary('RUNNING', { stepCount: 3 }) });
  const finished = parse({ a: summary('IDLE', { stepCount: 9 }) });
  assert.deepEqual(diffConversations(idle, running, 0).map(e => e.type), ['turn_start']);
  const [end] = diffConversations(running, finished, 0);
  assert.equal(end.type, 'turn_end');
  assert.equal(end.steps, 6);
});

test('a brand new running conversation counts as a start', () => {
  const [event] = diffConversations(parse({}), parse({ a: summary('RUNNING') }), 0);
  assert.equal(event.type, 'turn_start');
  assert.equal(event.fresh, true);
});

test('subagents report separately from turns', () => {
  const child = status => summary(status, { trajectoryMetadata: { parentConversationId: 'a' } });
  const types = (before, after) => diffConversations(parse(before), parse(after), 0).map(e => e.type);
  assert.deepEqual(types({ a: summary('RUNNING') }, { a: summary('RUNNING'), s: child('RUNNING') }), ['subagent_start']);
  assert.deepEqual(types({ a: summary('RUNNING'), s: child('RUNNING') }, { a: summary('RUNNING'), s: child('IDLE') }), ['subagent_done']);
});

test('tools map to what she should be doing', () => {
  assert.equal(toolCategory('read_file'), 'reading');
  assert.equal(toolCategory('edit_file'), 'writing');
  assert.equal(toolCategory('run_command'), 'running');
  assert.equal(toolCategory('search_web'), 'searching');
  assert.equal(toolCategory('generate_image'), 'drawing');
  assert.equal(toolCategory('invoke_subagent'), 'delegating');
  assert.equal(toolCategory('manage_task'), null);
  // Unknown tools are guessed from their name rather than ignored.
  assert.equal(toolCategory('browser_click_thing'), 'searching');
  assert.equal(toolCategory('call_mcp_tool'), 'running');
});

const step = fields => `${JSON.stringify({ status: 'DONE', created_at: '2026-11-03T08:00:00Z', ...fields })}\n`;

test('the transcript tail reports only what is new', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hagemi-')), 'transcript.jsonl');
  writeFileSync(file, step({ type: 'USER_INPUT', content: '<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' }));
  const tail = new TranscriptTail(file);
  assert.deepEqual(await tail.read(), [], 'catching up on the first read reports nothing');
  assert.equal(tail.lastUserText, 'fix it');

  appendFileSync(file, step({ type: 'PLANNER_RESPONSE', input_tokens: 1200, cache_read_tokens: 230000, tool_calls: [{ name: 'read_file' }, { name: 'manage_task' }] }));
  const events = await tail.read();
  assert.deepEqual(events.map(e => e.name), ['read_file']);
  assert.equal(tail.toolCount, 1);
  assert.equal(tail.contextTokens, 231200, 'the context counts cached input too, not just the part the cache missed');

  appendFileSync(file, step({ type: 'GENERIC', source: 'MODEL', content: 'all done' }));
  await tail.read();
  assert.equal(tail.lastAgentText, 'all done');

  appendFileSync(file, step({ type: 'ERROR_MESSAGE', status: 'ERROR' }));
  assert.deepEqual((await tail.read()).map(e => e.type), ['step_error']);
  assert.equal(tail.errors, 1);
  assert.deepEqual(await tail.read(), []);
});

test('a turn that started after she arrived reports from its first step', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hagemi-')), 'transcript.jsonl');
  const old = { created_at: '2026-11-03T07:00:00Z' }, fresh = { created_at: '2026-11-03T08:00:00Z' };
  writeFileSync(file, step({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }], ...old }) + step({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], ...fresh }));
  const tail = new TranscriptTail(file, Date.parse('2026-11-03T07:59:00Z'));
  assert.deepEqual((await tail.read()).map(e => e.name), ['run_command']);
});

test('a half-written line waits for the rest of itself', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hagemi-')), 'transcript.jsonl');
  writeFileSync(file, step({ type: 'GENERIC', source: 'SYSTEM' }));
  const tail = new TranscriptTail(file);
  await tail.read();
  const line = step({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] });
  appendFileSync(file, line.slice(0, 20));
  assert.deepEqual(await tail.read(), []);
  appendFileSync(file, line.slice(20));
  assert.deepEqual((await tail.read()).map(e => e.name), ['run_command']);
});

test('a missing transcript is quiet', async () => {
  assert.deepEqual(await new TranscriptTail(join(tmpdir(), 'hagemi-does-not-exist.jsonl')).read(), []);
});

test('the monitor reports facts from a poll', async () => {
  let now = 1_000_000;
  const events = [];
  const responses = [
    { trajectorySummaries: { a: summary('IDLE') } },
    { trajectorySummaries: { a: summary('RUNNING'), s: summary('RUNNING', { trajectoryMetadata: { parentConversationId: 'a' } }) } },
  ];
  const fakeTail = { read: async () => [{ type: 'tool', name: 'edit_file', category: 'writing' }], toolCount: 1, contextTokens: 0, lastTool: 'edit_file' };
  const monitor = new Monitor({ ls: { call: async () => responses.shift() }, brainDir: tmpdir(), onEvent: e => events.push(e), now: () => now, tailFactory: () => fakeTail });
  await monitor.poll();
  now += 2500;
  await monitor.poll();
  const facts = monitor.facts();
  assert.equal(facts.running, 1);
  assert.equal(facts.subagents, 1);
  assert.equal(facts.category, 'writing');
  assert.ok(events.some(e => e.type === 'turn_start'));
  assert.ok(events.some(e => e.type === 'subagent_start'));
  // A tool category goes stale so a long model turn reads as thinking again.
  now += 20000;
  assert.equal(monitor.facts().category, null);
});

test('waiting on the user shows up in the facts', async () => {
  const response = { trajectorySummaries: { a: summary('RUNNING', { waitingSteps: [{}] }) } };
  const monitor = new Monitor({ ls: { call: async () => response }, brainDir: tmpdir(), onEvent() {}, tailFactory: () => ({ read: async () => [] }) });
  await monitor.poll();
  assert.equal(monitor.facts().waiting, true);
});

test('the status panel follows the running chat, else the one you last looked at', async () => {
  const at = time => `2026-11-03T08:${time}:00Z`;
  const responses = [
    { trajectorySummaries: {
      old: summary('IDLE', { stepCount: 40, lastModifiedTime: at('10'), annotations: { title: 'old', lastUserViewTime: at('50') }, lastUserInputStepIndex: 30 }),
      recent: summary('IDLE', { stepCount: 9, lastModifiedTime: at('20'), annotations: { title: 'recent' } }),
      child: summary('IDLE', { lastModifiedTime: at('59'), trajectoryMetadata: { parentConversationId: 'recent' } }),
    } },
    { trajectorySummaries: {
      old: summary('IDLE', { stepCount: 40, lastModifiedTime: at('10'), annotations: { title: 'old', lastUserViewTime: at('50') } }),
      recent: summary('RUNNING', { stepCount: 14, lastModifiedTime: at('21'), lastUserInputStepIndex: 9 }),
    } },
  ];
  const monitor = new Monitor({ ls: { call: async () => responses.shift() }, brainDir: tmpdir(), onEvent() {}, tailFactory: () => ({ read: async () => [] }) });
  await monitor.poll();
  assert.deepEqual(monitor.facts().focus, { id: 'old', steps: 40, turnSteps: 9, running: false }, 'viewed after the other one changed, subagents never count');
  await monitor.poll();
  assert.deepEqual(monitor.facts().focus, { id: 'recent', steps: 14, turnSteps: 4, running: true });
});

test('no conversations, no focus', async () => {
  const monitor = new Monitor({ ls: { call: async () => ({ trajectorySummaries: {} }) }, brainDir: tmpdir(), onEvent() {} });
  await monitor.poll();
  assert.equal(monitor.facts().focus, null);
});

test('/compact is reported as it starts, and once per turn', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hagemi-')), 'transcript.jsonl');
  writeFileSync(file, step({ type: 'GENERIC', source: 'SYSTEM' }));
  const tail = new TranscriptTail(file);
  await tail.read();
  appendFileSync(file, step({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }));
  assert.deepEqual((await tail.read()).map(e => `${e.type}:${e.phase}`), ['compact:start']);
  appendFileSync(file, step({ type: 'CHECKPOINT' }));
  assert.deepEqual(await tail.read(), [], 'the checkpoint that finishes it says nothing new');
  assert.equal(tail.turnCompacted, true);
  assert.equal(tail.toolCount, 0);
  // The agent compacting by itself mid-turn is reported when the checkpoint lands.
  appendFileSync(file, step({ type: 'USER_INPUT', content: '<USER_REQUEST>\nrefactor everything\n</USER_REQUEST>' }));
  appendFileSync(file, step({ type: 'CHECKPOINT' }) + step({ type: 'CHECKPOINT' }));
  assert.deepEqual((await tail.read()).map(e => `${e.type}:${e.phase}`), ['compact:auto']);
  // A request that merely mentions it is not the command.
  appendFileSync(file, step({ type: 'USER_INPUT', content: '<USER_REQUEST>\nwhat does /compact do?\n</USER_REQUEST>' }));
  assert.deepEqual(await tail.read(), []);
});

function transcriptDir() {
  const brainDir = mkdtempSync(join(tmpdir(), 'hagemi-brain-'));
  const folder = join(brainDir, 'a', '.system_generated', 'logs');
  mkdirSync(folder, { recursive: true });
  return { brainDir, file: join(folder, 'transcript.jsonl') };
}

test('a /compact that starts and finishes between two polls is still caught', async () => {
  const { brainDir, file } = transcriptDir();
  const now = Date.parse('2026-11-03T08:00:05Z');
  writeFileSync(file, step({ type: 'GENERIC', source: 'MODEL', content: 'earlier', created_at: '2026-11-03T07:00:00Z' }));
  const responses = [
    { trajectorySummaries: { a: summary('IDLE', { stepCount: 3 }) } },
    { trajectorySummaries: { a: summary('IDLE', { stepCount: 5, lastModifiedTime: '2026-11-03T08:00:04Z' }) } },
    { trajectorySummaries: { a: summary('IDLE', { stepCount: 5, lastModifiedTime: '2026-11-03T08:00:04Z' }) } },
  ];
  const events = [];
  const monitor = new Monitor({ ls: { call: async () => responses.shift() }, brainDir, onEvent: e => events.push(e), now: () => now });
  await monitor.poll();
  appendFileSync(file, step({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>', created_at: '2026-11-03T08:00:03Z' }) + step({ type: 'CHECKPOINT', created_at: '2026-11-03T08:00:04Z' }));
  await monitor.poll();
  assert.deepEqual(events.map(e => e.type), ['compact']);
  await monitor.poll();
  assert.equal(events.length, 1, 'not reported again by the next poll');
});

test('a turn that only compacted ends without stomping the suitcase', async () => {
  const { brainDir, file } = transcriptDir();
  let now = Date.parse('2026-11-03T08:00:00Z');
  writeFileSync(file, '');
  const responses = [
    { trajectorySummaries: { a: summary('IDLE', { stepCount: 3 }) } },
    { trajectorySummaries: { a: summary('RUNNING', { stepCount: 4 }) } },
    { trajectorySummaries: { a: summary('IDLE', { stepCount: 5 }) } },
  ];
  const events = [];
  const monitor = new Monitor({ ls: { call: async () => responses.shift() }, brainDir, onEvent: e => events.push(e), now: () => now });
  await monitor.poll();
  now += 2000;
  appendFileSync(file, step({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>', created_at: '2026-11-03T08:00:01Z' }));
  await monitor.poll();
  assert.equal(monitor.facts().category, 'compacting');
  now += 2000;
  appendFileSync(file, step({ type: 'CHECKPOINT', created_at: '2026-11-03T08:00:03Z' }));
  await monitor.poll();
  const end = events.find(e => e.type === 'turn_end');
  assert.equal(end.compactedOnly, true);
  assert.deepEqual(events.filter(e => e.type === 'compact').map(e => e.phase), ['start']);
});

test('conversations that appear while she looks at the screen herself are ignored for good', async () => {
  const responses = [
    { trajectorySummaries: { a: summary('IDLE') } },
    { trajectorySummaries: { a: summary('IDLE'), look: summary('RUNNING') } },
    { trajectorySummaries: { a: summary('IDLE'), look: summary('IDLE') } },
  ];
  const events = [];
  const monitor = new Monitor({ ls: { call: async () => responses.shift() }, brainDir: tmpdir(), onEvent: e => events.push(e), tailFactory: () => ({ read: async () => [] }) });
  await monitor.poll();
  monitor.ignoreNew(true);
  await monitor.poll();
  monitor.ignoreNew(false);
  await monitor.poll();
  assert.deepEqual(events, []);
  assert.equal(monitor.facts().running, 0);
});

test('a look that starts and ends between two polls is still ignored', async () => {
  const responses = [
    { trajectorySummaries: { a: summary('IDLE') } },
    { trajectorySummaries: { a: summary('IDLE'), quick: summary('IDLE'), named: summary('RUNNING') } },
    { trajectorySummaries: { a: summary('IDLE'), quick: summary('IDLE'), named: summary('RUNNING'), later: summary('RUNNING') } },
  ];
  const events = [];
  const monitor = new Monitor({ ls: { call: async () => responses.shift() }, brainDir: tmpdir(), onEvent: e => events.push(e), tailFactory: () => ({ read: async () => [] }) });
  await monitor.poll();
  // The whole look happens here, with no poll in between.
  monitor.ignoreNew(true);
  monitor.ignoreNew(false, 'named');
  await monitor.poll();
  assert.equal(monitor.facts().running, 0, 'the quick look and the named one are both left out');
  await monitor.poll();
  assert.equal(monitor.facts().running, 1, 'after one more poll, new conversations count again');
});
