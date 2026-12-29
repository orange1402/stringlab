import {
  AnalysisMode,
  ChromaFrame,
  MeasureAlignment,
  ParsedScore,
  PitchFrame,
} from '../types/analysis';

function normalize12(v: number[]): number[] {
  let s = 0;
  for (let i = 0; i < 12; i++) s += v[i] * v[i];
  const n = Math.sqrt(s);
  if (n < 1e-6) return new Array(12).fill(0);
  return v.map((x) => x / n);
}

function chromaEnergyDistance(
  scoreChroma: number[],
  scoreActive: number,
  audioChroma: number[],
  audioActive: number
): number {
  let dot = 0;
  for (let i = 0; i < 12; i++) dot += scoreChroma[i] * audioChroma[i];
  const chromaDist = 1 - Math.max(0, Math.min(1, dot));
  const activityDist = Math.abs(scoreActive - audioActive);
  // Combine harmonic similarity (78%) + rest/activity contour (22%) to anchor pauses cleanly
  return chromaDist * 0.78 + activityDist * 0.22;
}

/**
 * Aligns a ParsedScore to recorded audio chroma frames using Banded Dynamic Time Warping (DTW)
 * with harmonic chroma + activity contour dual features, automatically trimming leading prep silence.
 */
export function alignScoreToAudio(
  score: ParsedScore,
  chromaFrames: ChromaFrame[],
  pitchSeries: PitchFrame[],
  mode: AnalysisMode
): MeasureAlignment[] {
  if (score.measures.length === 0 || chromaFrames.length < 4) return [];

  // Trim leading/trailing silence or pre-performance speech ("好" / breathing)
  // Find sustained musical activity (at least 4 consecutive frames above threshold)
  const sortedDb = chromaFrames.map((f) => f.rmsDb).sort((a, b) => a - b);
  const p95Db = sortedDb[Math.floor(sortedDb.length * 0.95)] ?? -12;
  const activeThresh = Math.max(-40, p95Db - 24);

  let firstActive = 0;
  for (let i = 0; i < chromaFrames.length - 4; i++) {
    if (
      chromaFrames[i].rmsDb >= activeThresh &&
      chromaFrames[i + 1].rmsDb >= activeThresh &&
      chromaFrames[i + 2].rmsDb >= activeThresh &&
      chromaFrames[i + 3].rmsDb >= activeThresh
    ) {
      firstActive = Math.max(0, i - 1);
      break;
    }
  }

  let lastActive = chromaFrames.length - 1;
  for (let i = chromaFrames.length - 1; i >= firstActive + 3; i--) {
    if (
      chromaFrames[i].rmsDb >= activeThresh &&
      chromaFrames[i - 1].rmsDb >= activeThresh &&
      chromaFrames[i - 2].rmsDb >= activeThresh
    ) {
      lastActive = Math.min(chromaFrames.length - 1, i + 1);
      break;
    }
  }

  const trimmed = chromaFrames.slice(firstActive, Math.max(firstActive + 4, lastActive + 1));
  if (trimmed.length < 4) return [];

  // High-resolution grid for long quartets (up to 760 steps)
  const targetAudioSteps = Math.min(
    trimmed.length,
    Math.max(score.beatChromas.length * 2, 300),
    760
  );
  const audioSteps: { time: number; chroma: number[]; active: number }[] = [];
  const stride = trimmed.length / targetAudioSteps;

  for (let i = 0; i < targetAudioSteps; i++) {
    const s = Math.floor(i * stride);
    const e = Math.min(trimmed.length, Math.max(s + 1, Math.floor((i + 1) * stride)));
    const avgChroma = new Array(12).fill(0);
    let sumT = 0;
    let sumDb = 0;
    for (let j = s; j < e; j++) {
      sumT += trimmed[j].time;
      sumDb += trimmed[j].rmsDb;
      for (let c = 0; c < 12; c++) avgChroma[c] += trimmed[j].chroma[c];
    }
    const meanDb = sumDb / (e - s);
    const active = Math.max(0, Math.min(1, (meanDb - (activeThresh - 6)) / 18));
    audioSteps.push({
      time: sumT / (e - s),
      chroma: normalize12(avgChroma),
      active,
    });
  }

  const scoreSteps = score.beatChromas.map((s) => {
    const energy = s.chroma.reduce((acc, v) => acc + v * v, 0);
    // Uniform vector means rest bar (low activity); peaked vector means active harmony
    const maxBin = Math.max(...s.chroma);
    const active = energy > 1e-4 && maxBin > 0.31 ? 1 : 0.15;
    return { ...s, active };
  });

  const N = scoreSteps.length;
  const M = audioSteps.length;
  if (N < 2 || M < 2) return [];

  // Generous 32% Sakoe-Chiba band to accommodate rubato, pauses, and slight tempo shifts
  const band = Math.max(16, Math.round(Math.max(N, M) * 0.32));
  const INF = 1e9;
  const dp = new Float32Array(N * M).fill(INF);
  const back = new Uint8Array(N * M);

  dp[0] = chromaEnergyDistance(
    scoreSteps[0].chroma,
    scoreSteps[0].active,
    audioSteps[0].chroma,
    audioSteps[0].active
  );

  for (let i = 0; i < N; i++) {
    const centerJ = Math.round((i / (N - 1)) * (M - 1));
    const jMin = Math.max(0, centerJ - band);
    const jMax = Math.min(M - 1, centerJ + band);

    for (let j = jMin; j <= jMax; j++) {
      if (i === 0 && j === 0) continue;
      const cost = chromaEnergyDistance(
        scoreSteps[i].chroma,
        scoreSteps[i].active,
        audioSteps[j].chroma,
        audioSteps[j].active
      );
      let bestPrev = INF;
      let dir = 1;

      if (i > 0 && j > 0) {
        const d = dp[(i - 1) * M + (j - 1)];
        if (d < bestPrev) {
          bestPrev = d;
          dir = 1;
        }
      }
      if (i > 0) {
        const u = dp[(i - 1) * M + j] + 0.05;
        if (u < bestPrev) {
          bestPrev = u;
          dir = 2;
        }
      }
      if (j > 0) {
        const l = dp[i * M + (j - 1)] + 0.05;
        if (l < bestPrev) {
          bestPrev = l;
          dir = 3;
        }
      }

      if (bestPrev < INF) {
        dp[i * M + j] = cost + bestPrev;
        back[i * M + j] = dir;
      }
    }
  }

  const scoreToAudioTime = new Float32Array(N);
  const scoreToAudioCosine = new Float32Array(N);
  let i = N - 1;
  let j = M - 1;

  if (dp[i * M + j] >= INF) {
    const startT = trimmed[0].time;
    const endT = trimmed[trimmed.length - 1].time;
    const span = Math.max(1, endT - startT);
    return score.measures.map((m) => {
      const mStart = startT + (m.startBeat / score.totalBeats) * span;
      const mEnd = startT + (m.endBeat / score.totalBeats) * span;
      const actualBpm = (m.beatsPerMeasure / Math.max(0.2, mEnd - mStart)) * 60;
      return {
        measureNumber: m.measureNumber,
        index: m.index,
        startTime: Number(mStart.toFixed(2)),
        endTime: Number(mEnd.toFixed(2)),
        actualBpm: Number(actualBpm.toFixed(1)),
        expectedBpm: m.tempoBpm,
        tempoDriftPct: Number((((actualBpm - m.tempoBpm) / m.tempoBpm) * 100).toFixed(1)),
        pitchMatchScore: 76,
        hasRit: m.hasRit,
      };
    });
  }

  const timeAccum = new Float64Array(N);
  const cosAccum = new Float64Array(N);
  const counts = new Uint16Array(N);

  while (i >= 0 && j >= 0) {
    timeAccum[i] += audioSteps[j].time;
    let dot = 0;
    for (let c = 0; c < 12; c++) dot += scoreSteps[i].chroma[c] * audioSteps[j].chroma[c];
    cosAccum[i] += Math.max(0, Math.min(1, dot));
    counts[i]++;
    if (i === 0 && j === 0) break;
    const dir = back[i * M + j];
    if (dir === 1) {
      i--;
      j--;
    } else if (dir === 2) {
      i--;
    } else {
      j--;
    }
  }

  for (let k = 0; k < N; k++) {
    scoreToAudioTime[k] = counts[k] > 0 ? timeAccum[k] / counts[k] : audioSteps[0].time;
    scoreToAudioCosine[k] = counts[k] > 0 ? cosAccum[k] / counts[k] : 0.7;
  }

  // Light monotonic smoothing on beat timestamps to avoid jagged measure jumps
  for (let k = 1; k < N - 1; k++) {
    scoreToAudioTime[k] =
      scoreToAudioTime[k - 1] * 0.2 + scoreToAudioTime[k] * 0.6 + scoreToAudioTime[k + 1] * 0.2;
  }

  const beatStep = 0.5;
  const endAudioTime = trimmed[trimmed.length - 1].time;

  const rawMeasures = score.measures.map((m, idx) => {
    const gStart = Math.max(0, Math.min(N - 1, Math.round(m.startBeat / beatStep)));
    const gEnd = Math.max(gStart, Math.min(N - 1, Math.round(m.endBeat / beatStep)));
    const startTime = scoreToAudioTime[gStart];
    const endTime = idx === score.measures.length - 1 ? endAudioTime : scoreToAudioTime[gEnd];

    let cosSum = 0;
    let cosCnt = 0;
    for (let g = gStart; g <= gEnd; g++) {
      cosSum += scoreToAudioCosine[g];
      cosCnt++;
    }
    const avgChromaSim = cosCnt > 0 ? cosSum / cosCnt : 0.75;

    return {
      m,
      startTime,
      endTime: Math.max(startTime + 0.3, endTime),
      avgChromaSim,
    };
  });

  const validBpms = rawMeasures
    .filter((r) => !r.m.hasRit)
    .map((r) => (r.m.beatsPerMeasure / Math.max(0.3, r.endTime - r.startTime)) * 60)
    .sort((a, b) => a - b);
  const medianActualBpm =
    validBpms.length > 0 ? validBpms[Math.floor(validBpms.length / 2)] : score.defaultTempoBpm;

  return rawMeasures.map(({ m, startTime, endTime, avgChromaSim }) => {
    const dur = Math.max(0.3, endTime - startTime);
    const actualBpm = (m.beatsPerMeasure / dur) * 60;
    const tempoDriftPct = ((actualBpm - medianActualBpm) / Math.max(40, medianActualBpm)) * 100;

    let pitchMatchScore = Math.max(35, Math.min(98, Math.round(avgChromaSim * 108)));
    if (mode === 'solo' && m.expectedMidis.length > 0) {
      const segPitch = pitchSeries.filter(
        (p) => p.time >= startTime && p.time <= endTime && p.midi !== null && p.clarity >= 0.84
      );
      if (segPitch.length >= 4) {
        const expectedPcs = new Set(m.expectedMidis.map((md) => ((md % 12) + 12) % 12));
        let hitCount = 0;
        let centsSum = 0;
        for (const pf of segPitch) {
          const pc = (((pf.midi as number) % 12) + 12) % 12;
          if (expectedPcs.has(pc)) {
            hitCount++;
            centsSum += Math.abs(pf.cents ?? 0);
          }
        }
        const noteAccuracy = hitCount / segPitch.length;
        const avgCents = hitCount > 0 ? centsSum / hitCount : 25;
        pitchMatchScore = Math.max(
          30,
          Math.min(99, Math.round(noteAccuracy * 70 + Math.max(0, 30 - avgCents * 1.1)))
        );
      }
    }

    return {
      measureNumber: m.measureNumber,
      index: m.index,
      startTime: Number(startTime.toFixed(2)),
      endTime: Number(endTime.toFixed(2)),
      actualBpm: Number(actualBpm.toFixed(1)),
      expectedBpm: Number(medianActualBpm.toFixed(1)),
      tempoDriftPct: Number(tempoDriftPct.toFixed(1)),
      pitchMatchScore,
      hasRit: m.hasRit,
    };
  });
}

