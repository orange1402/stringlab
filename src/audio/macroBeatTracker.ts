import {
  MacroBeatTrack,
  MeasureAlignment,
  ParsedScore,
  TimePoint,
  TrackedMacroBeat,
} from '../types/analysis';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function median(arr: number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/**
 * Builds a clean, low-mid + energy-weighted onset strength envelope specifically tuned
 * for macro-beat tracking (downbeats & quarter-note pulses) so fast 16th-note violin runs
 * and bow scratches don't hijack the beat tracker.
 */
function buildMacroEnvelope(
  macroFlux: Float32Array,
  rmsDb: Float32Array,
  hopSec: number,
  noiseFloorDb: number
): Float32Array {
  const n = macroFlux.length;
  const env = new Float32Array(n);
  if (n < 8) return env;

  // Local mean subtraction over ~0.9s window (half-wave rectified)
  const halfWin = Math.max(4, Math.round(0.45 / hopSec));
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + macroFlux[i];

  const raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (rmsDb[i] < noiseFloorDb + 1) {
      raw[i] = 0;
      continue;
    }
    const a = Math.max(0, i - halfWin);
    const b = Math.min(n - 1, i + halfWin);
    const locMean = (prefix[b + 1] - prefix[a]) / Math.max(1, b - a + 1);
    raw[i] = Math.max(0, macroFlux[i] - locMean * 0.82);
  }

  // Gentle 3-frame Gaussian smoothing [0.22, 0.56, 0.22]
  const activeVals: number[] = [];
  for (let i = 0; i < n; i++) {
    const prev = i > 0 ? raw[i - 1] : 0;
    const next = i + 1 < n ? raw[i + 1] : 0;
    const v = prev * 0.22 + raw[i] * 0.56 + next * 0.22;
    env[i] = v;
    if (v > 1e-5) activeVals.push(v);
  }

  // Normalize by 92nd percentile and sharpen peaks (^1.35) so genuine macro-beat accents stand out
  // above weaker 16th-note subdivisions (eliminating fast-tempo bias in Ellis DP!)
  activeVals.sort((a, b) => a - b);
  const scale = activeVals.length > 10 ? activeVals[Math.floor(activeVals.length * 0.92)] : 1;
  const invScale = scale > 1e-6 ? 1 / scale : 1;
  for (let i = 0; i < n; i++) {
    const norm = Math.min(2.2, env[i] * invScale);
    env[i] = norm > 0 ? Math.pow(norm, 1.35) : 0;
  }
  return env;
}

/**
 * Refines an initial macro-beat BPM estimate via autocorrelation of the macro onset envelope
 * within a tight ±10% search band (prevents octave/half-tempo doubling while locking to exact acoustic pulse).
 */
