// Keeps the pieces honest with each other: lines, states, art and landmarks.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { APP_DOCUMENT, isAppWindow, profileDirectory } from '../sidecars/pet/lib/cdp.mjs';
import { REACTIONS } from '../sidecars/pet/lib/director.mjs';
import { fill, LINES, pickLine, resolveLanguage, UI } from '../sidecars/pet/lib/lines.mjs';
import { readArt, rendererSource } from '../sidecars/pet/lib/renderer-source.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ART = join(ROOT, 'sidecars', 'pet', 'art');
const rig = JSON.parse(readFileSync(join(ART, 'rig.json'), 'utf8'));

function loadBehavior(now = () => 0) {
  const context = { HAGEMI: {}, performance: { now }, Math };
  vm.createContext(context);
  for (const file of ['util.js', 'behavior.js']) vm.runInContext(readFileSync(join(ROOT, 'sidecars', 'pet', 'renderer', file), 'utf8'), context);
  return context.HAGEMI;
}

test('both languages have every line and every interface string', () => {
  assert.deepEqual(Object.keys(LINES.zhs).sort(), Object.keys(LINES.en).sort());
  assert.deepEqual(Object.keys(UI.zhs).sort(), Object.keys(UI.en).sort());
  for (const language of ['en', 'zhs']) for (const [key, entry] of Object.entries(LINES[language])) {
    assert.ok(entry.lines.length > 0, key);
    for (const line of entry.lines) assert.ok(line.trim().length > 0, key);
  }
});

test('placeholders match across languages', () => {
  const holes = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  for (const key of Object.keys(LINES.en)) {
    const english = new Set(LINES.en[key].lines.flatMap(holes)), chinese = new Set(LINES.zhs[key].lines.flatMap(holes));
    assert.deepEqual([...chinese].sort(), [...english].sort(), key);
  }
});

test('every reaction that can speak has lines', () => {
  const speakless = new Set(['greet']);
  for (const trigger of Object.keys(REACTIONS)) if (!speakless.has(trigger)) assert.ok(LINES.en[trigger], `no lines for ${trigger}`);
});

test('every reaction plays a state and gesture that exist', () => {
  const HAGEMI = loadBehavior();
  for (const [trigger, { react }] of Object.entries(REACTIONS)) {
    if (!react) continue;
    if (react.state) assert.ok(HAGEMI.STATES[react.state], `${trigger}: unknown state ${react.state}`);
  }
});

test('every state wears a pose that exists, with landmarks', () => {
  const HAGEMI = loadBehavior();
  for (const [name, state] of Object.entries(HAGEMI.STATES)) {
    for (const pose of [].concat(state.pose)) {
      assert.ok(existsSync(join(ART, `${pose}.webp`)), `${name}: no art for ${pose}`);
      assert.ok(rig[pose], `${name}: no landmarks for ${pose}`);
    }
  }
});

test('her lines use no dashes and one name for the user', () => {
  for (const language of ['en', 'zhs']) for (const [key, entry] of Object.entries(LINES[language])) {
    for (const line of entry.lines) {
      assert.doesNotMatch(line, /[—–]/, `${language} ${key}`);
      if (key !== 'idle_ponder') assert.doesNotMatch(line, /人类|[Hh]umans?\b/, `${language} ${key}`);
    }
  }
});

function tailRun() {
  let clock = 0;
  const HAGEMI = loadBehavior(() => clock);
  HAGEMI.STAGE = HAGEMI.STAGE || { cx: 320 };
  const animator = HAGEMI.createAnimator({ burst() {}, setStash() {}, setClones() {} });
  animator.setReducedMotion(true);
  const dt = 1 / 60, still = { vx: 0, vy: 0 };
  // Hours of uptime: the bug this guards against grew with it.
  let t = 20000;
  const step = (motion = still) => { clock += dt * 1000; t += dt; return animator.update(dt, t, motion).P; };
  return { animator, step, dt };
}

