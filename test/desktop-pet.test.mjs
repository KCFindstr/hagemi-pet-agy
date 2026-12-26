import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { RendererBridge } from '../sidecars/pet/lib/cdp.mjs';
import { createCrossDisplayTracker } from '../desktop/cross-display.mjs';
import { DesktopPet, desktopEnvironment, setupCommand } from '../sidecars/pet/lib/desktop-pet.mjs';
import { archiveName, electronVersion, executableIn, findElectron, installElectron, parseChecksums } from '../sidecars/pet/lib/electron-setup.mjs';

const VERSION = electronVersion();

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-desktop-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
function unpack(runtimeDir, folder, platform = 'win32') {
  const executable = executableIn(join(runtimeDir, folder), platform);
  mkdirSync(join(executable, '..'), { recursive: true });
  writeFileSync(executable, '');
  return executable;
}

test('the desktop app pins one exact Electron version, matching the setup archive names', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(archiveName(VERSION, 'win32', 'x64'), `electron-v${VERSION}-win32-x64.zip`);
  assert.equal(archiveName(VERSION, 'darwin', 'arm64'), `electron-v${VERSION}-darwin-arm64.zip`);
  assert.throws(() => archiveName(VERSION, 'aix', 'x64'));
});

test('checksums are read from SHASUMS256.txt, with or without the binary marker', () => {
  const a = 'a'.repeat(64), b = 'B'.repeat(64);
  const sums = parseChecksums(`${a} *electron-v1.2.3-win32-x64.zip\r\n${b}  electron-v1.2.3-linux-x64.zip\nnot a line\n`);
  assert.equal(sums.get('electron-v1.2.3-win32-x64.zip'), a);
  assert.equal(sums.get('electron-v1.2.3-linux-x64.zip'), 'b'.repeat(64));
  assert.equal(sums.size, 2);
});

test('findElectron prefers an override, then the pinned version, then any other, then npm', () => {
  const { dir, done } = scratch();
  try {
    const runtimeDir = join(dir, 'runtime'), appDir = join(dir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ devDependencies: { electron: VERSION } }));
    const find = (env = {}) => findElectron({ runtimeDir, appDir, env, platform: 'win32', arch: 'x64' });
    assert.equal(find(), null, 'nothing installed');

    const npm = unpack(join(appDir, 'node_modules', 'electron'), 'dist');
    assert.equal(find(), npm, "a developer's npm install is the last resort");

    const older = unpack(runtimeDir, 'electron-v1.0.0-win32-x64');
    assert.equal(find(), older);
    unpack(runtimeDir, `electron-v${VERSION}-win32-x64.partial`);
    assert.equal(find(), older, 'half-unpacked folders are skipped');
    const pinned = unpack(runtimeDir, `electron-v${VERSION}-win32-x64`);
    assert.equal(find(), pinned);

    const override = join(dir, 'custom.exe');
    writeFileSync(override, '');
    assert.equal(find({ HAGEMI_ELECTRON: override }), override);
    assert.equal(find({ HAGEMI_ELECTRON: join(dir, 'missing.exe') }), pinned, 'a missing override is ignored');
  } finally { done(); }
});

test("Electron gets the desktop session but none of the host's Electron, Node or Hagemi switches", () => {
  const env = desktopEnvironment({
    PATH: '/bin', DISPLAY: ':0', HOME: '/home/me',
    ELECTRON_RUN_AS_NODE: '1', ANTIGRAVITY_TOKEN: 'secret', NODE_OPTIONS: '--inspect', NODE_CHANNEL_FD: '3', HAGEMI_ELECTRON: '/x',
  }, { HAGEMI_PANEL_PORT: '1234' });
  assert.deepEqual(env, { PATH: '/bin', DISPLAY: ':0', HOME: '/home/me', HAGEMI_PANEL_PORT: '1234' });
});

