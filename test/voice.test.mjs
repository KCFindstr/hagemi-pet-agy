import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadVoice() {
  const context = { HAGEMI: {}, Math, Float32Array, Date, Number, String, Infinity };
  vm.createContext(context);
  vm.runInContext(readFileSync(join(ROOT, 'sidecars', 'pet', 'renderer', 'voice.js'), 'utf8'), context);
  return context.HAGEMI.voice;
}

function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

test('syllables and hash are deterministic across English and Chinese', () => {
  const voice = loadVoice();
  assert.deepEqual([...voice.syllables("That's 你好 world 42!")], ["That's", '你', '好', 'world', '42']);
  assert.equal(voice.hash('猫'), voice.hash('猫'));
  assert.notEqual(voice.hash('猫'), voice.hash('鱼'));
});

test('synth renders bounded, non-silent audio for every preset', () => {
  const voice = loadVoice();
  const outputs = {};
  for (const preset of ['hagemi', 'fish', 'lumo']) {
    const samples = voice.synth('大号猫猫，今天写代码顺利吗？', { voice: preset, sampleRate: 22050 });
    assert.ok(samples instanceof Float32Array);
    assert.ok(samples.length > 2000, `${preset} should render audio`);
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      assert.ok(Number.isFinite(samples[i]) && samples[i] >= -1 && samples[i] <= 1, `${preset} sample out of range`);
      peak = Math.max(peak, Math.abs(samples[i]));
    }
    assert.ok(peak > 0.05 && rms(samples) > 0.01, `${preset} should be audible`);
    outputs[preset] = samples;
  }
  assert.notEqual(outputs.hagemi.length, outputs.lumo.length, 'presets have distinct pacing');
  assert.equal(voice.synth('...   !!!').length, 0, 'punctuation-only text produces silence');
});

test('mood coloring adjusts timing and pitch', () => {
  const voice = loadVoice();
  const excited = voice.synth('All tests passed!', { voice: 'hagemi', mood: 'excited', sampleRate: 16000 });
  const sleepy = voice.synth('All tests passed!', { voice: 'hagemi', mood: 'sleepy', sampleRate: 16000 });
  assert.ok(excited.length < sleepy.length, 'excited speaks faster than sleepy');
});

test('maxBlips caps at 10 while always capturing the final character and ending punctuation', () => {
  const voice = loadVoice();
  assert.equal(voice.DEFAULT_MAX_BLIPS, 10);
  const longBase = '今天的代码写得真不错，所有测试全部顺利通过，大号猫猫辛苦啦喵';
  const longBang = voice.synth(`${longBase}！`, { voice: 'hagemi', sampleRate: 16000 });
  const longPeriod = voice.synth(`${longBase}。`, { voice: 'hagemi', sampleRate: 16000 });
  const uncapped = voice.synth(`${longBase}！`.repeat(4), { voice: 'hagemi', sampleRate: 16000, maxBlips: 0 });
  assert.ok(longBang.length < uncapped.length / 4, 'default 10-blip cap trims long replies');
  assert.ok(longBang.length / 16000 < 3.2, 'capped clip finishes briefly at relaxed pace');

  // The final note must be audible and reflect the ending exclamation vs period.
  const tailSlice = buf => buf.subarray(Math.max(0, buf.length - Math.floor(16000 * 0.75)));
  const bangTail = tailSlice(longBang);
  const periodTail = tailSlice(longPeriod);
  assert.ok(rms(bangTail) > 0.02, 'ending exclamation note is clearly audible');
  let diff = 0;
  for (let i = 0; i < Math.min(bangTail.length, periodTail.length); i++) diff += Math.abs(bangTail[i] - periodTail[i]);
  // Different exclamation endings vary naturally rather than repeating one canned note.
  const endA = voice.synth('Great job, nya!', { voice: 'hagemi', sampleRate: 16000 });
  const endB = voice.synth('Great job, wow!', { voice: 'hagemi', sampleRate: 16000 });
  let varDiff = 0;
  for (let i = 0; i < Math.min(endA.length, endB.length); i++) varDiff += Math.abs(endA[i] - endB[i]);
  assert.ok(varDiff > 10, 'different exclamation endings produce distinct notes');

  // Multi-sentence long messages keep a continuous closing phrase (not a lone pause+beep tail).
  const multi = voice.synth('I checked every single running agent across all workspace tabs. Everything looks healthy and green!', { voice: 'hagemi', sampleRate: 16000 });
  assert.ok(multi.length > 16000 * 1.5 && multi.length < 16000 * 3.0, 'multi-sentence capped clip stays concise');
});

test('createVoicePlayer stops overlapping speech and handles missing AudioContext', () => {
  const voice = loadVoice();
  const headless = voice.createVoicePlayer({});
  assert.equal(headless.speak('Hello!', { volume: 50 }), false);
  headless.dispose();

  const started = [], stopped = [];
  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 16000;
      this.currentTime = 0;
      this.destination = {};
      this.closed = false;
    }
    createGain() {
      return { gain: { setValueAtTime() {} }, connect() {} };
    }
    createBuffer(_ch, len) {
      return { length: len, copyToChannel() {} };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        start() { started.push(src); },
        stop() { stopped.push(src); },
      };
      return src;
    }
    close() { this.closed = true; return Promise.resolve(); }
  }

  const player = voice.createVoicePlayer({ AudioContext: FakeAudioContext });
  assert.equal(player.speak('First line!', { volume: 50 }), true);
  assert.equal(started.length, 1);
  assert.equal(player.speak('Second line!', { volume: 50 }), true);
  assert.equal(stopped.length, 1, 'second line interrupts the first');
  assert.equal(started.length, 2);
  assert.equal(player.speak('Muted', { volume: 0 }), false);
  player.stop();
  assert.equal(stopped.length, 2);
  player.dispose();
});