test('the eyes lead the head and both ease back when tracking stops', () => {
  for (const fps of [20, 30, 60]) {
    const H = loadBehavior();
    const animator = H.createAnimator({ setStash() {}, setClones() {} });
    const step = gaze => animator.update(1 / fps, 0, { vx: 0, vy: 0, gaze }).P;
    const right = { x: 1, y: -1 };
    const first = step(right);
    assert.ok(first.lookX > 0 && first.lookX < 1);
    assert.ok(first.head > 0 && first.head / 0.052 < first.lookX);
    assert.ok(first.nod < 0);
    for (let i = 1; i < fps; i++) step(right);
    const turn = step({ x: -1, y: 1 });
    assert.ok(turn.head > 0 && turn.lookX < 0.8);
    const release = step();
    assert.ok(release.head > 0 && release.head < turn.head);
    for (let i = 0; i < fps; i++) step();
    assert.ok(Math.abs(step().head) < 0.001);
  }
});

test('a sleeping pet ignores the pointer and typing still draws her eyes down at rest', () => {
  const { animator, step } = tailRun();
  const input = { vx: 0, vy: 0, gaze: { x: 1, y: -1 } };
  animator.setState('sleeping');
  assert.equal(step(input).lookX, 0);
  animator.setState('idle');
  assert.ok(step({ ...input, typing: true }).lookY > 0);
  assert.equal(step(input).head, 0, 'reduced motion suppresses cursor tilt');
});

test('lifted boots alternate, trail the drag and settle after release', () => {
  const { animator, step } = tailRun();
  animator.override('dragged', 1e9);
  const right = { vx: 2400, vy: 0 };
  const reduced = step(right);
  assert.equal(reduced.stepL + reduced.stepR + Math.abs(reduced.legSwing), 0);
  animator.setReducedMotion(false);
  const frames = Array.from({ length: 60 }, () => step(right));
  assert.ok(frames[12].stepL > frames[12].stepR);
  assert.ok(frames[39].stepR > frames[39].stepL);
  assert.ok(frames.every(p => p.legSwing < 0 && p.legSwing >= -14));
  assert.ok(step({ vx: -2400, vy: 0 }).legSwing < 0, 'the feet cannot reverse instantly');
  for (let i = 0; i < 120; i++) step();
  const held = step();
  assert.ok(held.stepL + held.stepR < frames[12].stepL + frames[12].stepR);
  animator.clearOverride('dragged');
  for (let i = 0; i < 60; i++) step();
  const rest = step();
  assert.ok(rest.stepL + rest.stepR + Math.abs(rest.legSwing) < 0.001);
});

test('the tail phase stays smooth through state changes, however long she has been running', () => {
  const { animator, step, dt } = tailRun();
  animator.override('dragged', 1e9);
  for (let i = 0; i < 120; i++) step();
  animator.clearOverride('dragged');
  let last = step().tailPhase;
  for (let i = 0; i < 240; i++) {
    if (i === 60) animator.play('tailSwish');
    const phase = step().tailPhase;
    const moved = Math.abs(((phase - last + 9.4245) % 6.283) - 3.1415);
    assert.ok(moved <= 6.283 * 4 * dt, `frame ${i} jumped ${moved} radians`);
    last = phase;
  }
});

test('the tail settles after a throw and does not twitch while she talks', () => {
  const { animator, step } = tailRun();
  for (let i = 0; i < 30; i++) step({ vx: 2500, vy: 0 });
  for (let i = 0; i < 180; i++) step();
  assert.ok(Math.abs(step().tailSpring) < 0.01, 'settled within three seconds');
  animator.setTalking(true);
  for (let i = 0; i < 300; i++) assert.ok(Math.abs(step().tailSpring) < 0.01, `twitched on frame ${i}`);
});

test('moods map to real states', () => {
  const HAGEMI = loadBehavior();
  for (const [mood, state] of Object.entries(HAGEMI.MOODS)) assert.ok(HAGEMI.STATES[state], `${mood} -> ${state}`);
});

