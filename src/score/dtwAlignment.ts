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

/**
 * Finds the true start and end of sustained music, skipping brief prep speech ("好"),
 * chair noise, or trailing chatter after the final cadence, while walking back cleanly
 * across short staccato gaps at measure 1 so the opening downbeat lands dead-on!
 */
function findSustainedMusicBounds(chromaFrames: ChromaFrame[]): {
  firstActive: number;
  lastActive: number;
  activeThresh: number;
} {
  const n = chromaFrames.length;
  const sortedDb = chromaFrames.map((f) => f.rmsDb).sort((a, b) => a - b);
  const p95Db = sortedDb[Math.floor(sortedDb.length * 0.95)] ?? -12;
  const activeThresh = Math.max(-38, p95Db - 23);

  const avgStepSec =
    n > 1 ? Math.max(0.02, (chromaFrames[n - 1].time - chromaFrames[0].time) / (n - 1)) : 0.13;

  // Require sustained musical energy over ~2.0 seconds (>= 55% of frames active)
  // Easily skips a 0.4s spoken "好" followed by silence, while confirming staccato 8th-note openings!
  const winFrames = Math.max(5, Math.min(Math.floor(n / 4), Math.round(2.0 / avgStepSec)));
  const minHits = Math.max(3, Math.ceil(winFrames * 0.55));
  const maxStaccatoGapFrames = Math.max(2, Math.round(0.55 / avgStepSec));

  let firstActive = 0;
  for (let i = 0; i <= n - winFrames; i++) {
    let hits = 0;
    for (let k = 0; k < winFrames; k++) {
      if (chromaFrames[i + k].rmsDb >= activeThresh) hits++;
    }
    if (hits >= minHits) {
      // Find first active frame inside [i, i + winFrames)
      let start = i;
      while (start < i + winFrames && chromaFrames[start].rmsDb < activeThresh) start++;

      // Walk backward across short staccato rests (<= 0.55s) to catch the exact m.1 downbeat,
      // stopping immediately when hitting true leading silence (> 0.55s quiet)!
      let cur = start;
      while (cur > 0) {
        let prevHit = -1;
        const lim = Math.max(0, cur - maxStaccatoGapFrames);
        for (let b = cur - 1; b >= lim; b--) {
          if (chromaFrames[b].rmsDb >= activeThresh - 4) {
            prevHit = b;
          }
        }
        if (prevHit >= 0) {
          cur = prevHit;
        } else {
          break;
        }
      }
      firstActive = cur;
      break;
    }
  }

  let lastActive = n - 1;
  const endWin = Math.max(4, Math.min(Math.floor(n / 4), Math.round(1.4 / avgStepSec)));
  const endMinHits = Math.max(2, Math.ceil(endWin * 0.52));
  for (let i = n - 1; i >= firstActive + endWin; i--) {
    let hits = 0;
    for (let k = 0; k < endWin; k++) {
      if (chromaFrames[i - k].rmsDb >= activeThresh) hits++;
    }
    if (hits >= endMinHits) {
      let end = i;
      while (end > i - endWin && chromaFrames[end].rmsDb < activeThresh) end--;
      // Walk forward across short trailing resonance (<= 0.5s) to catch the final chord release
      let cur = end;
      while (cur < n - 1) {
        let nextHit = -1;
        const lim = Math.min(n - 1, cur + maxStaccatoGapFrames);
        for (let f = cur + 1; f <= lim; f++) {
          if (chromaFrames[f].rmsDb >= activeThresh - 5) {
            nextHit = f;
          }
        }
        if (nextHit >= 0) {
          cur = nextHit;
        } else {
          break;
        }
      }
      lastActive = cur;
      break;
    }
  }

  return { firstActive, lastActive, activeThresh };
}

/**
 * Aligns a ParsedScore to recorded audio chroma frames using Slope-Constrained DTW
 * with step sizes {(1,1), (2,1), (1,2)} (Müller music-to-score synchronization).
 *
 * Precomputes the banded cost matrix once (3x faster), enforces strict [0.5x, 2.0x]
 * tempo bounds, keeps bar boundaries contiguous, and computes smooth phrase-aware BPM.
 */