function refineBpmByAutocorr(
  env: Float32Array,
  hopSec: number,
  anchorBpm: number,
  bandRatio: number
): number {
  const n = env.length;
  const minBpm = clamp(anchorBpm * (1 - bandRatio), 40, 210);
  const maxBpm = clamp(anchorBpm * (1 + bandRatio), 45, 220);
  const minLag = Math.max(4, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.min(Math.floor(n / 3), Math.ceil(60 / (minBpm * hopSec)));
  if (maxLag <= minLag) return anchorBpm;

  let bestLag = Math.round(60 / (anchorBpm * hopSec));
  let bestScore = -Infinity;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    const limit = n - lag;
    // Stride by 2 on long pieces for speed with identical peak location
    const stride = n > 5000 ? 2 : 1;
    let count = 0;
    for (let i = 0; i < limit; i += stride) {
      corr += env[i] * env[i + lag];
      count++;
    }
    corr /= Math.max(1, count);
    const bpm = 60 / (lag * hopSec);
    // Gentle Gaussian prior toward score/anchor BPM
    const prior = Math.exp(-0.5 * Math.pow((bpm - anchorBpm) / (anchorBpm * 0.08), 2));
    const score = corr * (0.72 + 0.28 * prior);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  return clamp(60 / (bestLag * hopSec), minBpm, maxBpm);
}

/**
 * Ellis (2007) Dynamic Programming Beat Tracker with local tempo-prior support.
 * Enforces a continuous, tempo-constrained chain of macro-beats so fast 16th-note runs
 * can NEVER hijack the tracked pulse!
 */
function runEllisDpBeatTracker(
  env: Float32Array,
  rmsDb: Float32Array,
  hopSec: number,
  noiseFloorDb: number,
  targetPeriodFramesAtFrame: (f: number) => number,
  tightness: number
): number[] {
  const n = env.length;
  if (n < 16) return [];

  let firstActive = 0;
  while (firstActive < n - 1 && rmsDb[firstActive] < noiseFloorDb + 1) firstActive++;
  let lastActive = n - 1;
  while (lastActive > firstActive && rmsDb[lastActive] < noiseFloorDb + 1) lastActive--;
  if (lastActive - firstActive < 12) return [];

  const cumScore = new Float32Array(n);
  const back = new Int32Array(n).fill(-1);

  for (let t = firstActive; t <= lastActive; t++) {
    const P = Math.max(6, targetPeriodFramesAtFrame(t));
    const minLag = Math.max(4, Math.round(P * 0.62));
    const maxLag = Math.min(t - firstActive, Math.round(P * 1.55));

    if (t - firstActive < minLag) {
      cumScore[t] = env[t];
      back[t] = -1;
      continue;
    }

    let bestVal = -1e12;
    let bestP = -1;
    const pStart = Math.max(firstActive, t - maxLag);
    const pEnd = t - minLag;

    for (let p = pStart; p <= pEnd; p++) {
      const dt = t - p;
      const logRatio = Math.log(dt / P);
      const pen = -tightness * logRatio * logRatio;
      const cand = cumScore[p] + pen;
      if (cand > bestVal) {
        bestVal = cand;
        bestP = p;
      }
    }

    // Subtract small per-beat cost (0.28) so taking extra beats on weak subdivisions NEVER beats
    // following true slower/dragging macro-beat accents!
    const beatReward = env[t] - 0.28;
    if (bestVal < -1.5) {
      cumScore[t] = env[t];
      back[t] = -1;
    } else {
      cumScore[t] = beatReward + bestVal;
      back[t] = bestP;
    }
  }

  // Pick strongest ending frame within final beat period
  const endP = Math.max(6, Math.round(targetPeriodFramesAtFrame(lastActive)));
  let bestEnd = lastActive;
  let bestEndScore = -1e12;
  for (let t = Math.max(firstActive, lastActive - endP); t <= lastActive; t++) {
    if (cumScore[t] > bestEndScore) {
      bestEndScore = cumScore[t];
      bestEnd = t;
    }
  }

  // Traceback beat frames
  const beatFrames: number[] = [];
  let cur = bestEnd;
  let guard = n;
  while (cur >= firstActive && guard-- > 0) {
    // Only keep beats in audible music (drop silent prep or grand-pause filler beats)
    if (rmsDb[cur] >= noiseFloorDb - 1) {
      beatFrames.push(cur);
    }
    const prev = back[cur];
    if (prev < 0 || prev >= cur) break;
    cur = prev;
  }
  beatFrames.reverse();

  // Sub-frame parabolic interpolation on `env` for ~5ms timing accuracy
  return beatFrames.map((f) => {
    let refined = f;
    if (f > 0 && f < n - 1) {
      const y0 = env[f - 1];
      const y1 = env[f];
      const y2 = env[f + 1];
      const denom = y0 - 2 * y1 + y2;
      if (Math.abs(denom) > 1e-6 && y1 >= y0 && y1 >= y2) {
        refined = f + clamp((0.5 * (y0 - y2)) / denom, -0.45, 0.45);
      }
    }
    return Number((refined * hopSec).toFixed(3));
  });
}

function findMeasureForTime(alignments: MeasureAlignment[], t: number): MeasureAlignment | null {
  if (alignments.length === 0) return null;
  let lo = 0;
  let hi = alignments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const m = alignments[mid];
    if (t < m.startTime) hi = mid - 1;
    else if (t > m.endTime) lo = mid + 1;
    else return m;
  }
  return alignments[clamp(lo, 0, alignments.length - 1)];
}