test('landmarks are sane for every pose', () => {
  const poses = readdirSync(ART).filter(f => f.endsWith('.webp')).map(f => f.slice(0, -5));
  assert.equal(poses.length, Object.keys(rig).length);
  for (const pose of poses) {
    const { size, eyes, blink, tail, tailRect } = rig[pose];
    assert.ok(size[0] > 100 && size[1] === 640, `${pose} size`);
    assert.ok(eyes, `${pose} has no eye landmarks`);
    for (const point of [...eyes, ...(tail || [])]) assert.ok(point[0] >= 0 && point[0] <= size[0] && point[1] >= 0 && point[1] <= size[1], `${pose} point ${point}`);
    if (blink) assert.ok(existsSync(join(ART, 'blink', `${pose}.webp`)), `${pose} blink patch`);
    if (tailRect) {
      assert.ok(existsSync(join(ART, 'tail', `${pose}.webp`)), `${pose} tail layer`);
      assert.ok(existsSync(join(ART, 'under', `${pose}.webp`)), `${pose} under layer`);
      assert.ok(existsSync(join(ART, 'cut', `${pose}.webp`)), `${pose} cut mask`);
      assert.ok(tailRect[0] >= 0 && tailRect[1] >= 0 && tailRect[0] + tailRect[2] <= size[0] && tailRect[1] + tailRect[3] <= size[1], `${pose} tail rect`);
    }
  }
});

test('cutting hints stay in the tool and out of the injected script', () => {
  for (const [pose, entry] of Object.entries(rig)) {
    for (const hint of ['tailSeeds', 'notTail', 'tailTop', 'noTail', 'bodyBand', 'hairBand']) assert.equal(entry[hint], undefined, `${pose} ${hint}`);
  }
});

test('nearly every pose has a separate tail, so swishing it leaves the hair alone', () => {
  const withTail = Object.values(rig).filter(entry => entry.tailRect).length;
  assert.ok(withTail >= 45, `only ${withTail} poses have a tail layer`);
});

test('layer files match the rig exactly, with nothing left over', () => {
  const expected = Object.entries(rig).filter(([, entry]) => entry.tailRect).map(([pose]) => `${pose}.webp`).sort();
  for (const layer of ['tail', 'under', 'cut']) assert.deepEqual(readdirSync(join(ART, layer)).sort(), expected, layer);
  for (const [pose, entry] of Object.entries(rig)) {
    const { size, eyes, ahoge, earL, earR } = entry;
    assert.ok(size[0] > 100 && size[1] === 640, `default/${pose} size`);
    assert.ok(eyes, `default/${pose} eyes`);
    const gap = Math.hypot(eyes[1][0] - eyes[0][0], eyes[1][1] - eyes[0][1]);
    assert.ok(eyes[0][0] < eyes[1][0] && gap >= 55, `default/${pose} eye span`);
    assert.ok(ahoge && ahoge[1] < Math.min(eyes[0][1], eyes[1][1]) - 80, `default/${pose} ahoge`);
    assert.ok(earL && ahoge[0] - earL[0] >= gap * 0.45, `default/${pose} earL separation (${earL} vs ${ahoge})`);
    assert.ok(earR && earR[0] - ahoge[0] >= gap * 0.45, `default/${pose} earR separation (${earR} vs ${ahoge})`);
    for (const point of [...eyes, ahoge, earL, earR]) {
      assert.ok(point[0] >= 0 && point[0] <= size[0] && point[1] >= 0 && point[1] <= size[1], `default/${pose} point ${point}`);
    }
  }
});

test('art requests cannot walk out of the art folder', () => {
  assert.ok(readArt('idle'));
  assert.ok(readArt('blink/idle'));
  assert.ok(readArt('tail/idle'));
  assert.ok(readArt('under/idle'));
  assert.ok(readArt('cut/idle'));
  assert.ok(readArt('winter/idle'));
  assert.ok(readArt('winter/blink/idle'));
  assert.ok(readArt('winter/tail/idle'));
  assert.ok(readArt('winter/under/idle'));
  assert.ok(readArt('winter/cut/idle'));
  for (const bad of ['../main', '..\\main', 'blink/../../main', 'tail/../main', 'winter/../idle', 'other/idle', '/etc/passwd', 'IDLE.webp', '', null, 42, `a${'b'.repeat(64)}`]) assert.equal(readArt(bad), null, String(bad));
});