test('the manual setup command quotes paths for the platform shell', () => {
  assert.equal(setupCommand('C:/a b/setup.mjs', 'C:/data dir', 'win32'), 'node "C:/a b/setup.mjs" --dir "C:/data dir"');
  assert.equal(setupCommand("/a/it's.mjs", '/data', 'linux'), `node '/a/it'\\''s.mjs' --dir '/data'`);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null, 'SIGTERM')); };
  return child;
}
function pet(overrides = {}) {
  const settings = { desktopFloat: true, desktopDisplay: 2 };
  const spawned = [], logs = [];
  let changes = 0, clock = 1000;
  const desktop = new DesktopPet({
    runtimeDir: '/runtime', dataDir: '/data', scriptPath: '/plugin/scripts/setup-desktop.mjs', appDir: '/plugin/desktop',
    getSettings: () => settings, log: line => logs.push(line), onChange: () => { changes++; },
    find: () => '/runtime/electron.exe', platform: 'win32', env: { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' }, hostPid: 4242, now: () => clock,
    spawnFn: (file, args, options) => { const child = fakeChild(); spawned.push({ file, args, options, child }); return child; },
    ...overrides,
  });
  desktop.port = 5555;
  desktop.token = 'tok';
  return { desktop, settings, spawned, logs, changes: () => changes, tick: ms => { clock += ms; } };
}

test('she starts only when wanted, installed and the panel server is up, with the panel address and host pid', () => {
  const { desktop, settings, spawned } = pet();
  desktop.port = 0;
  desktop.sync();
  assert.equal(spawned.length, 0, 'no panel server yet');
  desktop.port = 5555;
  desktop.sync();
  assert.equal(spawned.length, 1);
  const { file, args, options } = spawned[0];
  assert.equal(file, '/runtime/electron.exe');
  assert.deepEqual(args, ['/plugin/desktop']);
  assert.equal(options.env.HAGEMI_PANEL_PORT, '5555');
  assert.equal(options.env.HAGEMI_PANEL_TOKEN, 'tok');
  assert.equal(options.env.HAGEMI_HOST_PID, '4242');
  assert.equal(options.env.HAGEMI_DESKTOP_DISPLAY, '2');
  assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
  desktop.sync();
  assert.equal(spawned.length, 1, 'one window at a time');

  settings.desktopFloat = false;
  desktop.sync();
  assert.equal(spawned[0].child.killed, true, 'turned off: the window closes');
  const status = desktop.status();
  assert.equal(status.supported, true);
  assert.equal(status.installed, true);
  assert.equal(status.enabled, false);
  assert.match(status.setupCommand, /setup-desktop\.mjs" --dir "\/runtime"/);
});

test('a window that keeps crashing makes her give up and stay in the pane until retried', async () => {
  const { desktop, spawned, tick } = pet();
  desktop.sync();
  for (let i = 0; i < 3; i++) {
    const { child } = spawned.at(-1);
    child.emit('exit', 1, null);
    assert.equal(desktop.child, null);
    tick(1000);
    if (i < 2) desktop.sync();
  }
  assert.equal(desktop.gaveUp, true);
  assert.equal(desktop.status().error, 'crashed');
  assert.equal(desktop.wanted, false);
  desktop.sync();
  assert.equal(spawned.length, 3, 'no more restarts after giving up');
  desktop.retry();
  assert.equal(spawned.length, 4, 'retry starts her again');
  assert.equal(desktop.status().error, '');
  await desktop.stop();
  assert.equal(desktop.child, null);
});

test('crashes spread far apart never add up to giving up', () => {
  const { desktop, spawned, tick } = pet();
  desktop.sync();
  for (let i = 0; i < 5; i++) {
    spawned.at(-1).child.emit('exit', 1, null);
    tick(3 * 60000);
    desktop.sync();
  }
  assert.equal(desktop.gaveUp, false);
  assert.equal(spawned.length, 6);
});

test('setup reports progress, then starts her; a failed setup leaves an error to show', async () => {
  let installed = false;
  const progress = [];
  const { desktop, spawned } = pet({
    find: () => (installed ? '/runtime/electron.exe' : null),
    install: async ({ onProgress }) => { onProgress({ phase: 'download', received: 5, total: 10 }); progress.push(desktop.status().progress); onProgress({ phase: 'unpack' }); installed = true; },
  });
  desktop.sync();
  assert.equal(spawned.length, 0, 'not installed yet');
  const job = desktop.setup();
  assert.equal(desktop.setup(), job, 'one setup at a time');
  assert.equal(desktop.status().installing, true);
  await job;
  assert.deepEqual(progress, [{ phase: 'download', received: 5, total: 10 }]);
  assert.equal(desktop.status().installing, false);
  assert.equal(spawned.length, 1, 'set up means float');

  const failing = pet({ find: () => null, install: async () => { throw new Error('offline'); } });
  await failing.desktop.setup();
  assert.equal(failing.desktop.status().error, 'setup_failed');
  assert.equal(failing.spawned.length, 0);
});

test('when GitHub does not answer, the download goes to the mirror that did, without waiting on GitHub again', async () => {
  const { dir, done } = scratch();
  try {
    const file = archiveName(VERSION, 'win32', 'x64'), fetched = [];
    const fetchFn = async url => {
      fetched.push(url);
      if (url.startsWith('https://github.com/')) throw new Error('connect timeout');
      if (url.endsWith('SHASUMS256.txt')) return new Response(`${'a'.repeat(64)} *${file}
`);
      return new Response('gone', { status: 404 });
    };
    await assert.rejects(installElectron({ runtimeDir: join(dir, 'runtime'), platform: 'win32', arch: 'x64', fetchFn }), /connect timeout/, 'the last error is the last source tried');
    const downloads = fetched.filter(url => url.endsWith('.zip'));
    assert.match(downloads[0], /npmmirror.com/, 'the mirror goes first');
    assert.match(downloads[1], /github.com/, 'GitHub is still a last try');
  } finally { done(); }
});

test('RendererBridge aborts an in-flight tick if paused before attaching or mounting', async () => {
  let resolveTargets, attached = 0, mounted = 0;
  const reported = [];
  const bridge = new RendererBridge({ onWindows: count => reported.push(count) });
  bridge.targets = () => new Promise(resolve => { resolveTargets = resolve; });
  bridge.attach = async () => { attached++; return { close() {} }; };
  bridge.mount = async () => { mounted++; };

  const inFlight = bridge.tick();
  bridge.setPaused(true);
  resolveTargets([{ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }]);
  await inFlight;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(attached, 0, 'must not attach once paused');
  assert.equal(mounted, 0, 'must not mount once paused');
  assert.equal(bridge.health.state, 'paused');
  assert.deepEqual(reported, [0]);
});

test('RendererBridge removes a pet whose mount finishes after a pause', async () => {
  const url = 'ws://127.0.0.1:9222/devtools/page/1';
  const commands = [];
  let finishAttach, closed = 0;
  const session = {
    url, contextId: 7, closed: false,
    command: async (method, params) => { commands.push({ method, params }); return {}; },
    close() { this.closed = true; closed++; },
  };
  const bridge = new RendererBridge({});
  bridge.targets = async () => [{ webSocketDebuggerUrl: url }];
  const attaching = new Promise(started => {
    bridge.attach = () => { started(); return new Promise(resolve => { finishAttach = resolve; }); };
  });

  const inFlight = bridge.tick();
  await attaching;
  bridge.setPaused(true);
  finishAttach(session);
  await inFlight;
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(commands.some(({ method, params }) => method === 'Runtime.evaluate' && params.contextId === 7 && params.expression.includes('dispose()')), 'she must be disposed in the page, not just disconnected');
  assert.equal(closed, 1);
  assert.equal(bridge.sessions.size, 0);
  assert.equal(bridge.health.state, 'paused');
});

test('cross-display drag switches only after dwelling in another display and respects cooldown', () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const tracker = createCrossDisplayTracker({ dwellMs: 320, cooldownMs: 500 });

  // Not dragging: never switches.
  assert.equal(tracker.check({ point: { x: 1950, y: 400 }, currentId: 1, displays, now: 0 }), null);
  assert.equal(tracker.check({ point: { x: 1950, y: 400 }, currentId: 1, displays, now: 1000 }), null);

  // Dragging near the edge inside the current display: does not switch (edge docking still works).
  tracker.setDragging(true);
  assert.equal(tracker.check({ point: { x: 1919, y: 400 }, currentId: 1, displays, now: 1100 }), null);

  // Enters display 2, leaves before dwell finishes: timer resets.
  assert.equal(tracker.check({ point: { x: 1940, y: 400 }, currentId: 1, displays, now: 1200 }), null);
  assert.equal(tracker.check({ point: { x: 1940, y: 400 }, currentId: 1, displays, now: 1450 }), null);
  assert.equal(tracker.check({ point: { x: 1900, y: 400 }, currentId: 1, displays, now: 1500 }), null);

  // Re-enters display 2 and dwells for 320ms: switches to display 2.
  assert.equal(tracker.check({ point: { x: 1940, y: 400 }, currentId: 1, displays, now: 1600 }), null);
  assert.equal(tracker.check({ point: { x: 1940, y: 400 }, currentId: 1, displays, now: 1919 }), null);
  assert.equal(tracker.check({ point: { x: 1940, y: 400 }, currentId: 1, displays, now: 1920 })?.id, 2);

  // Cooldown prevents immediately bouncing back to display 1.
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 2000 }), null);
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 2419 }), null);
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 2420 }), null);
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 2740 })?.id, 1);

  // Releasing drag clears pending dwell.
  assert.equal(tracker.check({ point: { x: 1950, y: 400 }, currentId: 1, displays, now: 3300 }), null);
  tracker.setDragging(false);
  assert.equal(tracker.isDragging(), false);
  tracker.setDragging(true);
  assert.equal(tracker.isDragging(), true);
  assert.equal(tracker.check({ point: { x: 1950, y: 400 }, currentId: 1, displays, now: 3650 }), null);
});