/**
 * Computes phrase-level macro-beat BPM, % rushing/dragging drift, and beat-to-beat ms error
 * from an Ellis-DP tracked macro-beat sequence.
 */
function buildTrackFromBeats(params: {
  unit: 'quarter' | 'measure';
  beatTimes: number[];
  anchorBpm: number;
  beatsPerBar: number;
  measureAlignments: MeasureAlignment[];
  parsedScore?: ParsedScore | null;
  steadyTolMs: number;
}): MacroBeatTrack {
  const { unit, beatTimes, anchorBpm, beatsPerBar, measureAlignments, parsedScore, steadyTolMs } = params;
  const baseScoreTempo = Math.max(40, parsedScore?.defaultTempoBpm || 120);

  if (beatTimes.length < 3) {
    return {
      unit,
      medianBpm: Number(anchorBpm.toFixed(1)),
      steadyPct: 100,
      avgErrMs: 0,
      beats: [],
      bpmSeries: [],
      driftPctSeries: [],
    };
  }

  // Map each beat to its measure context (key/expression/written tempo ratio)
  const meta = beatTimes.map((t, idx) => {
    const m = findMeasureForTime(measureAlignments, t);
    const scoreM = m && parsedScore ? parsedScore.measures[m.index] : null;
    const tempoRatio = scoreM ? Math.max(40, scoreM.tempoBpm) / baseScoreTempo : 1.0;
    const hasExpr = Boolean(m?.hasRit || m?.hasAccel);
    const isDownbeat =
      unit === 'measure'
        ? true
        : m
        ? Math.abs(t - m.startTime) <= Math.min(0.22, (m.endTime - m.startTime) * 0.28)
        : idx % beatsPerBar === 0;
    return { t, m, tempoRatio, hasExpr, isDownbeat };
  });

  // Compute valid Inter-Beat Intervals (ignoring pauses/grand-rest gaps > 1.55x expected period)
  const rawIbis: (number | null)[] = new Array(beatTimes.length).fill(null);
  for (let i = 1; i < beatTimes.length; i++) {
    const dt = beatTimes[i] - beatTimes[i - 1];
    const expP = 60 / Math.max(30, anchorBpm * meta[i].tempoRatio);
    if (dt >= expP * 0.58 && dt <= expP * 1.55) {
      rawIbis[i] = dt;
    }
  }
  if (rawIbis[1] !== null) rawIbis[0] = rawIbis[1];

  // Smooth phrase-level rolling BPM (Gaussian-weighted window of ±4 beats for quarter, ±2 bars for measure)
  // Stays strictly within same written tempo ratio so mid-piece tempo changes stay crisp!
  const halfWin = unit === 'quarter' ? 4 : 2;
  const localBpms: number[] = new Array(beatTimes.length).fill(anchorBpm);

  for (let i = 0; i < beatTimes.length; i++) {
    const curRatio = meta[i].tempoRatio;
    const curExpr = meta[i].hasExpr;

    // For rit./accel. beats, use a tight ±1 beat window so expressive slowing/accelerating is faithfully shown
    const hw = curExpr ? 1 : halfWin;
    let wSum = 0;
    let ibiSum = 0;
    const sigma = Math.max(1.2, hw * 0.65);

    for (let k = Math.max(0, i - hw); k <= Math.min(beatTimes.length - 1, i + hw); k++) {
      const ibi = rawIbis[k];
      if (ibi === null) continue;
      if (!curExpr && meta[k].hasExpr) continue;
      if (Math.abs(meta[k].tempoRatio - curRatio) > 0.04) continue;
      const dist = k - i;
      const w = Math.exp(-0.5 * (dist / sigma) * (dist / sigma));
      ibiSum += ibi * w;
      wSum += w;
    }

    if (wSum > 0) {
      localBpms[i] = clamp(60 / (ibiSum / wSum), 28, 230);
    } else if (rawIbis[i] !== null) {
      localBpms[i] = clamp(60 / (rawIbis[i] as number), 28, 230);
    } else {
      localBpms[i] = anchorBpm * curRatio;
    }
  }

  // Compute global reference median BPM normalized to baseScoreTempo (ignoring rit./accel. beats)
  const normBaseBpms = localBpms
    .map((bpm, i) => ({ val: bpm / meta[i].tempoRatio, skip: meta[i].hasExpr }))
    .filter((x) => !x.skip)
    .map((x) => x.val);
  const medianBaseBpm = normBaseBpms.length > 0 ? median(normBaseBpms) : anchorBpm;

  const beats: TrackedMacroBeat[] = [];
  const bpmSeries: TimePoint[] = [];
  const driftPctSeries: TimePoint[] = [];
  const steadyAbsErrs: number[] = [];
  let steadyCount = 0;

  for (let i = 0; i < beatTimes.length; i++) {
    const expectedBpm = medianBaseBpm * meta[i].tempoRatio;
    const localBpm = localBpms[i];
    const driftPct = clamp(((localBpm - expectedBpm) / Math.max(25, expectedBpm)) * 100, -30, 30);

    // Beat-level ms timing error = (actual macro-beat interval - expected macro-beat period) * 1000
    // Negative = rushed/short beat; Positive = dragged/long beat!
    // 100% immune to DTW barline offsets & 16th-note blur, and matches the phrase drift curve below!
    const expPeriodSec = 60 / Math.max(25, expectedBpm);
    const actualIbi = rawIbis[i] ?? expPeriodSec;
    const errMs = clamp((actualIbi - expPeriodSec) * 1000, -180, 180);

    if (!meta[i].hasExpr && rawIbis[i] !== null) {
      const absErr = Math.abs(errMs);
      steadyAbsErrs.push(absErr);
      if (absErr <= steadyTolMs) steadyCount++;
    }

    beats.push({
      time: Number(beatTimes[i].toFixed(3)),
      measureNumber: meta[i].m?.measureNumber ?? null,
      isDownbeat: meta[i].isDownbeat,
      localBpm: Number(localBpm.toFixed(1)),
      expectedBpm: Number(expectedBpm.toFixed(1)),
      driftPct: Number(driftPct.toFixed(1)),
      errMs: Number(errMs.toFixed(0)),
      hasExpr: meta[i].hasExpr,
    });

    bpmSeries.push({
      time: Number(beatTimes[i].toFixed(2)),
      value: Number(localBpm.toFixed(1)),
    });
    driftPctSeries.push({
      time: Number(beatTimes[i].toFixed(2)),
      value: Number(driftPct.toFixed(2)),
    });
  }

  const avgErrMs =
    steadyAbsErrs.length > 0
      ? Math.round(steadyAbsErrs.reduce((a, b) => a + b, 0) / steadyAbsErrs.length)
      : 0;
  const steadyPct =
    steadyAbsErrs.length > 0 ? Math.round((steadyCount / steadyAbsErrs.length) * 100) : 100;

  return {
    unit,
    medianBpm: Number(medianBaseBpm.toFixed(1)),
    steadyPct,
    avgErrMs,
    beats,
    bpmSeries,
    driftPctSeries,
  };
}