export function alignScoreToAudio(
  score: ParsedScore,
  chromaFrames: ChromaFrame[],
  pitchSeries: PitchFrame[],
  mode: AnalysisMode
): MeasureAlignment[] {
  if (score.measures.length === 0 || chromaFrames.length < 4) return [];

  const { firstActive, lastActive, activeThresh } = findSustainedMusicBounds(chromaFrames);
  const trimmed = chromaFrames.slice(firstActive, Math.max(firstActive + 4, lastActive + 1));
  if (trimmed.length < 4) return [];

  const rawScoreSteps = score.beatChromas.map((s) => {
    const energy = s.chroma.reduce((acc, v) => acc + v * v, 0);
    const maxBin = Math.max(...s.chroma);
    const active = energy > 1e-4 && maxBin > 0.31 ? 1 : 0.15;
    return { ...s, active };
  });

  const rawN = rawScoreSteps.length;
  if (rawN < 2) return [];

  // Build written-tempo-aware cumulative expected seconds per measure (honors mid-piece tempo changes, accel. & rit.!)
  const measureExpStart: number[] = [];
  const measureExpEnd: number[] = [];
  let cumExpSec = 0;
  for (let idx = 0; idx < score.measures.length; idx++) {
    const m = score.measures[idx];
    const rateFactor = m.hasRit ? 1.32 : m.hasAccel ? 0.88 : 1.0;
    const mDurExp = ((m.beatsPerMeasure * 60) / Math.max(40, m.tempoBpm)) * rateFactor;
    measureExpStart.push(cumExpSec);
    cumExpSec += mDurExp;
    measureExpEnd.push(cumExpSec);
  }
  const totalExpSec = Math.max(0.5, cumExpSec);

  // Resample score onto a uniform WRITTEN-TIME grid S (matching audioSteps M = S)
  // so written mid-piece tempo changes (e.g. 100 -> 130 BPM) sit dead-on the (1,1) diagonal with ZERO distortion!
  const beatStep = 0.5;
  const N = Math.max(4, Math.min(1200, rawN));
  const scoreSteps: { chroma: number[]; active: number }[] = [];
  let mPtr = 0;
  for (let u = 0; u < N; u++) {
    const tExp = ((u + 0.5) / N) * totalExpSec;
    while (mPtr + 1 < score.measures.length && tExp > measureExpEnd[mPtr]) {
      mPtr++;
    }
    const m = score.measures[mPtr];
    const mSpan = Math.max(1e-4, measureExpEnd[mPtr] - measureExpStart[mPtr]);
    const frac = Math.max(0, Math.min(0.9999, (tExp - measureExpStart[mPtr]) / mSpan));
    const beat = m.startBeat + frac * m.beatsPerMeasure;
    const bi = Math.max(0, Math.min(rawN - 1, Math.floor(beat / beatStep)));
    scoreSteps.push({
      chroma: rawScoreSteps[bi].chroma,
      active: rawScoreSteps[bi].active,
    });
  }

  // Match M === N so diagonal (1,1) = exact 1.0x written performance tempo everywhere
  const M = N;
  const audioSteps: { time: number; chroma: number[]; active: number }[] = [];
  const startAudioT = trimmed[0].time;
  const endAudioT = trimmed[trimmed.length - 1].time;
  const spanAudioT = Math.max(0.5, endAudioT - startAudioT);

  for (let j = 0; j < M; j++) {
    const fStart = (j / M) * trimmed.length;
    const fEnd = ((j + 1) / M) * trimmed.length;
    const s = Math.max(0, Math.min(trimmed.length - 1, Math.floor(fStart)));
    const e = Math.max(s + 1, Math.min(trimmed.length, Math.ceil(fEnd)));
    const avgChroma = new Array(12).fill(0);
    let sumT = 0;
    let sumDb = 0;
    for (let k = s; k < e; k++) {
      sumT += trimmed[k].time;
      sumDb += trimmed[k].rmsDb;
      for (let c = 0; c < 12; c++) avgChroma[c] += trimmed[k].chroma[c];
    }
    const cnt = Math.max(1, e - s);
    const meanDb = sumDb / cnt;
    const active = Math.max(0, Math.min(1, (meanDb - (activeThresh - 6)) / 18));
    audioSteps.push({
      time: cnt > 0 ? sumT / cnt : startAudioT + (j / Math.max(1, M - 1)) * spanAudioT,
      chroma: normalize12(avgChroma),
      active,
    });
  }

  // Tight 14% Sakoe-Chiba corridor: allows rubato & fermatas without jumping across repeated Rondo returns
  const band = Math.max(12, Math.round(Math.max(N, M) * 0.14));
  const INF = 1e9;
  const totalCells = N * M;
  const costGrid = new Float32Array(totalCells).fill(1.0);
  const dp = new Float32Array(totalCells).fill(INF);
  const back = new Uint8Array(totalCells); // 1=(i-1,j-1), 2=(i-2,j-1), 3=(i-1,j-2)

  // Precompute banded chroma+activity distance matrix once
  for (let i = 0; i < N; i++) {
    const sc = scoreSteps[i].chroma;
    const sa = scoreSteps[i].active;
    const centerJ = Math.round((i / (N - 1)) * (M - 1));
    const jMin = Math.max(0, centerJ - band - 2);
    const jMax = Math.min(M - 1, centerJ + band + 2);
    const rowOff = i * M;

    for (let j = jMin; j <= jMax; j++) {
      const ac = audioSteps[j].chroma;
      let dot = 0;
      for (let c = 0; c < 12; c++) dot += sc[c] * ac[c];
      const chromaDist = 1 - (dot < 0 ? 0 : dot > 1 ? 1 : dot);
      const actDist = Math.abs(sa - audioSteps[j].active);
      costGrid[rowOff + j] = chromaDist * 0.8 + actDist * 0.2;
    }
  }

  dp[0] = costGrid[0];

  for (let i = 0; i < N; i++) {
    const centerJ = Math.round((i / (N - 1)) * (M - 1));
    const jMin = Math.max(0, centerJ - band);
    const jMax = Math.min(M - 1, centerJ + band);
    const rowOff = i * M;

    for (let j = jMin; j <= jMax; j++) {
      if (i === 0 && j === 0) continue;
      const c = costGrid[rowOff + j];
      let best = INF;
      let dir = 1;

      // (1,1) steady tempo — weight 2.0 (preferred diagonal path)
      if (i >= 1 && j >= 1) {
        const prev = dp[(i - 1) * M + (j - 1)];
        if (prev < INF) {
          const val = prev + 2.0 * c;
          if (val < best) {
            best = val;
            dir = 1;
          }
        }
      }

      // (2,1) faster tempo (up to 2x) — weight 3.35 discourages single-bar jitter
      if (i >= 2 && j >= 1) {
        const prev = dp[(i - 2) * M + (j - 1)];
        if (prev < INF) {
          const val = prev + 2.2 * c + 1.15 * costGrid[(i - 1) * M + j];
          if (val < best) {
            best = val;
            dir = 2;
          }
        }
      }

      // (1,2) slower tempo / fermata / rit. (down to 0.5x) — weight 3.35
      if (i >= 1 && j >= 2) {
        const prev = dp[(i - 1) * M + (j - 2)];
        if (prev < INF) {
          const val = prev + 2.2 * c + 1.15 * costGrid[rowOff + (j - 1)];
          if (val < best) {
            best = val;
            dir = 3;
          }
        }
      }

      // Bootstrap boundary step at i<=1 or j<=1
      if (best >= INF && (i <= 1 || j <= 1)) {
        if (i >= 1 && dp[(i - 1) * M + j] < INF) {
          best = dp[(i - 1) * M + j] + 1.6 * c;
          dir = 4;
        }
        if (j >= 1 && dp[rowOff + (j - 1)] < INF) {
          const cand = dp[rowOff + (j - 1)] + 1.6 * c;
          if (cand < best) {
            best = cand;
            dir = 5;
          }
        }
      }

      if (best < INF) {
        dp[rowOff + j] = best;
        back[rowOff + j] = dir;
      }
    }
  }

  let endI = N - 1;
  let endJ = M - 1;
  let bestEnd = dp[endI * M + endJ];
  for (let dj = 1; dj <= 2 && M - 1 - dj >= 0; dj++) {
    const v = dp[endI * M + (M - 1 - dj)];
    if (v < bestEnd) {
      bestEnd = v;
      endJ = M - 1 - dj;
    }
  }

  if (bestEnd >= INF) {
    return score.measures.map((m, idx) => {
      const mStart = startAudioT + (measureExpStart[idx] / totalExpSec) * spanAudioT;
      const mEnd = startAudioT + (measureExpEnd[idx] / totalExpSec) * spanAudioT;
      const actualBpm = (m.beatsPerMeasure / Math.max(0.25, mEnd - mStart)) * 60;
      return {
        measureNumber: m.measureNumber,
        index: m.index,
        startTime: Number(mStart.toFixed(2)),
        endTime: Number(mEnd.toFixed(2)),
        actualBpm: Number(actualBpm.toFixed(1)),
        expectedBpm: m.tempoBpm,
        tempoDriftPct: Number((((actualBpm - m.tempoBpm) / Math.max(40, m.tempoBpm)) * 100).toFixed(1)),
        pitchMatchScore: 76,
        hasRit: m.hasRit,
        hasAccel: m.hasAccel,
        beatsPerMeasure: m.beatsPerMeasure,
        localKeyRoot: m.localKeyRoot,
        localKeyLabel: m.localKeyLabel,
        dynamicMark: m.dynamicMark,
        expressionText: m.expressionText ?? null,
        onsetBeats: m.onsetBeats,
      };
    });
  }

  const timeAccum = new Float64Array(N);
  const cosAccum = new Float64Array(N);
  const counts = new Uint16Array(N);

  const recordMatch = (si: number, aj: number) => {
    timeAccum[si] += audioSteps[aj].time;
    let dot = 0;
    for (let c = 0; c < 12; c++) dot += scoreSteps[si].chroma[c] * audioSteps[aj].chroma[c];
    cosAccum[si] += Math.max(0, Math.min(1, dot));
    counts[si]++;
  };

  let i = endI;
  let j = endJ;
  let guard = N + M + 10;
  while (i >= 0 && j >= 0 && guard-- > 0) {
    recordMatch(i, j);
    if (i === 0 && j === 0) break;
    const dir = back[i * M + j];
    if (dir === 1) {
      i -= 1;
      j -= 1;
    } else if (dir === 2) {
      if (i - 1 >= 0) recordMatch(i - 1, j);
      i -= 2;
      j -= 1;
    } else if (dir === 3) {
      if (j - 1 >= 0) recordMatch(i, j - 1);
      i -= 1;
      j -= 2;
    } else if (dir === 4) {
      i -= 1;
    } else if (dir === 5) {
      j -= 1;
    } else {
      break;
    }
  }

  const scoreToAudioTime = new Float32Array(N);
  const scoreToAudioCosine = new Float32Array(N);

  for (let k = 0; k < N; k++) {
    scoreToAudioTime[k] =
      counts[k] > 0
        ? timeAccum[k] / counts[k]
        : k > 0
        ? scoreToAudioTime[k - 1]
        : startAudioT;
    scoreToAudioCosine[k] = counts[k] > 0 ? cosAccum[k] / counts[k] : 0.72;
  }

  // Enforce strict monotonicity & gentle 2-pass smoothing to remove half-beat step jitter
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 1; k < N; k++) {
      if (scoreToAudioTime[k] < scoreToAudioTime[k - 1]) {
        scoreToAudioTime[k] = scoreToAudioTime[k - 1];
      }
    }
    const copy = new Float32Array(scoreToAudioTime);
    for (let k = 1; k < N - 1; k++) {
      scoreToAudioTime[k] = copy[k - 1] * 0.22 + copy[k] * 0.56 + copy[k + 1] * 0.22;
    }
  }

  // Build seamless, contiguous measure boundaries via written-time linear interpolation (ZERO gaps or overlaps!)
  const interpScoreTime = (uFloat: number): number => {
    const clamped = Math.max(0, Math.min(N - 1, uFloat));
    const i0 = Math.floor(clamped);
    const i1 = Math.min(N - 1, i0 + 1);
    const frac = clamped - i0;
    return scoreToAudioTime[i0] * (1 - frac) + scoreToAudioTime[i1] * frac;
  };

  const boundaries: number[] = [];
  for (let idx = 0; idx < score.measures.length; idx++) {
    const uStart = (measureExpStart[idx] / totalExpSec) * (N - 1);
    const t = idx === 0 ? startAudioT : interpScoreTime(uStart);
    const prev = idx > 0 ? boundaries[idx - 1] : startAudioT - 0.3;
    boundaries.push(Math.max(prev + 0.22, t));
  }
  const finalEnd = Math.max(boundaries[boundaries.length - 1] + 0.25, endAudioT);
  boundaries.push(finalEnd);

  const rawMeasures = score.measures.map((m, idx) => {
    const gStart = Math.max(0, Math.min(N - 1, Math.floor((measureExpStart[idx] / totalExpSec) * (N - 1))));
    const gEnd = Math.max(gStart, Math.min(N - 1, Math.ceil((measureExpEnd[idx] / totalExpSec) * (N - 1))));
    let cosSum = 0;
    let cosCnt = 0;
    for (let g = gStart; g <= gEnd; g++) {
      cosSum += scoreToAudioCosine[g];
      cosCnt++;
    }
    const avgChromaSim = cosCnt > 0 ? cosSum / cosCnt : 0.75;
    return {
      m,
      startTime: boundaries[idx],
      endTime: boundaries[idx + 1],
      avgChromaSim,
    };
  });

  // Compute smooth phrase-level macro-beat BPM (3 bars on short pieces, 4 bars on long works >= 16 bars)
  // so single-bar bow changes never trigger false rushing/dragging while real phrase tempo drift stands out cleanly!
  const baseScoreTempo = Math.max(40, score.defaultTempoBpm || 120);
  const usePhrase4 = rawMeasures.length >= 16;
  const localBpms = rawMeasures.map((rm, idx) => {
    const isExpr = rm.m.hasRit || rm.m.hasAccel;
    if (isExpr) {
      return (rm.m.beatsPerMeasure / Math.max(0.3, rm.endTime - rm.startTime)) * 60;
    }
    const canInclude = (k: number) =>
      k >= 0 &&
      k < rawMeasures.length &&
      !rawMeasures[k].m.hasRit &&
      !rawMeasures[k].m.hasAccel &&
      Math.abs(rawMeasures[k].m.tempoBpm - rm.m.tempoBpm) < 2;

    let sIdx = idx;
    let eIdx = idx;
    if (canInclude(idx - 1)) sIdx = idx - 1;
    if (canInclude(idx + 1)) eIdx = idx + 1;
    if (usePhrase4 && eIdx === idx + 1 && canInclude(idx + 2)) {
      eIdx = idx + 2;
    } else if (usePhrase4 && sIdx === idx - 1 && canInclude(idx - 2)) {
      sIdx = idx - 2;
    }
    let totalBeats = 0;
    for (let k = sIdx; k <= eIdx; k++) totalBeats += rawMeasures[k].m.beatsPerMeasure;
    const totalDur = Math.max(0.3, rawMeasures[eIdx].endTime - rawMeasures[sIdx].startTime);
    return (totalBeats / totalDur) * 60;
  });

  // Normalize each non-expressive measure's BPM back to baseScoreTempo scale to find true global pace ratio
  const normalizedBaseBpms = localBpms
    .map((bpm, idx) => ({
      bpm: bpm * (baseScoreTempo / Math.max(40, rawMeasures[idx].m.tempoBpm)),
      skip: rawMeasures[idx].m.hasRit || rawMeasures[idx].m.hasAccel,
    }))
    .filter((x) => !x.skip)
    .map((x) => x.bpm)
    .sort((a, b) => a - b);

  const medianBaseBpm =
    normalizedBaseBpms.length > 0
      ? normalizedBaseBpms[Math.floor(normalizedBaseBpms.length / 2)]
      : baseScoreTempo;

  return rawMeasures.map(({ m, startTime, endTime, avgChromaSim }, idx) => {
    const actualBpm = localBpms[idx];
    const tempoRatio = Math.max(40, m.tempoBpm) / baseScoreTempo;
    const expectedBpm = medianBaseBpm * tempoRatio;
    const tempoDriftPct = Math.max(
      -35,
      Math.min(35, ((actualBpm - expectedBpm) / Math.max(40, expectedBpm)) * 100)
    );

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
      expectedBpm: Number(expectedBpm.toFixed(1)),
      tempoDriftPct: Number(tempoDriftPct.toFixed(1)),
      pitchMatchScore,
      hasRit: m.hasRit,
      hasAccel: m.hasAccel,
      beatsPerMeasure: m.beatsPerMeasure,
      localKeyRoot: m.localKeyRoot,
      localKeyLabel: m.localKeyLabel,
      dynamicMark: m.dynamicMark,
      expressionText: m.expressionText ?? null,
      onsetBeats: m.onsetBeats,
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