test('winter outfit covers every pose with sane landmarks and layers', () => {
  const WINTER = join(ART, 'winter');
  const winterRig = JSON.parse(readFileSync(join(WINTER, 'rig.json'), 'utf8'));
  const files = readdirSync(WINTER).filter(f => f.endsWith('.webp')).map(f => f.slice(0, -5)).sort();
  const direct = Object.entries(winterRig).filter(([, entry]) => !entry.alias).map(([pose]) => pose).sort();
  assert.deepEqual(files, direct);
  for (const pose of Object.keys(rig)) {
    const entry = winterRig[pose];
    assert.ok(entry, `winter rig missing ${pose}`);
    if (entry.alias) {
      assert.ok(winterRig[entry.alias] && !winterRig[entry.alias].alias, `${pose} alias target ${entry.alias}`);
    }
  }
  assert.ok(rig.surprised?.boots?.length === 3 && rig.surprised.boots[1] < rig.surprised.boots[2], 'default/surprised boots');
  assert.ok(winterRig.surprised?.boots?.length === 3 && winterRig.surprised.boots[1] < winterRig.surprised.boots[2], 'winter/surprised boots');
  for (const pose of direct) {
    const entry = winterRig[pose];
    const { size, eyes, blink, tail, tailRect, ahoge, earL, earR } = entry;
    assert.ok(size[0] > 100 && size[1] === 640, `winter/${pose} size`);
    assert.ok(eyes, `winter/${pose} has no eye landmarks`);
    const gap = Math.hypot(eyes[1][0] - eyes[0][0], eyes[1][1] - eyes[0][1]);
    assert.ok(eyes[0][0] < eyes[1][0] && gap >= 55, `winter/${pose} eye span`);
    assert.ok(ahoge && ahoge[1] < Math.min(eyes[0][1], eyes[1][1]) - 80, `winter/${pose} ahoge`);
    if (pose === 'edge_left') assert.equal(earL, undefined, 'edge_left has no left ear');
    else assert.ok(earL && ahoge[0] - earL[0] >= gap * 0.45, `winter/${pose} earL separation (${earL} vs ${ahoge})`);
    if (pose === 'edge_right') assert.equal(earR, undefined, 'edge_right has no right ear');
    else assert.ok(earR && earR[0] - ahoge[0] >= gap * 0.45, `winter/${pose} earR separation (${earR} vs ${ahoge})`);
    for (const point of [...eyes, ahoge, ...(earL ? [earL] : []), ...(earR ? [earR] : []), ...(tail || [])]) {
      assert.ok(point[0] >= 0 && point[0] <= size[0] && point[1] >= 0 && point[1] <= size[1], `winter/${pose} point ${point}`);
    }
    for (const hint of ['tailSeeds', 'notTail', 'tailTop', 'tailClip', 'noTail', 'bodyBand', 'hairBand']) assert.equal(entry[hint], undefined, `winter/${pose} ${hint}`);
    if (blink) assert.ok(existsSync(join(WINTER, 'blink', `${pose}.webp`)), `winter/${pose} blink patch`);
    if (tailRect) {
      assert.equal(entry.pinSeam, true, `winter/${pose} pinSeam`);
      assert.ok(existsSync(join(WINTER, 'tail', `${pose}.webp`)), `winter/${pose} tail layer`);
      assert.ok(existsSync(join(WINTER, 'under', `${pose}.webp`)), `winter/${pose} under layer`);
      assert.ok(existsSync(join(WINTER, 'cut', `${pose}.webp`)), `winter/${pose} cut mask`);
      assert.ok(tailRect[0] >= 0 && tailRect[1] >= 0 && tailRect[0] + tailRect[2] <= size[0] && tailRect[1] + tailRect[3] <= size[1], `winter/${pose} tail rect`);
    }
  }
  const expected = direct.filter(pose => winterRig[pose].tailRect).map(pose => `${pose}.webp`).sort();
  for (const layer of ['tail', 'under', 'cut']) assert.deepEqual(readdirSync(join(WINTER, layer)).sort(), expected, `winter/${layer}`);
  for (const edge of ['edge_left', 'edge_left_peek', 'edge_right', 'edge_right_peek']) {
    assert.ok(winterRig[edge].blink, `winter/${edge} blink`);
    assert.ok(winterRig[edge].tailRect, `winter/${edge} tail layer`);
  }
});