/**
 * Instant 1-click manual calibration: anchors the clicked measure's start to `audioTime`
 * and smoothly scales preceding & following measures so the cursor snaps dead-on!
 */
export function recalibrateAlignmentsAtMeasure(
  alignments: MeasureAlignment[],
  anchorMeasureNumber: number,
  audioTime: number,
  audioDuration: number
): MeasureAlignment[] {
  const idx = alignments.findIndex((a) => a.measureNumber === anchorMeasureNumber);
  if (idx < 0 || alignments.length < 2) return alignments;

  const firstStart = alignments[0].startTime;
  const lastEnd = Math.max(alignments[alignments.length - 1].endTime, audioDuration - 0.1);
  const clampedTime = Math.max(firstStart + 0.1, Math.min(lastEnd - 0.2, audioTime));

  const oldAnchorStart = alignments[idx].startTime;
  const oldBeforeSpan = Math.max(0.2, oldAnchorStart - firstStart);
  const newBeforeSpan = Math.max(0.2, clampedTime - firstStart);
  const oldAfterSpan = Math.max(0.2, lastEnd - oldAnchorStart);
  const newAfterSpan = Math.max(0.2, lastEnd - clampedTime);

  return alignments.map((a, i) => {
    const mapT = (t: number) => {
      if (t <= oldAnchorStart) {
        return firstStart + ((t - firstStart) / oldBeforeSpan) * newBeforeSpan;
      }
      return clampedTime + ((t - oldAnchorStart) / oldAfterSpan) * newAfterSpan;
    };
    const newStart = i === idx ? clampedTime : mapT(a.startTime);
    const newEnd = Math.max(newStart + 0.25, mapT(a.endTime));
    return {
      ...a,
      startTime: Number(newStart.toFixed(2)),
      endTime: Number(newEnd.toFixed(2)),
    };
  });
}