test('cross-display drag clears cooldown on release so a fresh drag switches after normal dwell', () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } },
  ];
  const tracker = createCrossDisplayTracker({ dwellMs: 320, cooldownMs: 500 });

  // Switch from display 1 to display 2 at t=1320 (starts 500ms cooldown until t=1820).
  tracker.setDragging(true);
  assert.equal(tracker.check({ point: { x: 1950, y: 400 }, currentId: 1, displays, now: 1000 }), null);
  assert.equal(tracker.check({ point: { x: 1950, y: 400 }, currentId: 1, displays, now: 1320 })?.id, 2);

  // Release and start a brand new drag back toward display 1 during the old cooldown window.
  tracker.setDragging(false);
  tracker.setDragging(true);
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 1370 }), null);
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 1689 }), null);
  assert.equal(tracker.check({ point: { x: 1890, y: 400 }, currentId: 2, displays, now: 1690 })?.id, 1);
});

test('cross-display drag prioritizes the current display when mixed-DPI bounds overlap', () => {
  // Display 1 and Display 2 overlap across x = [1916, 1924).
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1924, height: 1080 } },
    { id: 2, bounds: { x: 1916, y: 0, width: 1920, height: 1080 } },
  ];
  const tracker = createCrossDisplayTracker({ dwellMs: 320, cooldownMs: 500 });
  tracker.setDragging(true);

  // Still inside display 1's bounds at x=1918: never switches to display 2.
  assert.equal(tracker.check({ point: { x: 1918, y: 400 }, currentId: 1, displays, now: 1000 }), null);
  assert.equal(tracker.check({ point: { x: 1918, y: 400 }, currentId: 1, displays, now: 1500 }), null);

  // Moves past display 1 into display 2 only (x=1930): switches after 320ms.
  assert.equal(tracker.check({ point: { x: 1930, y: 400 }, currentId: 1, displays, now: 1600 }), null);
  assert.equal(tracker.check({ point: { x: 1930, y: 400 }, currentId: 1, displays, now: 1920 })?.id, 2);

  // Back in the overlap band while on display 2 (x=1920, after cooldown): stays on display 2 without ping-ponging.
  assert.equal(tracker.check({ point: { x: 1920, y: 400 }, currentId: 2, displays, now: 2600 }), null);
  assert.equal(tracker.check({ point: { x: 1920, y: 400 }, currentId: 2, displays, now: 3100 }), null);
});