test('outfit behavior data drives idle vignettes, late-only nap, and sleep pose rotation without leaking across outfits', () => {
  let clock = 0;
  const HAGEMI = loadBehavior(() => clock);
  const { default: defRules, winter: winRules } = HAGEMI.OUTFIT_BEHAVIOR;

  // Data-table assertions: seasonal/winter vignettes never leak into default or daytime low-quota pools.
  assert.equal(defRules.idleVignettes.includes('fest_spring'), false);
  assert.equal(defRules.lateVignettes.includes('greet_night'), false);
  assert.equal(defRules.statePoses.sleeping, undefined);
  assert.equal(winRules.idleVignettes.includes('fest_spring'), true);
  assert.equal(winRules.lowVignettes.includes('greet_night'), false);
  assert.equal(winRules.lateVignettes.includes('greet_night'), true);
  assert.deepEqual([...winRules.statePoses.sleeping], ['sleeping', 'greet_night']);

  HAGEMI.STAGE = HAGEMI.STAGE || { cx: 320 };
  const animator = HAGEMI.createAnimator({ burst() {}, setStash() {}, setClones() {} });
  animator.setReducedMotion(true);
  const step = (dt = 1) => { clock += dt * 1000; return animator.update(dt, clock / 1000, { vx: 0, vy: 0 }); };

  // Advance poseIndex in idle first, then enter sleeping under winter: poseIndex must reset so
  // she always starts on 'sleeping' before rotating to 'greet_night' after the unified 30s swap.
  animator.setMood({ outfit: 'winter' });
  animator.setState('idle');
  for (let i = 0; i < 36; i++) step(1);
  animator.setState('sleeping');
  assert.equal(step(1).poseName, 'sleeping');
  const winterSleepPoses = new Set(['sleeping']);
  for (let i = 0; i < 35; i++) winterSleepPoses.add(step(1).poseName);
  assert.deepEqual([...winterSleepPoses].sort(), ['greet_night', 'sleeping']);

  // Default outfit sleeping stays strictly ['sleeping'].
  animator.setMood({ outfit: 'default' });
  animator.setState('idle');
  step(1);
  animator.setState('sleeping');
  const defaultSleepPoses = new Set();
  for (let i = 0; i < 40; i++) defaultSleepPoses.add(step(1).poseName);
  assert.deepEqual([...defaultSleepPoses], ['sleeping']);
});

test('idle scenes and reactions pause the pose rotation instead of restarting it', () => {
  let clock = 0;
  const HAGEMI = loadBehavior(() => clock);
  const animator = HAGEMI.createAnimator({ burst() {}, setStash() {}, setClones() {} });
  animator.setReducedMotion(true);
  const step = (dt = 1) => { clock += dt * 1000; return animator.update(dt, clock / 1000, { vx: 0, vy: 0 }); };
  const swap = HAGEMI.STATES.idle.swap;

  animator.setState('idle');

  // An idle scene every 25s, shorter than one swap: every idle pose still gets its turn.
  const seen = new Set();
  for (let round = 0; round < 6; round++) {
    for (let i = 0; i < 25; i++) seen.add(step(1).poseName);
    animator.override('hum', 5500);
    for (let i = 0; i < 5; i++) assert.equal(step(1).poseName, 'hum');
  }
  assert.deepEqual([...seen].sort(), ['idle', 'idle-2', 'idle-3']);

  // A reaction mid-pose comes back to the same pose, with the time already spent on it kept.
  animator.setState('thinking');
  step(1);
  animator.setState('idle');
  for (let i = 0; i < swap - 4; i++) assert.equal(step(1).poseName, 'idle');
  animator.override('happy', 2500);
  for (let i = 0; i < 2; i++) assert.equal(step(1).poseName, 'happy');
  for (let i = 0; i < 3; i++) assert.equal(step(1).poseName, 'idle');
  assert.equal(step(1).poseName, 'idle-2');

  // A real change of state still starts the rotation over.
  animator.setState('thinking');
  step(1);
  animator.setState('idle');
  assert.equal(step(1).poseName, 'idle');

  // Winter sleep rotation: a reaction while she is on greet_night brings her back to greet_night.
  animator.setMood({ outfit: 'winter' });
  animator.setState('sleeping');
  let pose;
  for (let i = 0; i < 40 && pose !== 'greet_night'; i++) pose = step(1).poseName;
  assert.equal(pose, 'greet_night');
  animator.override('surprised', 1500);
  assert.equal(step(1).poseName, 'surprised');
  assert.equal(step(1).poseName, 'greet_night');
});

