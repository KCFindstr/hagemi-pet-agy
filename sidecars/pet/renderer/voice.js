// Character speech sound synthesis adapted from bibibobo (https://github.com/hakihakii/bibibobo)
// Copyright (c) 2026 hakihakii (Lumoswitch), MIT License.
// Sawtooth oscillator -> dual bandpass formant filters -> per-character pitch/vowel hash ->
// punctuation intonation (?, !, ...) + Hagemi mood coloring. Zero dependencies.
(() => {
  const TAU = Math.PI * 2;
  const mtof = m => 440 * 2 ** ((m - 69) / 12);

  // Five mouth shapes as pairs of formant frequencies (Hz).
  const VOWELS = [[800, 1200], [400, 2200], [350, 800], [600, 1700], [300, 2600]];

  // Voice presets: MIDI scale, formant multiplier, syllable duration cap, hold ratio,
  // onset chirp (semitones), phrase-end glide (semitones), gain, and default step (s).
  const VOICES = {
    hagemi: { scale: [72, 74, 76, 79, 81, 84], formant: 1.18, maxDur: 0.155, hold: 0.78, chirp: 2.2, fall: 0.5, gain: 0.16, step: 0.175 },
    fish: { scale: [76, 79, 81, 83, 84], formant: 1.25, maxDur: 0.155, hold: 0.8, chirp: 1.5, fall: 0, gain: 0.16, step: 0.17 },
    lumo: { scale: [62, 64, 67, 69], formant: 0.9, maxDur: 0.21, hold: 0.72, chirp: 0, fall: -2, gain: 0.17, step: 0.21 },
  };

  // Subtle mood coloring stacked on top of bibibobo's punctuation rules.
  const MOOD_MOD = {
    happy: { pitch: 1.5, stepMul: 0.96, chirpAdd: 0.6 },
    excited: { pitch: 3, stepMul: 0.91, chirpAdd: 1.0 },
    proud: { pitch: 1, stepMul: 0.98, chirpAdd: 0.4 },
    smug: { pitch: 1, stepMul: 0.98, chirpAdd: 0.4 },
    wink: { pitch: 1.5, stepMul: 0.97, chirpAdd: 0.6 },
    love: { pitch: 1, stepMul: 1.05, chirpAdd: 0.8 },
    surprised: { pitch: 3.5, stepMul: 0.92, chirpAdd: 1.2 },
    shocked: { pitch: 3.5, stepMul: 0.92, chirpAdd: 1.2 },
    angry: { pitch: 1.5, stepMul: 0.9, chirpAdd: -0.6 },
    sad: { pitch: -3, stepMul: 1.18, chirpAdd: -0.8 },
    worried: { pitch: -1.5, stepMul: 1.08, chirpAdd: -0.3 },
    sleepy: { pitch: -3.5, stepMul: 1.25, chirpAdd: -1.0 },
    thinking: { pitch: -0.5, stepMul: 1.1, chirpAdd: 0 },
    embarrassed: { pitch: 2, stepMul: 0.94, chirpAdd: 0.9 },
  };

  const DEFAULT_MAX_BLIPS = 10;

  // Deterministic character hash so the same character always maps to the same blip.
  const hash = s => [...s].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 9973, 7);

  // One blip per CJK/kana character, one blip per English word (keeping contractions whole) or number.
  const syllables = s => String(s || '').match(/[A-Za-z_/.0-9]+(?:'[A-Za-z0-9]+)*|[\u4e00-\u9fff\u3040-\u30ff]/g) ?? [];

  // Anti-aliased sawtooth oscillator (polyBLEP).
  function saw(sampleRate) {
    let ph = 0;
    return f => {
      const dt = f / sampleRate;
      ph += dt;
      if (ph >= 1) ph -= 1;
      let v = 2 * ph - 1;
      if (ph < dt) { const t = ph / dt; v -= t + t - t * t - 1; }
      else if (ph > 1 - dt) { const t = (ph - 1) / dt; v -= t * t + t + t + 1; }
      return v;
    };
  }

  // State-variable filter, bandpass output.
  function bandpass(sampleRate) {
    let lp = 0, bp = 0;
    return (x, fc, q) => {
      const f = 2 * Math.sin((Math.PI * Math.min(fc, sampleRate / 6)) / sampleRate);
      const hp = x - lp - bp / q;
      bp += f * hp;
      lp += f * bp;
      return bp;
    };
  }

  // Renders one syllable blip into `out`.
  function renderBlip(out, sampleRate, t, m, dur, v, glide = 0, vowel = 0, gainScale = 1) {
    const osc = saw(sampleRate), f1 = bandpass(sampleRate), f2 = bandpass(sampleRate);
    const [a, b] = VOWELS[vowel % VOWELS.length];
    const start = Math.floor(t * sampleRate), n = Math.floor(dur * sampleRate);
    const gain = v.gain * gainScale;
    for (let i = 0; i < n && start + i < out.length; i++) {
      const x = i / sampleRate;
      const pitch = mtof(m + glide * (x / dur) + v.chirp * Math.exp(-x * 30)) * (1 + 0.012 * Math.sin(TAU * 6 * x));
      const s = osc(pitch);
      const env = Math.min(1, x * 200) * Math.min(1, (dur - x) * 40);
      out[start + i] += (f1(s, a * v.formant, 4) + 0.7 * f2(s, b * v.formant, 5)) * env * gain;
    }
  }

  // Cap total blips to `limit` while always preserving the actual final character/word
  // and its sentence's ending punctuation as the closing note.
  function capSentences(rawSentences, limit) {
    const totalBlips = rawSentences.reduce((n, s) => n + s.tk.length, 0);
    if (totalBlips <= limit) return rawSentences.map(s => ({ ...s, cut: false }));

    const last = rawSentences[rawSentences.length - 1];
    const finalBlip = last.tk[last.tk.length - 1];
    if (limit <= 1) return [{ text: last.text, tk: [finalBlip], cut: false }];

    const headBudget = limit - 1;
    const out = [];
    let taken = 0;
    for (let i = 0; i < rawSentences.length && taken < headBudget; i++) {
      const s = rawSentences[i];
      const isLast = i === rawSentences.length - 1;
      const avail = isLast ? s.tk.length - 1 : s.tk.length;
      if (avail <= 0) continue;
      const take = Math.min(avail, headBudget - taken);
      const sliced = s.tk.slice(0, take);
      if (isLast) {
        out.push({ text: s.text, tk: [...sliced, finalBlip], cut: false });
        return out;
      }
      out.push({ text: s.text, tk: sliced, cut: take < s.tk.length });
      taken += take;
    }
    out.push({ text: last.text, tk: [finalBlip], cut: false });
    return out;
  }

  /**
   * Synthesize text into mono Float32Array samples (-1..1).
   * Caps passages at `maxBlips` (default 10) at a relaxed speaking cadence while always
   * capturing the final character/word and matching the sentence's ending punctuation.
   */
  function synth(text, opts = {}) {
    const base = typeof opts.voice === 'object' && opts.voice
      ? { ...VOICES.hagemi, ...opts.voice }
      : (VOICES[opts.voice] || VOICES.hagemi);
    const mod = opts.mood && MOOD_MOD[opts.mood] ? MOOD_MOD[opts.mood] : null;
    const v = mod ? {
      ...base,
      chirp: Math.max(-2, base.chirp + mod.chirpAdd),
      step: base.step * mod.stepMul,
    } : base;
    const pitchShift = mod ? mod.pitch : 0;
    const sampleRate = opts.sampleRate ?? 44100;
    const step = opts.step ?? v.step;
    const gap = opts.gap ?? (mod ? 0.26 * mod.stepMul : 0.26);
    const maxBlips = opts.maxBlips === undefined ? DEFAULT_MAX_BLIPS : opts.maxBlips;
    const limit = maxBlips > 0 ? maxBlips : Infinity;

    const rawSentences = (String(text || '').match(/[^？?！!。.，,、；;…\n]+[？?！!。.，,、；;…]*/g) ?? [])
      .map(s => ({ text: s, tk: syllables(s) }))
      .filter(s => s.tk.length);
    if (!rawSentences.length) return new Float32Array(0);

    const sentences = capSentences(rawSentences, limit);
    const total = sentences.reduce((n, s) => n + s.tk.length * step + gap, 0) + 0.4;
    const out = new Float32Array(Math.ceil(total * sampleRate));
    let t = 0.02;
    for (const { text: s, tk, cut } of sentences) {
      const endPunct = (s.match(/[？?！!。.，,、；;…]+$/) || [''])[0];
      const ask = !cut && /[？?]/.test(endPunct);
      const exclaim = !cut && /[！!]/.test(endPunct);
      const shout = /[！!]/.test(s);
      const sad = !cut && /(……|\.\.\.|…)/.test(endPunct);
      for (let i = 0; i < tk.length; i++) {
        const w = tk[i];
        const last = i === tk.length - 1;
        const h = hash(w);
        let m = v.scale[h % v.scale.length] + pitchShift + (shout ? 3 : 0) - (sad ? 3 : 0);
        if (last && exclaim) {
          // Ensure ending exclamation points always land on a bright, unmistakable note.
          const highNote = v.scale[Math.max(0, v.scale.length - 2)];
          m = Math.max(m, highNote + pitchShift + 3);
        }
        const dur = Math.min(step * v.hold, v.maxDur) + (last && (ask || exclaim || sad) ? 0.09 : 0);
        const glide = last && ask ? 5 : last && exclaim ? 2.5 : last && sad ? -4 : last && !cut ? v.fall : 0;
        const gainScale = last && exclaim ? 1.15 : 1;
        renderBlip(out, sampleRate, t + i * step, m, dur, v, glide, h, gainScale);
      }
      t += tk.length * step + gap;
    }
    for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i] * 2.4);
    return out;
  }

  function createVoicePlayer(win = typeof window !== 'undefined' ? window : null) {
    let ctx = null, gainNode = null, active = null, token = 0, disposed = false;

    function ensureContext() {
      if (disposed || !win) return null;
      if (ctx) return ctx;
      const AudioCtx = win.AudioContext || win.webkitAudioContext;
      if (!AudioCtx) return null;
      try {
        ctx = new AudioCtx();
        gainNode = ctx.createGain();
        gainNode.connect(ctx.destination);
      } catch {
        ctx = null;
        gainNode = null;
      }
      return ctx;
    }

    function unlock() {
      if (disposed) return;
      const c = ensureContext();
      if (c && c.state === 'suspended') {
        try { c.resume().catch(() => {}); } catch {}
      }
    }

    function stop() {
      token++;
      if (!active) return;
      const src = active;
      active = null;
      try { src.onended = null; src.stop(); } catch {}
      try { src.disconnect(); } catch {}
    }

    function speak(text, { preset = 'hagemi', mood = null, volume = 50, maxBlips = DEFAULT_MAX_BLIPS } = {}) {
      if (disposed || !text) return false;
      const vol = Math.max(0, Math.min(100, Number(volume) || 0));
      if (vol <= 0) return false;
      const c = ensureContext();
      if (!c || !gainNode) return false;

      stop();
      const myToken = token;
      const requestedAt = Date.now();

      const playNow = () => {
        if (disposed || myToken !== token || !ctx || ctx.state !== 'running') return;
        const rate = ctx.sampleRate || 44100;
        const samples = synth(text, { voice: preset, mood, sampleRate: rate, maxBlips });
        if (!samples.length) return;
        const buf = ctx.createBuffer(1, samples.length, rate);
        buf.copyToChannel(samples, 0);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        // Perceptual taper so 50% feels comfortable rather than blaring.
        gainNode.gain.setValueAtTime((vol / 100) ** 1.35, ctx.currentTime);
        src.connect(gainNode);
        src.onended = () => { if (active === src) active = null; try { src.disconnect(); } catch {} };
        active = src;
        try { src.start(); } catch { if (active === src) active = null; }
      };

      if (c.state === 'running') {
        playNow();
        return true;
      }
      if (c.state === 'suspended') {
        try {
          c.resume().then(() => {
            // Only play if unlocked promptly; never burst out stale clips minutes later.
            if (Date.now() - requestedAt <= 350) playNow();
          }).catch(() => {});
        } catch {}
        return true;
      }
      return false;
    }

    function dispose() {
      disposed = true;
      stop();
      if (ctx) {
        const closing = ctx;
        ctx = null;
        gainNode = null;
        try { closing.close().catch(() => {}); } catch {}
      }
    }

    return { speak, stop, unlock, dispose };
  }

  HAGEMI.voice = { VOWELS, VOICES, MOOD_MOD, DEFAULT_MAX_BLIPS, hash, syllables, synth, createVoicePlayer };
})();
