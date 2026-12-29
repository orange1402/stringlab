/**
 * Synthesizes a 31-second Classical String Quartet excerpt (WAV Blob)
 * matching generateConservatoryDemoMusicXml() note-for-note (16 measures, 4/4, base 120 BPM = 2.0s/bar):
 * - m.1–4 (0.4s–8.4s): Crisp C-major Allegro spiccato theme (steady 120 BPM)
 * - m.5–8 (8.4s–16.4s): Expressive A-minor legato chord passage (upper voice intentionally +22c sharp)
 * - m.9–12 (16.4s–22.8s): Fast running 8th-note scale passage (intentionally rushes from 120 -> 144 BPM & uneven!)
 * - m.13–16 (22.8s–30.8s): Bright C-major recapitulation & final C-major chord
 */

function bowedWave(phase: number, brightness: number): number {
  let s = 0;
  for (let h = 1; h <= 7; h++) {
    const amp = Math.pow(brightness, h - 1) / h;
    s += amp * Math.sin(phase * h);
  }
  return s * 0.62;
}

function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

interface SynthNote {
  start: number;
  dur: number;
  midi: number;
  centsOffset?: number;
  amp: number;
  staccato?: boolean;
  vibrato?: number;
  brightness?: number;
}

export function generateConservatoryDemoWav(): Blob {
  const sampleRate = 44100;
  const notes: SynthNote[] = [];

  // m.1-4 (0.4s - 8.4s): 16 quarter notes at 120 BPM (0.5s each)
  const v1_1 = [76, 72, 76, 72, 79, 77, 76, 74, 76, 72, 79, 81, 79, 77, 76, 74];
  const v2_1 = [67, 64, 67, 64, 71, 69, 67, 65, 67, 64, 71, 72, 71, 69, 67, 65];
  const vc_1 = [48, 48, 52, 52, 55, 55, 50, 55, 48, 48, 55, 53, 55, 50, 52, 55];

  let t = 0.4;
  for (let i = 0; i < 16; i++) {
    const step = 0.5;
    notes.push({ start: t, dur: step * 0.62, midi: v1_1[i], amp: 0.32, staccato: true, brightness: 0.78 });
    notes.push({ start: t + 0.005, dur: step * 0.62, midi: v2_1[i], amp: 0.22, staccato: true, brightness: 0.68 });
    notes.push({ start: t + 0.008, dur: step * 0.72, midi: vc_1[i], amp: 0.25, staccato: true, brightness: 0.56 });
    t += step;
  }

  // m.5-8 (8.4s - 16.4s): 4 whole-note A minor chords (2.0s each) with intentional high-voice sharpness & clash
  const minorChords: [number, number, number][] = [
    [57, 69, 76], // Am
    [53, 69, 77], // F
    [50, 69, 74], // Dm
    [52, 68, 76], // E7
  ];
  for (let c = 0; c < 4; c++) {
    const [vc, v2, v1] = minorChords[c];
    const barDur = 2.0;
    notes.push({ start: t, dur: barDur, midi: vc, amp: 0.22, vibrato: 0.08, brightness: 0.54 });
    notes.push({ start: t, dur: barDur, midi: v2, centsOffset: c % 2 === 1 ? -18 : -8, amp: 0.20, vibrato: 0.1, brightness: 0.62 });
    notes.push({ start: t, dur: barDur, midi: v1, centsOffset: c % 2 === 1 ? 26 : 18, amp: 0.28, vibrato: 0.2, brightness: 0.75 });
    t += barDur;
  }

  // m.9-12: 32 eighth notes — intentionally rushing (0.25s -> 0.18s) & uneven articulation
  const runV1 = [
    72, 74, 76, 77, 79, 81, 83, 84,
    83, 81, 79, 77, 76, 74, 72, 74,
    76, 79, 84, 83, 81, 79, 77, 76,
    74, 76, 77, 79, 81, 79, 77, 74,
  ];
  const runV2 = [64, 64, 67, 67, 65, 65, 64, 64, 67, 67, 69, 69, 65, 65, 67, 67];
  const runVc = [48, 52, 53, 55, 48, 53, 50, 55];

  for (let i = 0; i < 32; i++) {
    const prog = i / 31;
    const jitter = i % 3 === 0 ? 0.028 : -0.014;
    const step = Math.max(0.165, 0.245 - prog * 0.068 + jitter);
    notes.push({
      start: t,
      dur: step * 0.78,
      midi: runV1[i],
      centsOffset: i > 16 ? 12 : 2,
      amp: 0.30 + (i % 4 === 0 ? 0.08 : -0.02),
      staccato: true,
      brightness: 0.82,
    });
    if (i % 2 === 0) {
      notes.push({ start: t + 0.015, dur: step * 1.5, midi: runV2[i / 2], amp: 0.20, staccato: true, brightness: 0.66 });
    }
    if (i % 4 === 0) {
      notes.push({ start: t + 0.01, dur: step * 3.6, midi: runVc[i / 4], amp: 0.24, brightness: 0.56 });
    }
    t += step;
  }

  // m.13-16: Bright C Major recapitulation (12 quarters + 1 final whole note, steady 120 BPM)
  const recapV1 = [76, 72, 76, 79, 84, 83, 81, 79, 76, 74, 76, 74];
  const recapV2 = [64, 60, 64, 67, 72, 71, 69, 67, 64, 62, 64, 62];
  const recapVc = [48, 48, 52, 55, 48, 52, 53, 55, 48, 50, 52, 55];

  for (let i = 0; i < 12; i++) {
    const step = 0.5;
    notes.push({ start: t, dur: step * 0.65, midi: recapV1[i], amp: 0.34, staccato: true, brightness: 0.8 });
    notes.push({ start: t, dur: step * 0.65, midi: recapV2[i], amp: 0.24, staccato: true, brightness: 0.68 });
    notes.push({ start: t, dur: step * 0.72, midi: recapVc[i], amp: 0.26, staccato: true, brightness: 0.58 });
    t += step;
  }

  // Final m.16 whole note C major chord (2.2s)
  notes.push({ start: t, dur: 2.1, midi: 72, amp: 0.38, vibrato: 0.14, brightness: 0.8 });
  notes.push({ start: t, dur: 2.1, midi: 64, amp: 0.27, vibrato: 0.1, brightness: 0.68 });
  notes.push({ start: t, dur: 2.1, midi: 48, amp: 0.30, vibrato: 0.08, brightness: 0.54 });
  t += 2.4;

  const totalSamples = Math.ceil(t * sampleRate);
  const out = new Float32Array(totalSamples);
  const a4 = 442;

  for (const n of notes) {
    const startIdx = Math.max(0, Math.floor(n.start * sampleRate));
    const endIdx = Math.min(totalSamples, Math.floor((n.start + n.dur) * sampleRate));
    const baseFreq = a4 * Math.pow(2, (n.midi - 69 + (n.centsOffset ?? 0) / 100) / 12);
    const attackSec = n.staccato ? 0.014 : 0.085;
    const releaseSec = n.staccato ? 0.045 : 0.15;
    const bright = n.brightness ?? 0.7;
    let phase = 0;

    for (let idx = startIdx; idx < endIdx; idx++) {
      const localT = (idx - startIdx) / sampleRate;
      const remT = (endIdx - idx) / sampleRate;
      let env = 1;
      if (localT < attackSec) env = localT / attackSec;
      else if (remT < releaseSec) env = remT / releaseSec;
      if (!n.staccato) {
        env *= 0.86 + 0.14 * Math.sin((localT / n.dur) * Math.PI);
      }
      const vibFactor = n.vibrato
        ? Math.pow(2, (Math.sin(2 * Math.PI * 5.5 * localT) * n.vibrato * Math.min(1, localT * 3)) / 12)
        : 1;
      phase += (2 * Math.PI * baseFreq * vibFactor) / sampleRate;
      out[idx] += bowedWave(phase, bright) * env * n.amp;
    }
  }

  let maxVal = 0.001;
  for (let i = 0; i < totalSamples; i++) {
    out[i] += (Math.random() * 2 - 1) * 0.0007;
    const abs = Math.abs(out[i]);
    if (abs > maxVal) maxVal = abs;
  }
  const norm = 0.88 / maxVal;
  for (let i = 0; i < totalSamples; i++) {
    out[i] = Math.tanh(out[i] * norm * 1.1) * 0.92;
  }

  return encodeWav(out, sampleRate);
}
