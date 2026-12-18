// Tests for ACNH-style Animalese speech settings, bundling, phonetic G2P, DSP synth, WAV encoding, and player.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DEFAULTS, SettingsStore, sanitize } from '../sidecars/pet/lib/settings.mjs';
import { rendererSource } from '../sidecars/pet/lib/renderer-source.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RENDERER = join(ROOT, 'sidecars', 'pet', 'renderer');
const PRESET_NAMES = ['hagemi', 'peppy', 'normal', 'lazy', 'cranky'];

function loadAnimalese() {
  const context = {
    HAGEMI: {},
    Math,
    Float32Array,
    Int16Array,
    Uint8Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.createContext(context);
  for (const file of ['animalese-dict.js', 'animalese.js']) {
    vm.runInContext(readFileSync(join(RENDERER, file), 'utf8'), context, { filename: file });
  }
  return context.HAGEMI;
}

function getSamples(result) {
  if (result instanceof Float32Array) return { samples: result, sampleRate: 24000 };
  assert.ok(result && result.samples instanceof Float32Array, 'synth() should return a Float32Array or { samples: Float32Array, sampleRate }');
  return { samples: result.samples, sampleRate: result.sampleRate || 24000 };
}

function getWavBytes(wav) {
  if (wav instanceof Uint8Array) return wav;
  if (wav instanceof ArrayBuffer) return new Uint8Array(wav);
  if (ArrayBuffer.isView(wav)) return new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.fail('toWav() should return a Uint8Array or ArrayBuffer');
}

function assertCleanAudio(samples, label) {
  assert.ok(samples.length > 0, `${label}: expected non-empty samples`);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    assert.ok(Number.isFinite(s), `${label}: sample[${i}] is not finite (${s})`);
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
  }
  assert.ok(peak > 0.001, `${label}: expected audible signal, got peak=${peak}`);
  assert.ok(peak <= 1.0, `${label}: peak ${peak} exceeds 1.0`);
}

// ---- settings.mjs --------------------------------------------------------------------------

test('settings: animalese defaults are present and frozen', () => {
  assert.deepEqual(DEFAULTS.animalese, {
    enabled: true,
    preset: 'peppy',
    volume: 75,
    speed: 60,
    pitch: 95,
  });
  assert.equal(Object.isFrozen(DEFAULTS.animalese), true);
  assert.deepEqual(sanitize({}).animalese, DEFAULTS.animalese);
});

test('settings: sanitize clamps animalese bounds and validates preset', () => {
  const clamped = sanitize({
    animalese: {
      enabled: false,
      preset: 'unknown-voice',
      volume: 180,
      speed: 20,
      pitch: 250,
    },
  });
  assert.deepEqual(clamped.animalese, {
    enabled: false,
    preset: 'peppy',
    volume: 100,
    speed: 60,
    pitch: 140,
  });

  const low = sanitize({
    animalese: {
      enabled: 'not-a-bool',
      preset: 'cranky',
      volume: -15,
      speed: 200,
      pitch: 10,
    },
  });
  assert.deepEqual(low.animalese, {
    enabled: true,
    preset: 'cranky',
    volume: 0,
    speed: 160,
    pitch: 70,
  });

  for (const preset of PRESET_NAMES) {
    assert.equal(sanitize({ animalese: { preset } }).animalese.preset, preset);
  }
});