test('curled tail mesh distance stays continuous, seam pins stay near the root, and boot spans come from data', () => {
  class StubCanvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() {
      return {
        drawImage: src => { this._src = src; },
        getImageData: (x, y, w, h) => {
          const data = new Uint8Array(w * h * 4);
          for (let gy = 0; gy < h; gy++) for (let gx = 0; gx < w; gx++) {
            data[(gy * w + gx) * 4 + 3] = this._src?.alphaAt ? this._src.alphaAt((gx + 0.5) * (this._src.width / w), (gy + 0.5) * (this._src.height / h)) : 255;
          }
          return { data };
        },
      };
    }
  }
  const gl = new Proxy({ getContext: () => gl }, { get: (t, k) => t[k] || (() => ({})) });
  const context = { HAGEMI: { MARGIN: 40 }, OffscreenCanvas: StubCanvas, Float32Array, Uint32Array, Uint8Array, Int32Array, Int16Array, Math };
  vm.createContext(context);
  for (const file of ['util.js', 'rig.js']) vm.runInContext(readFileSync(join(ROOT, 'sidecars', 'pet', 'renderer', file), 'utf8'), context);
  const rigInstance = context.HAGEMI.createRig(gl);

  // C-shaped curled tail: root at (10, 20), loops out to x=105 and curls back to tip at (18, 52), close to the root.
  const arc = [];
  for (let s = 0; s <= 40; s++) {
    const a = -Math.PI * 0.55 + (s / 40) * Math.PI * 1.35;
    arc.push([52 + Math.cos(a) * 42, 46 + Math.sin(a) * 32]);
  }
  const tailBmp = {
    width: 120, height: 100,
    alphaAt: (x, y) => (arc.some(([ax, ay]) => Math.hypot(x - ax, y - ay) <= 11) ? 255 : 0),
  };
  const underBmp = { width: 120, height: 100, alphaAt: () => 255 };
  const bodyBmp = { width: 500, height: 640, alphaAt: () => 255 };
  const pose = rigInstance.buildPose('surprised', bodyBmp, null, tailBmp, underBmp, underBmp, {
    size: [500, 640], eyes: [[200, 220], [300, 220]],
    boots: [260, 112, 136], pinSeam: true,
    tail: [[310, 460], [400, 486], [318, 502]],
    tailRect: [300, 440, 120, 100],
  });
  // Adjacent vertices on the tail mesh (6px apart) must never jump across the curl gap.
  for (let i = 0; i < pose.tail.n; i++) for (let j = i + 1; j < pose.tail.n; j++) {
    const d = Math.hypot(pose.tail.rest[i * 2] - pose.tail.rest[j * 2], pose.tail.rest[i * 2 + 1] - pose.tail.rest[j * 2 + 1]);
    if (d <= 6.5) assert.ok(Math.abs(pose.tail.along[i] - pose.tail.along[j]) < 0.15, `tail jump ${pose.tail.along[i]} -> ${pose.tail.along[j]}`);
  }
  // Even when underpaint covers the whole rect, seam pins only hold the root and never the tip.
  assert.ok(pose.tail.pins.length > 0);
  for (const pin of pose.tail.pins) assert.ok(pose.tail.along[pin.i / 2] < 0.46, 'tip vertex must stay unpinned');
  // Data-driven wide boot span gives full weight at outer ribbon x = 260 - 108 = 152, y = 600.
  let outerRibbonChecked = false;
  for (let i = 0; i < pose.n; i++) {
    const x = pose.rest[i * 2], y = pose.rest[i * 2 + 1];
    if (Math.abs(x - 153) <= 5 && y >= 598) { assert.ok(pose.W.legL[i] > 0.99); outerRibbonChecked = true; }
  }
  assert.ok(outerRibbonChecked);
});