test('desktop renderer handles cross-display landing races, late resize, same-pixel settle save, and lost capture', async () => {
  const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  let now = 1000, rafCb = null;
  const sent = [], dragCalls = [], elements = [];

  const makeTarget = () => {
    const map = new Map();
    return {
      listeners: map,
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, []);
        map.get(type).push(fn);
      },
      emit(type, event = {}) {
        for (const fn of [...(map.get(type) || [])]) fn({ preventDefault() {}, stopPropagation() {}, ...event });
      },
    };
  };
  const makeEl = tag => {
    const t = makeTarget();
    const classes = new Set();
    const el = {
      tag, id: '', type: '', textContent: '', value: '', min: '0', max: '100', step: '1', clientWidth: 120, clientHeight: 40,
      offsetWidth: 140, offsetHeight: 48, isConnected: true, children: [],
      style: { cssText: '', setProperty() {}, getPropertyValue: () => '' },
      dataset: {},
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, on) => (on === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : on ? classes.add(c) : classes.delete(c)),
        contains: c => classes.has(c),
      },
      setAttribute() {},
      removeAttribute() {},
      appendChild(child) { el.children.push(child); return child; },
      replaceChildren(...items) { el.children = [...items]; },
      remove() {},
      contains(other) { return other === el || el.children.some(c => c.contains?.(other)); },
      setPointerCapture() {},
      getContext: () => ({ fillStyle: '', clearRect() {}, fillRect() {}, drawImage() {}, getImageData: () => ({ data: [0, 0, 0, 0] }) }),
      addEventListener: t.addEventListener,
      emit: t.emit,
      attachShadow() {
        const sr = makeEl('shadow');
        sr.adoptedStyleSheets = [];
        sr.activeElement = null;
        sr.elementFromPoint = () => null;
        return sr;
      },
    };
    elements.push(el);
    return el;
  };

  let onCursorCb = null, onDisplayCb = null;
  const hagemiDesktop = {
    setInteractive() {},
    setDragging: v => dragCalls.push(v),
    setFocus() {},
    setHidden() {},
    setLabels() {},
    capture: async () => null,
    shortcut: async () => '',
    onCursor: cb => { onCursorCb = cb; },
    onCommand() {},
    onDisplay: cb => { onDisplayCb = cb; },
  };

  const winTarget = makeTarget(), docTarget = makeTarget();
  const docEl = makeEl('html'), bodyEl = makeEl('body');
  const win = {
    innerWidth: 1920, innerHeight: 1040, devicePixelRatio: 1,
    hagemiDesktop,
    addEventListener: winTarget.addEventListener,
    emit: winTarget.emit,
  };
  win.window = win;
  win.top = win;

  const context = {
    window: win,
    navigator: { language: 'en-US' },
    performance: { now: () => now },
    Date: { now: () => Math.round(now) },
    CSSStyleSheet: class { replaceSync() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: '' }),
    document: {
      hidden: false, documentElement: docEl, body: bodyEl,
      getElementById: () => null,
      createElement: makeEl,
      hasFocus: () => false,
      addEventListener: docTarget.addEventListener,
    },
    requestAnimationFrame: cb => { rafCb = cb; return 1; },
    cancelAnimationFrame() {},
    setInterval: () => 1, clearInterval() {},
    setTimeout: () => 1, clearTimeout() {},
    HAGEMI: {
      STAGE: { w: 700, h: 640, cx: 350 }, MARGIN: 40, css: '', rigData: {}, outfits: { winter: {} },
      createRig: () => ({ resize() {}, draw() {}, destroy() {}, buildPose: () => null, freePose() {} }),
      createFx: () => ({ resize() {}, draw() {}, clear() {}, burst() {}, setStash() {}, setClones() {}, setCloneImage() {} }),
    },
    Math, Number, String, Array, Object, Set, Map, Promise, JSON,
  };
  vm.createContext(context);
  for (const file of ['util.js', 'behavior.js', 'pet.js']) {
    vm.runInContext(readFileSync(join(rootDir, 'sidecars', 'pet', 'renderer', file), 'utf8'), context);
  }

  const petInstance = await context.HAGEMI.boot(msg => sent.push(msg), { desktop: true });
  const hit = elements.find(el => el.className === 'hit');
  assert.ok(hit && petInstance);
  const stepFrame = dtMs => { now += dtMs; rafCb(now); };

  // Park and save her at x=98, y=500 on Display 1 (1920x1040).
  stepFrame(20);
  hit.emit('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: petInstance.position.x, clientY: petInstance.position.y, timeStamp: now });
  hit.emit('pointermove', { pointerId: 1, buttons: 1, clientX: 98, clientY: 500, timeStamp: now });
  for (let i = 0; i < 25; i++) stepFrame(20);
  hit.emit('pointerup', { pointerId: 1, clientX: 98, clientY: 500, timeStamp: now });
  for (let i = 0; i < 50; i++) stepFrame(20);
  const savedOnDisplay1 = sent.filter(m => m.type === 'settings' && m.patch?.desktopPosition).at(-1);
  assert.ok(savedOnDisplay1);
  const parkedX = petInstance.position.x;
  assert.ok(Math.abs(parkedX - 98) < 1 && Math.abs(petInstance.position.y - 500) < 1);

  // Start a mouse drag across the right edge toward Display 2 (2560x1400).
  sent.length = 0;
  dragCalls.length = 0;
  hit.emit('pointerdown', { button: 0, pointerId: 2, pointerType: 'mouse', clientX: parkedX, clientY: 500, timeStamp: now });
  hit.emit('pointermove', { pointerId: 2, buttons: 1, clientX: 1900, clientY: 500, timeStamp: now });
  assert.deepEqual(dragCalls, [true]);
  stepFrame(16);

  // Main process switches to Display 2: first check edge clamping (x=10 clamps to mx ~49.2),
  // then land at exact parkedX (98, 500) matching Display 1's savedAt pixel coordinates.
  onDisplayCb(2, { x: 10, y: 500, width: 2560, height: 1400 });
  assert.ok(petInstance.position.x > 45 && petInstance.position.x < 55);
  const preCrossStamp = now - 2;
  onDisplayCb(2, { x: parkedX, y: 500, width: 2560, height: 1400 });
  const landedX = petInstance.position.x;
  assert.ok(Math.abs(landedX - parkedX) < 0.01);

  // 1) A stale queued pointermove from before the window moved (clientX=1958) must be ignored.
  hit.emit('pointermove', { pointerId: 2, buttons: 1, clientX: 1958, clientY: 500, timeStamp: preCrossStamp });
  stepFrame(16);
  assert.ok(petInstance.position.x < 150, `stale pointermove jumped her to ${petInstance.position.x}`);

  // 2) Cursor moves further onto Display 2 via onCursor, then a late window resize arrives mid-drag:
  // resize must not snap her back to the initial landing anchor.
  onCursorCb({ x: 320, y: 500, idleMs: 0 });
  for (let i = 0; i < 8; i++) stepFrame(16);
  const draggedX = petInstance.position.x;
  assert.ok(draggedX > 250);
  win.innerWidth = 2560;
  win.innerHeight = 1400;
  win.emit('resize');
  assert.equal(petInstance.position.x, draggedX, 'late resize during drag must not snap back');

  // 3) Drag back near x=98 (within 20% dock zone and matching Display 1's old pixel savedAt!),
  // release inside the 600ms grace period: she must NOT auto-dock, AND settling must still save
  // the new 2560x1400 normalized desktopPosition because savedAt was invalidated.
  onCursorCb({ x: landedX, y: 500, idleMs: 0 });
  for (let i = 0; i < 12; i++) stepFrame(16);
  win.emit('pointerup', { pointerId: 2, clientX: landedX, clientY: 500, timeStamp: now });
  assert.deepEqual(dragCalls, [true, false]);
  assert.ok(petInstance.position.x > 40, 'grace period suppressed accidental edge docking');
  for (let i = 0; i < 110; i++) stepFrame(20);
  const savedOnDisplay2 = sent.filter(m => m.type === 'settings' && m.patch?.desktopPosition).at(-1);
  assert.ok(savedOnDisplay2, 'invalidated savedAt persisted the new display position');
  assert.equal(savedOnDisplay2.patch.desktopPosition.dock, undefined);
  assert.ok(Math.abs(savedOnDisplay2.patch.desktopPosition.x - petInstance.position.x / 2560) < 0.01);

  // 4) Immediate fresh drag before the old 600ms grace would have expired still docks normally on release.
  onDisplayCb(2, { x: 200, y: 500, width: 2560, height: 1400 });
  stepFrame(16);
  hit.emit('pointerdown', { button: 0, pointerId: 3, pointerType: 'mouse', clientX: 200, clientY: 500, timeStamp: now });
  onCursorCb({ x: 10, y: 500, idleMs: 0 });
  hit.emit('pointermove', { pointerId: 3, buttons: 1, clientX: 10, clientY: 500, timeStamp: now + 200 });
  for (let i = 0; i < 10; i++) stepFrame(16);
  hit.emit('pointerup', { pointerId: 3, clientX: 10, clientY: 500, timeStamp: now });
  assert.equal(petInstance.position.x, 0, 'fresh drag cleared crossing grace and docked to left wall');

  // 5) OS capture loss mid-drag cancels cleanly and tells main process setDragging(false).
  dragCalls.length = 0;
  hit.emit('pointerdown', { button: 0, pointerId: 4, pointerType: 'mouse', clientX: 10, clientY: 500, timeStamp: now });
  hit.emit('pointermove', { pointerId: 4, buttons: 1, clientX: 300, clientY: 500, timeStamp: now });
  assert.deepEqual(dragCalls, [true]);
  hit.emit('lostpointercapture', { pointerId: 4 });
  assert.deepEqual(dragCalls, [true, false], 'lostpointercapture cleared desktop drag state');
  const beforeOrphanCursor = petInstance.position.x;
  onCursorCb({ x: 900, y: 500, idleMs: 0 });
  stepFrame(20);
  assert.ok(Math.abs(petInstance.position.x - beforeOrphanCursor) < 50, 'unpressed cursor no longer drags her');

  // 6) An unpressed mouse pointermove (buttons=0) after silent capture loss also cancels drag,
  // while an unrelated pen hover (different pointerId) does not.
  dragCalls.length = 0;
  hit.emit('pointerdown', { button: 0, pointerId: 5, pointerType: 'mouse', clientX: 200, clientY: 500, timeStamp: now });
  hit.emit('pointermove', { pointerId: 5, buttons: 1, clientX: 260, clientY: 500, timeStamp: now });
  assert.deepEqual(dragCalls, [true]);
  win.emit('pointermove', { pointerId: 99, pointerType: 'pen', buttons: 0, clientX: 300, clientY: 500, timeStamp: now });
  assert.deepEqual(dragCalls, [true], 'unrelated pen hover does not cancel mouse drag');
  win.emit('pointermove', { pointerId: 5, pointerType: 'mouse', buttons: 0, clientX: 300, clientY: 500, timeStamp: now });
  assert.deepEqual(dragCalls, [true, false], 'unpressed mouse pointermove cancels stuck drag');

  petInstance.dispose();
});