test('settings: SettingsStore.patch merges partial animalese updates while preserving siblings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hagemi-animalese-settings-'));
  try {
    const file = join(dir, 'settings.json');
    const store = new SettingsStore(file);
    store.patch({ animalese: { preset: 'peppy', volume: 80 } });
    assert.deepEqual(store.value.animalese, {
      enabled: true,
      preset: 'peppy',
      volume: 80,
      speed: 60,
      pitch: 95,
    });

    store.patch({ animalese: { speed: 125 } });
    assert.deepEqual(store.value.animalese, {
      enabled: true,
      preset: 'peppy',
      volume: 80,
      speed: 125,
      pitch: 95,
    });

    const reloaded = new SettingsStore(file);
    assert.deepEqual(reloaded.value.animalese, store.value.animalese);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- renderer-source.mjs -------------------------------------------------------------------

test('rendererSource bundles animalese-dict.js and animalese.js before pet.js', () => {
  const { source, version } = rendererSource();
  assert.equal(typeof version, 'string');
  assert.equal(version.length, 16);

  const dictSrc = readFileSync(join(RENDERER, 'animalese-dict.js'), 'utf8').trim();
  const synthSrc = readFileSync(join(RENDERER, 'animalese.js'), 'utf8').trim();
  const dictPos = source.indexOf(dictSrc.slice(0, 80));
  const synthPos = source.indexOf(synthSrc.slice(0, 80));
  const bootPos = source.indexOf('HAGEMI.boot = async function boot');

  assert.ok(dictPos >= 0, 'animalese-dict.js should be bundled in rendererSource()');
  assert.ok(synthPos >= 0, 'animalese.js should be bundled in rendererSource()');
  assert.ok(bootPos > dictPos && bootPos > synthPos, 'animalese modules should appear before HAGEMI.boot');
});

// ---- animalese-dict.js ---------------------------------------------------------------------

test('animalese-dict: Chinese Hanzi maps to Pinyin syllables with tones', () => {
  const HAGEMI = loadAnimalese();
  const { parseText, hanziToPinyin } = HAGEMI.animaleseDict;
  assert.deepEqual(Array.from(hanziToPinyin('你')), ['ni', 3]);
  assert.deepEqual(Array.from(hanziToPinyin('好')), ['hao', 3]);

  const phrases = parseText('你好世界');
  const units = phrases.flatMap(phrase => phrase.units);
  assert.equal(units.length, 4);
  assert.deepEqual(Array.from(units, u => u.tone), [3, 3, 4, 4]);
  assert.equal(units[0].initial, 'n');
  assert.equal(units[0].final, 'i');
});

test('animalese-dict: English multi-syllable G2P splits words into syllables', () => {
  const HAGEMI = loadAnimalese();
  const { parseText, englishWordToSyllables } = HAGEMI.animaleseDict;
  const wordSylls = englishWordToSyllables('antigravity');
  assert.ok(wordSylls.length >= 3, `expected multi-syllable split for "antigravity", got ${wordSylls.length}`);

  const units = parseText('antigravity companion').flatMap(phrase => phrase.units);
  assert.ok(units.length >= 5, `expected multi-syllable split for "antigravity companion", got ${units.length}`);
});

test('animalese-dict: Japanese kana produces phonetic syllables', () => {
  const HAGEMI = loadAnimalese();
  const { parseText, kanaToSyllable } = HAGEMI.animaleseDict;
  assert.ok(kanaToSyllable('こ'), 'expected kanaToSyllable("こ") to return a syllable');

  const units = parseText('こんにちはニャー').flatMap(phrase => phrase.units);
  assert.ok(units.length >= 5, `expected kana syllables, got ${units.length}`);
});

test('animalese-dict: digits and punctuation phrasing are handled', () => {
  const HAGEMI = loadAnimalese();
  const { parseText } = HAGEMI.animaleseDict;

  const digitUnits = parseText('2026').flatMap(phrase => phrase.units);
  assert.ok(digitUnits.length >= 4, `expected spoken syllables for digits "2026", got ${digitUnits.length}`);

  const phrases = parseText('你好，世界！真的吗？');
  assert.equal(phrases.length, 3, 'expected 3 punctuated phrases');
  assert.deepEqual(Array.from(phrases, phrase => phrase.end), [',', '!', '?']);
});

// ---- animalese.js --------------------------------------------------------------------------

test('animalese: synth() generates clean audio for ZH, EN, and mixed text', () => {
  const HAGEMI = loadAnimalese();
  const { synth } = HAGEMI.animalese;
  assert.equal(typeof synth, 'function');

  for (const [label, text] of [
    ['zh', '大号猫猫，今天代码写得真棒喵！'],
    ['en', 'Hello big cat, your code looks great today!'],
    ['mixed', '你好 big cat，已经跑了 123 步啦！'],
  ]) {
    const { samples } = getSamples(synth(text, { preset: 'hagemi', volume: 80, speed: 100, pitch: 100 }));
    assertCleanAudio(samples, label);
  }
});

test('animalese: all 5 presets synthesize distinct, valid audio', () => {
  const HAGEMI = loadAnimalese();
  const { synth } = HAGEMI.animalese;
  const signatures = new Set();

  for (const preset of PRESET_NAMES) {
    const { samples } = getSamples(synth('Nya! Hello world!', { preset, volume: 75, speed: 100, pitch: 100 }));
    assertCleanAudio(samples, `preset:${preset}`);
    signatures.add(`${samples.length}:${samples[Math.floor(samples.length / 2)].toFixed(4)}`);
  }
  assert.ok(signatures.size >= 3, 'expected presets to produce distinguishable waveforms');
});

test('animalese: mood modulation produces valid audio and responds to mood', () => {
  const HAGEMI = loadAnimalese();
  const { synth } = HAGEMI.animalese;

  const happy = getSamples(synth('你好世界', { preset: 'hagemi', mood: 'happy', volume: 75 }));
  const sad = getSamples(synth('你好世界', { preset: 'hagemi', mood: 'sad', volume: 75 }));
  assertCleanAudio(happy.samples, 'mood:happy');
  assertCleanAudio(sad.samples, 'mood:sad');

  let diff = happy.samples.length !== sad.samples.length;
  if (!diff) {
    for (let i = 0; i < happy.samples.length; i += 17) {
      if (Math.abs(happy.samples[i] - sad.samples[i]) > 1e-4) { diff = true; break; }
    }
  }
  assert.ok(diff, 'expected happy and sad moods to modulate synthesis');
});

test('animalese: toWav() produces a valid RIFF/WAVE 16-bit mono PCM buffer', () => {
  const HAGEMI = loadAnimalese();
  const { synth, toWav } = HAGEMI.animalese;
  assert.equal(typeof toWav, 'function');

  const { samples, sampleRate } = getSamples(synth('你好喵', { preset: 'hagemi', volume: 70 }));
  const bytes = getWavBytes(toWav(samples, sampleRate));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (offset, len) => String.fromCharCode(...bytes.slice(offset, offset + len));

  assert.equal(str(0, 4), 'RIFF');
  assert.equal(str(8, 4), 'WAVE');
  assert.equal(str(12, 4), 'fmt ');
  assert.equal(view.getUint16(20, true), 1, 'PCM audio format');
  assert.equal(view.getUint16(22, true), 1, 'mono channel');
  assert.equal(view.getUint32(24, true), sampleRate, 'sample rate');
  assert.equal(view.getUint16(34, true), 16, '16-bit depth');
  assert.equal(str(36, 4), 'data');

  const dataBytes = view.getUint32(40, true);
  assert.equal(dataBytes, samples.length * 2, 'data chunk byte length matches PCM16 sample count');
  assert.equal(bytes.byteLength, 44 + dataBytes, 'total WAV byte length matches header + data');
  assert.equal(view.getUint32(4, true), 36 + dataBytes, 'RIFF chunk size matches');
});

test('animalese: createAnimalesePlayer is headless-safe and supports barge-in', () => {
  const HAGEMI = loadAnimalese();
  const { createAnimalesePlayer } = HAGEMI.animalese;
  assert.equal(typeof createAnimalesePlayer, 'function');

  // Headless window with no AudioContext must never throw.
  const headless = createAnimalesePlayer({});
  assert.doesNotThrow(() => {
    headless.unlock();
    headless.speak('Hello headless!', { preset: 'hagemi', volume: 55 });
    headless.stop();
    headless.dispose();
  });

  // Mock Web Audio API to verify playback, barge-in stop, and dispose.
  const sources = [];
  let closed = false;
  class MockAudioContext {
    constructor() {
      this.state = 'suspended';
      this.sampleRate = 24000;
      this.destination = {};
    }
    resume() { this.state = 'running'; return Promise.resolve(); }
    close() { closed = true; this.state = 'closed'; return Promise.resolve(); }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createBuffer(channels, length, rate) {
      const data = new Float32Array(length);
      return { numberOfChannels: channels, length, sampleRate: rate, getChannelData: () => data, copyToChannel: arr => data.set(arr) };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        started: false,
        stopped: false,
        connect() {},
        disconnect() {},
        start() { this.started = true; },
        stop() { this.stopped = true; },
      };
      sources.push(src);
      return src;
    }
  }

  const player = createAnimalesePlayer({ AudioContext: MockAudioContext });
  player.unlock();
  player.speak('First line!', { preset: 'hagemi', volume: 60 });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].started, true);

  // Barge-in: speaking a second line stops the first source.
  player.speak('Second line!', { preset: 'peppy', volume: 60 });
  assert.equal(sources.length, 2);
  assert.equal(sources[0].stopped, true, 'barge-in should stop previous AudioBufferSourceNode');
  assert.equal(sources[1].started, true);

  player.stop();
  assert.equal(sources[1].stopped, true, 'stop() should stop active playback');

  player.dispose();
  assert.equal(closed, true, 'dispose() should close AudioContext');
});