test('the renderer source is one valid script', () => {
  const { source, version } = rendererSource();
  assert.doesNotThrow(() => new Function(source));
  assert.equal(version.length, 16);
  assert.ok(source.length < 400 * 1024, 'art travels separately, so the script stays small');
});

test('she only ever enters the app window', () => {
  const socket = 'ws://127.0.0.1:9000/devtools/page/1';
  assert.equal(isAppWindow({ type: 'page', url: 'https://127.0.0.1:5000/', webSocketDebuggerUrl: socket }, 9000), true);
  // The app is a single-page client: every route is still the app.
  assert.equal(isAppWindow({ type: 'page', url: 'https://127.0.0.1:5000/customizations/installed', webSocketDebuggerUrl: socket }, 9000), true);
  assert.equal(isAppWindow({ type: 'page', url: 'https://127.0.0.1:5000/conversation/abc?x=1', webSocketDebuggerUrl: socket }, 9000), true);
  assert.equal(isAppWindow({ type: 'iframe', url: 'https://127.0.0.1:5000/', webSocketDebuggerUrl: socket }, 9000), false);
  assert.equal(isAppWindow({ type: 'page', url: 'https://example.com/', webSocketDebuggerUrl: socket }, 9000), false, 'agent browser tab');
  assert.equal(isAppWindow({ type: 'page', url: 'plugin://x/', webSocketDebuggerUrl: socket }, 9000), false);
  assert.equal(isAppWindow({ type: 'page', url: 'https://127.0.0.1:5000/', webSocketDebuggerUrl: 'ws://10.0.0.1:9000/x' }, 9000), false);
  assert.equal(isAppWindow({ type: 'page', url: 'not a url' }, 9000), false);
});

test('APP_DOCUMENT matches both plain and cache-busted /main.js scripts', () => {
  const check = (hasConfig, srcs) => {
    const querySelector = selector => {
      const parts = selector.split(',').map(s => s.trim());
      return srcs.find(src => parts.some(part => {
        const exact = part.match(/^script\[src="([^"]+)"\]$/);
        if (exact) return src === exact[1];
        const prefix = part.match(/^script\[src\^="([^"]+)"\]$/);
        if (prefix) return src.startsWith(prefix[1]);
        return false;
      })) || null;
    };
    return vm.runInNewContext(APP_DOCUMENT, { window: hasConfig ? { __APP_CONFIG__: {} } : {}, document: { querySelector } });
  };
  assert.equal(check(true, ['/main.js']), true);
  assert.equal(check(true, ['/main.js?v=2247c7df']), true);
  assert.equal(check(true, ['/main.js.map']), false);
  assert.equal(check(true, ['/other.js']), false);
  assert.equal(check(false, ['/main.js?v=2247c7df']), false);
});

test('profile folders per platform', () => {
  assert.match(profileDirectory({ platform: 'win32', env: { APPDATA: 'C:\\A' }, home: 'C:\\H' }), /Antigravity$/);
  assert.match(profileDirectory({ platform: 'darwin', env: {}, home: '/H' }), /Application Support/);
  assert.equal(profileDirectory({ platform: 'linux', env: { HAGEMI_PROFILE_DIR: '/x' }, home: '/H' }), '/x');
});

test('language resolution', () => {
  assert.equal(resolveLanguage('auto', 'zh-CN'), 'zhs');
  assert.equal(resolveLanguage('auto', 'en-US'), 'en');
  assert.equal(resolveLanguage('zhs', 'en-US'), 'zhs');
  assert.equal(resolveLanguage('en', 'zh-CN'), 'en');
});

test('lines fill in and do not repeat back to back', () => {
  assert.equal(fill('{left} left', { left: '5%' }), '5% left');
  assert.equal(fill('{unknown}', {}), '{unknown}');
  const first = pickLine('en', 'turn_done', {}, () => 0), second = pickLine('en', 'turn_done', {}, () => 0);
  assert.notEqual(first.text, second.text);
  assert.equal(pickLine('en', 'no_such_moment'), null);
});
