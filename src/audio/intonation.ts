import { ReferenceA4, Temperament } from '../types/analysis';

export const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

/**
 * Pure 5-limit Just Intonation ratios relative to tonic (semitones 0..11)
 * Commonly used by string quartets for pure major thirds (-13.7c), minor thirds (+15.6c),
 * perfect fifths (+2.0c), and perfect fourths (-2.0c).
 */
export const JUST_RATIOS: readonly number[] = [
  1 / 1,      // 0: Unison
  16 / 15,    // 1: Minor 2nd
  9 / 8,      // 2: Major 2nd
  6 / 5,      // 3: Minor 3rd
  5 / 4,      // 4: Major 3rd
  4 / 3,      // 5: Perfect 4th
  45 / 32,    // 6: Augmented 4th
  3 / 2,      // 7: Perfect 5th
  8 / 5,      // 8: Minor 6th
  5 / 3,      // 9: Major 6th
  9 / 5,      // 10: Minor 7th
  15 / 8,     // 11: Major 7th
];

export const JUST_CENT_OFFSETS: readonly number[] = JUST_RATIOS.map(
  (ratio, semitone) => 1200 * Math.log2(ratio) - semitone * 100
);

export function noteNameToPitchClass(root: string): number {
  const clean = root.replace(/\s*(major|minor|maj|min|m)$/i, '').trim();
  const map: Record<string, number> = {
    C: 0, 'B#': 0,
    'C#': 1, Db: 1,
    D: 2,
    'D#': 3, Eb: 3,
    E: 4, Fb: 4,
    F: 5, 'E#': 5,
    'F#': 6, Gb: 6,
    G: 7,
    'G#': 8, Ab: 8,
    A: 9,
    'A#': 10, Bb: 10,
    B: 11, Cb: 11,
  };
  return map[clean] ?? 0;
}

export function midiToEqualFreq(midi: number, a4: ReferenceA4 = 442): number {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Compute target frequency for a MIDI note in either 12-TET or 5-limit Just Intonation
 * anchored to the selected key root (tuned in 12-TET relative to A4).
 */
export function midiToTargetFreq(
  midi: number,
  a4: ReferenceA4 = 442,
  temperament: Temperament = 'equal',
  keyRoot: string = 'C'
): number {
  if (temperament === 'equal') {
    return midiToEqualFreq(midi, a4);
  }
  const rootPc = noteNameToPitchClass(keyRoot);
  const pc = ((midi % 12) + 12) % 12;
  const interval = ((pc - rootPc) % 12 + 12) % 12;
  const rootMidi = midi - interval;
  const rootFreq = midiToEqualFreq(rootMidi, a4);
  return rootFreq * JUST_RATIOS[interval];
}

export function freqToPitchInfo(
  freq: number,
  a4: ReferenceA4 = 442,
  temperament: Temperament = 'equal',
  keyRoot: string = 'C'
): {
  midi: number;
  noteName: string;
  octave: number;
  cents: number;
  targetFreq: number;
} {
  const floatMidi = 69 + 12 * Math.log2(freq / a4);
  const roundedMidi = Math.round(floatMidi);

  // In Just Intonation, check adjacent semitones so cents never artificially exceed ±50c
  let bestMidi = roundedMidi;
  let bestTarget = midiToTargetFreq(roundedMidi, a4, temperament, keyRoot);
  let bestCents = 1200 * Math.log2(freq / bestTarget);

  if (temperament === 'just') {
    for (const cand of [roundedMidi - 1, roundedMidi + 1]) {
      const tFreq = midiToTargetFreq(cand, a4, temperament, keyRoot);
      const c = 1200 * Math.log2(freq / tFreq);
      if (Math.abs(c) < Math.abs(bestCents)) {
        bestMidi = cand;
        bestTarget = tFreq;
        bestCents = c;
      }
    }
  }

  const pc = ((bestMidi % 12) + 12) % 12;
  const octave = Math.floor(bestMidi / 12) - 1;
  // Clamp cents to [-50, 50] so wide Just-Intonation intervals (e.g. 5/3 Maj6 vs 9/5 Min7 = 133c gap)
  // never report misleading >50c deviations when a pitch sits between two semitones.
  const clampedCents = Math.max(-50, Math.min(50, bestCents));
  return {
    midi: bestMidi,
    noteName: `${NOTE_NAMES[pc]}${octave}`,
    octave,
    cents: clampedCents,
    targetFreq: bestTarget,
  };
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatTimePrecise(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.0';
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

/**
 * Krumhansl-Schmuckler major/minor key profiles for automatic key estimation from chroma.
 */
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom > 0 ? num / denom : 0;
}

export function estimateKeyFromChroma(
  chromaAvg: number[],
  scoreFifths?: number,
  scoreMode?: 'major' | 'minor'
): { keyLabel: string; root: string } {
  // When a MusicXML key signature is known, disambiguate between its exact relative Major & Minor
  // (prevents dominant-pedal passages in C Major from misidentifying as G Major!)
  if (scoreFifths !== undefined && Number.isFinite(scoreFifths)) {
    const majPc = ((scoreFifths * 7) % 12 + 12) % 12;
    const minPc = (majPc + 9) % 12;
    if (scoreMode === 'major') {
      return { keyLabel: `${NOTE_NAMES[majPc]} 大調`, root: NOTE_NAMES[majPc] };
    }
    if (scoreMode === 'minor') {
      return { keyLabel: `${NOTE_NAMES[minPc]} 小調`, root: NOTE_NAMES[minPc] };
    }
    const rotMaj = chromaAvg.map((_, i) => chromaAvg[(i + majPc) % 12]);
    const rotMin = chromaAvg.map((_, i) => chromaAvg[(i + minPc) % 12]);
    const majCorr = pearson(rotMaj, MAJOR_PROFILE);
    const minCorr = pearson(rotMin, MINOR_PROFILE);
    if (minCorr > majCorr + 0.08) {
      return { keyLabel: `${NOTE_NAMES[minPc]} 小調`, root: NOTE_NAMES[minPc] };
    }
    return { keyLabel: `${NOTE_NAMES[majPc]} 大調`, root: NOTE_NAMES[majPc] };
  }

  let bestScore = -Infinity;
  let bestKey = 'C 大調';
  let bestRoot = 'C';

  for (let shift = 0; shift < 12; shift++) {
    const rotated = chromaAvg.map((_, i) => chromaAvg[(i + shift) % 12]);
    const majCorr = pearson(rotated, MAJOR_PROFILE);
    if (majCorr > bestScore) {
      bestScore = majCorr;
      bestRoot = NOTE_NAMES[shift];
      bestKey = `${NOTE_NAMES[shift]} 大調`;
    }
    const minCorr = pearson(rotated, MINOR_PROFILE);
    if (minCorr > bestScore) {
      bestScore = minCorr;
      bestRoot = NOTE_NAMES[shift];
      bestKey = `${NOTE_NAMES[shift]} 小調`;
    }
  }
  return { keyLabel: bestKey, root: bestRoot };
}