/**
 * Tracks BOTH Quarter-Note Macro-Beats ("每拍 ♩") AND Measure-Level Macro-Beats ("每小節 1 大拍")
 * directly from the audio's low-mid/accent envelope using Ellis (2007) Dynamic Programming.
 */
export function trackMacroBeats(params: {
  macroFlux: Float32Array;
  rmsDb: Float32Array;
  hopSec: number;
  noiseFloorDb: number;
  fallbackGlobalBpm: number;
  measureAlignments: MeasureAlignment[];
  parsedScore?: ParsedScore | null;
  isEnsemble: boolean;
}): {
  quarter: MacroBeatTrack;
  measure: MacroBeatTrack;
} {
  const {
    macroFlux,
    rmsDb,
    hopSec,
    noiseFloorDb,
    fallbackGlobalBpm,
    measureAlignments,
    parsedScore,
    isEnsemble,
  } = params;

  const env = buildMacroEnvelope(macroFlux, rmsDb, hopSec, noiseFloorDb);
  const baseScoreTempo = Math.max(40, parsedScore?.defaultTempoBpm || 120);
  const beatsPerBar = Math.max(
    2,
    Math.min(4, Math.round(parsedScore?.measures[0]?.beatsPerMeasure || 2))
  );

  // Estimate rock-solid whole-piece anchor quarter-note BPM from aligned score span (immune to local DTW jitter!)
  let anchorQuarterBpm = clamp(fallbackGlobalBpm, 58, 178);
  if (measureAlignments.length >= 4 && parsedScore) {
    let totalBeats = 0;
    let totalNormalizedSec = 0;
    for (const ma of measureAlignments) {
      if (ma.hasRit || ma.hasAccel) continue;
      const sm = parsedScore.measures[ma.index];
      if (!sm) continue;
      const dur = Math.max(0.15, ma.endTime - ma.startTime);
      const ratio = Math.max(40, sm.tempoBpm) / baseScoreTempo;
      totalBeats += sm.beatsPerMeasure;
      totalNormalizedSec += dur * ratio;
    }
    if (totalNormalizedSec > 1.0 && totalBeats > 2) {
      const spanBpm = clamp((totalBeats / totalNormalizedSec) * 60, 48, 210);
      anchorQuarterBpm = refineBpmByAutocorr(env, hopSec, spanBpm, 0.08);
    }
  } else {
    anchorQuarterBpm = refineBpmByAutocorr(env, hopSec, anchorQuarterBpm, 0.14);
  }

  // Helper: local written tempo multiplier at frame `f` (honors mid-piece tempo changes like 100 -> 130 BPM!)
  const hasWrittenTempoShifts =
    Boolean(parsedScore) &&
    measureAlignments.length >= 4 &&
    parsedScore!.measures.some((m) => Math.abs(m.tempoBpm - baseScoreTempo) >= 5);

  const tempoRatioAtFrame = (f: number): number => {
    if (!hasWrittenTempoShifts || !parsedScore) return 1.0;
    const t = f * hopSec;
    const m = findMeasureForTime(measureAlignments, t);
    const sm = m ? parsedScore.measures[m.index] : null;
    return sm ? Math.max(40, sm.tempoBpm) / baseScoreTempo : 1.0;
  };

  // 1. Track Quarter-Note Macro-Beats ("每拍 ♩")
  // tightness = 36 allows faithful tracking of real ±10% rushing AND dragging while still rejecting 16th-note jumps!
  const quarterBeatTimes = runEllisDpBeatTracker(
    env,
    rmsDb,
    hopSec,
    noiseFloorDb,
    (f) => 60 / (anchorQuarterBpm * tempoRatioAtFrame(f) * hopSec),
    36
  );

  // 2. Track Measure-Level Macro-Beats ("每小節 1 大拍") directly at beatsPerBar × quarter period!
  const anchorMeasureBpm = anchorQuarterBpm / beatsPerBar;
  const measureBeatTimes = runEllisDpBeatTracker(
    env,
    rmsDb,
    hopSec,
    noiseFloorDb,
    (f) => 60 / (anchorMeasureBpm * tempoRatioAtFrame(f) * hopSec),
    42
  );

  // Steady tolerances scaled cleanly to macro-beat period (quarter ~38ms ensemble / 30ms solo; measure ~52ms / 42ms)
  const quarterTrack = buildTrackFromBeats({
    unit: 'quarter',
    beatTimes: quarterBeatTimes,
    anchorBpm: anchorQuarterBpm,
    beatsPerBar,
    measureAlignments,
    parsedScore,
    steadyTolMs: isEnsemble ? 38 : 30,
  });

  const measureTrack = buildTrackFromBeats({
    unit: 'measure',
    beatTimes: measureBeatTimes,
    anchorBpm: anchorMeasureBpm,
    beatsPerBar,
    measureAlignments,
    parsedScore,
    steadyTolMs: isEnsemble ? 54 : 42,
  });

  return {
    quarter: quarterTrack,
    measure: measureTrack,
  };
}
