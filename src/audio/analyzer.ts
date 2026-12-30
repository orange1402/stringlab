import Meyda from 'meyda';
import { PitchDetector } from 'pitchy';
import {
  AnalysisMode,
  AnalysisResult,
  ChromaFrame,
  MeasureAlignment,
  OnsetEvent,
  ParsedScore,
  PitchFrame,
  PracticeMission,
  ReferenceA4,
  Temperament,
  TimePoint,
} from '../types/analysis';
import { estimateKeyFromChroma, formatTime, freqToPitchInfo } from './intonation';
import { alignScoreToAudio } from '../score/dtwAlignment';
import { trackMacroBeats } from './macroBeatTracker';

export interface AnalyzeOptions {
  mode: AnalysisMode;
  referenceA4: ReferenceA4;
  temperament: Temperament;
  parsedScore?: ParsedScore | null;
  onProgress?: (pct: number, stage: string) => void;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return sum / arr.length;
}

function stdDev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  let acc = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    acc += d * d;
  }
  return Math.sqrt(acc / arr.length);
}

function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = clamp(Math.floor((p / 100) * (sorted.length - 1)), 0, sorted.length - 1);
  return sorted[idx];
}

function mixToMono(audioBuffer: AudioBuffer): Float32Array {
  const { numberOfChannels, length } = audioBuffer;
  if (numberOfChannels === 1) return audioBuffer.getChannelData(0);
  const mono = new Float32Array(length);
  for (let ch = 0; ch < numberOfChannels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += data[i] / numberOfChannels;
    }
  }
  return mono;
}

function estimateGlobalBpm(flux: Float32Array, hopSec: number): number {
  const n = flux.length;
  if (n < 32) return 116;

  let avg = 0;
  for (let i = 0; i < n; i++) avg += flux[i];
  avg /= n;

  const centered = new Float32Array(n);
  for (let i = 0; i < n; i++) centered[i] = Math.max(0, flux[i] - avg * 0.65);

  const minLag = Math.max(2, Math.floor(60 / (172 * hopSec)));
  const maxLag = Math.min(Math.floor(n / 2), Math.ceil(60 / (62 * hopSec)));
  if (maxLag <= minLag) return 116;

  let bestLag = Math.round(60 / (116 * hopSec));
  let bestScore = -Infinity;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) corr += centered[i] * centered[i + lag];
    corr /= Math.max(1, limit);

    const bpm = 60 / (lag * hopSec);
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 116) / 0.55, 2));
    const weighted = corr * (0.45 + 0.55 * prior);
    if (weighted > bestScore) {
      bestScore = weighted;
      bestLag = lag;
    }
  }

  return clamp(60 / (bestLag * hopSec), 62, 172);
}

function estimateLocalBpmSeries(
  flux: Float32Array,
  rmsDb: Float32Array,
  hopSec: number,
  globalBpm: number,
  noiseFloorDb: number
): { bpmSeries: TimePoint[]; driftPctSeries: TimePoint[] } {
  const n = flux.length;
  const winFrames = Math.max(40, Math.round(4.5 / hopSec));
  const stepFrames = Math.max(8, Math.round(0.5 / hopSec));

  const minBpm = clamp(globalBpm * 0.78, 52, 195);
  const maxBpm = clamp(globalBpm * 1.22, 58, 210);
  const minLag = Math.max(2, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.ceil(60 / (minBpm * hopSec));

  const rawPoints: TimePoint[] = [];

  for (let start = 0; start + winFrames <= n; start += stepFrames) {
    const centerTime = (start + winFrames / 2) * hopSec;
    let activeCount = 0;
    let fluxSum = 0;
    for (let i = start; i < start + winFrames; i++) {
      if (rmsDb[i] > noiseFloorDb) activeCount++;
      fluxSum += flux[i];
    }
    if (activeCount < winFrames * 0.35 || fluxSum < 1e-4) continue;

    const localMean = fluxSum / winFrames;
    const corrs = new Float32Array(maxLag + 2);
    let bestLag = Math.round(60 / (globalBpm * hopSec));
    let bestVal = -Infinity;

    for (let lag = minLag; lag <= maxLag; lag++) {
      if (lag >= winFrames - 4) break;
      let sum = 0;
      const limit = start + winFrames - lag;
      for (let i = start; i < limit; i++) {
        const a = Math.max(0, flux[i] - localMean * 0.6);
        const b = Math.max(0, flux[i + lag] - localMean * 0.6);
        sum += a * b;
      }
      const norm = sum / Math.max(1, winFrames - lag);
      const bpm = 60 / (lag * hopSec);
      const bias = Math.exp(-0.5 * Math.pow((bpm - globalBpm) / (globalBpm * 0.16), 2));
      const val = norm * (0.65 + 0.35 * bias);
      corrs[lag] = val;
      if (val > bestVal) {
        bestVal = val;
        bestLag = lag;
      }
    }

    let refinedLag = bestLag;
    if (bestLag > minLag && bestLag < maxLag) {
      const y0 = corrs[bestLag - 1];
      const y1 = corrs[bestLag];
      const y2 = corrs[bestLag + 1];
      const denom = y0 - 2 * y1 + y2;
      if (Math.abs(denom) > 1e-9) {
        refinedLag = bestLag + clamp((0.5 * (y0 - y2)) / denom, -0.5, 0.5);
      }
    }

    rawPoints.push({
      time: centerTime,
      value: clamp(60 / (refinedLag * hopSec), minBpm, maxBpm),
    });
  }

  const bpmSeries: TimePoint[] = [];
  for (let i = 0; i < rawPoints.length; i++) {
    const prev = rawPoints[Math.max(0, i - 1)].value;
    const curr = rawPoints[i].value;
    const next = rawPoints[Math.min(rawPoints.length - 1, i + 1)].value;
    bpmSeries.push({
      time: rawPoints[i].time,
      value: Number((prev * 0.25 + curr * 0.5 + next * 0.25).toFixed(1)),
    });
  }

  const medianBpm = bpmSeries.length > 0 ? percentile(bpmSeries.map((p) => p.value), 50) : globalBpm;
  const driftPctSeries: TimePoint[] = bpmSeries.map((p) => ({
    time: p.time,
    value: Number((((p.value - medianBpm) / medianBpm) * 100).toFixed(2)),
  }));

  return { bpmSeries, driftPctSeries };
}

function detectOnsets(
  flux: Float32Array,
  rmsDb: Float32Array,
  hopSec: number,
  noiseFloorDb: number
): OnsetEvent[] {
  const n = flux.length;
  const onsets: OnsetEvent[] = [];
  const halfWin = 10;
  const minGapFrames = Math.max(3, Math.round(0.085 / hopSec));
  let lastOnsetFrame = -minGapFrames;

  const globalFluxStd = stdDev(Array.from(flux));
  const minAbsFlux = Math.max(0.015, globalFluxStd * 0.45);

  for (let i = 2; i < n - 2; i++) {
    if (rmsDb[i] < noiseFloorDb + 3) continue;
    if (i - lastOnsetFrame < minGapFrames) continue;
    if (flux[i] <= flux[i - 1] || flux[i] < flux[i + 1]) continue;

    const wStart = Math.max(0, i - halfWin);
    const wEnd = Math.min(n - 1, i + halfWin);
    let localSum = 0;
    for (let j = wStart; j <= wEnd; j++) localSum += flux[j];
    const localMean = localSum / (wEnd - wStart + 1);

    if (flux[i] > localMean * 1.65 + minAbsFlux) {
      const preDb = Math.min(rmsDb[Math.max(0, i - 2)], rmsDb[Math.max(0, i - 1)]);
      const postDb = Math.max(rmsDb[i], rmsDb[Math.min(n - 1, i + 1)], rmsDb[Math.min(n - 1, i + 2)]);
      const dbRise = Math.max(0, postDb - preDb);
      const attackSharpness = clamp((dbRise / 14) * 100, 15, 100);
      const time = i * hopSec;
      const ioi = onsets.length > 0 ? time - onsets[onsets.length - 1].time : null;
      onsets.push({ time, strength: flux[i], attackSharpness, ioi });
      lastOnsetFrame = i;
    }
  }
  return onsets;
}

function downsampleSeries(series: TimePoint[], maxPoints: number): TimePoint[] {
  if (series.length <= maxPoints) return series;
  const step = series.length / maxPoints;
  const out: TimePoint[] = [];
  for (let i = 0; i < maxPoints; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(series.length, Math.floor((i + 1) * step));
    let sumV = 0;
    let sumT = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sumV += series[j].value;
      sumT += series[j].time;
      count++;
    }
    if (count > 0) {
      out.push({
        time: Number((sumT / count).toFixed(2)),
        value: Number((sumV / count).toFixed(2)),
      });
    }
  }
  return out;
}

function mapTimeRangeToMeasures(
  start: number,
  end: number,
  alignments: MeasureAlignment[]
): { startMeasure: number | null; endMeasure: number | null; snappedStart: number; snappedEnd: number } {
  if (alignments.length === 0) {
    return { startMeasure: null, endMeasure: null, snappedStart: start, snappedEnd: end };
  }
  const overlapping = alignments.filter((a) => a.endTime >= start && a.startTime <= end);
  if (overlapping.length === 0) {
    // Pick nearest measure
    let nearest = alignments[0];
    let bestD = Infinity;
    const mid = (start + end) / 2;
    for (const a of alignments) {
      const d = Math.abs((a.startTime + a.endTime) / 2 - mid);
      if (d < bestD) {
        bestD = d;
        nearest = a;
      }
    }
    const endIdx = Math.min(alignments.length - 1, nearest.index + 3);
    return {
      startMeasure: nearest.measureNumber,
      endMeasure: alignments[endIdx].measureNumber,
      snappedStart: nearest.startTime,
      snappedEnd: alignments[endIdx].endTime,
    };
  }
  const first = overlapping[0];
  const last = overlapping[overlapping.length - 1];
  return {
    startMeasure: first.measureNumber,
    endMeasure: last.measureNumber,
    snappedStart: first.startTime,
    snappedEnd: last.endTime,
  };
}

/**
 * Generates Top 3 student-friendly Practice Missions (with exact measure numbers when a score is loaded).
 */
function buildPracticeMissions(params: {
  mode: AnalysisMode;
  duration: number;
  medianBpm: number;
  estimatedRoot: string;
  driftPctSeries: TimePoint[];
  rmsDbSeries: TimePoint[];
  attackSeries: TimePoint[];
  harmonicStabilitySeries: TimePoint[];
  pitchSeries: PitchFrame[];
  onsets: OnsetEvent[];
  measureAlignments: MeasureAlignment[];
  noiseFloorDb: number;
}): PracticeMission[] {
  const {
    mode,
    duration,
    medianBpm,
    estimatedRoot,
    driftPctSeries,
    rmsDbSeries,
    attackSeries,
    harmonicStabilitySeries,
    pitchSeries,
    onsets,
    measureAlignments,
    noiseFloorDb,
  } = params;

  interface Candidate {
    start: number;
    end: number;
    priority: number;
    mission: PracticeMission;
  }

  const candidates: Candidate[] = [];

  // Build concise 4–8 measure practice passages (never overwhelming 16–36 bar blocks!)
  const windows: { start: number; end: number; startMeasure: number | null; endMeasure: number | null; measures: MeasureAlignment[] }[] = [];

  if (measureAlignments.length >= 4) {
    const phraseBars = measureAlignments.length <= 24 ? 4 : 8;
    const stride = Math.max(2, Math.floor(phraseBars / 2));
    for (let i = 0; i < measureAlignments.length; i += stride) {
      const endIdx = Math.min(measureAlignments.length - 1, i + phraseBars - 1);
      if (endIdx - i < 2) continue;
      const slice = measureAlignments.slice(i, endIdx + 1);
      windows.push({
        start: slice[0].startTime,
        end: slice[slice.length - 1].endTime,
        startMeasure: slice[0].measureNumber,
        endMeasure: slice[slice.length - 1].measureNumber,
        measures: slice,
      });
    }
  } else {
    // Automatically start from true music onset (skip leading room noise / walking)
    const firstMusicPt = rmsDbSeries.find((p) => p.value > noiseFloorDb + 5);
    const musicStart = Math.max(0.2, (firstMusicPt?.time ?? 0.4));
    const winLen = clamp(Math.min(9.5, (duration - musicStart) * 0.22), 4.5, 10);
    const step = Math.max(2.5, winLen * 0.5);
    for (let start = musicStart; start + winLen <= duration - 0.2; start += step) {
      const end = Math.min(duration, start + winLen);
      const mapped = mapTimeRangeToMeasures(start, end, measureAlignments);
      windows.push({
        start: mapped.snappedStart,
        end: mapped.snappedEnd,
        startMeasure: mapped.startMeasure,
        endMeasure: mapped.endMeasure,
        measures: [],
      });
    }
  }

  for (const w of windows) {
    const segRms = rmsDbSeries.filter((p) => p.time >= w.start && p.time <= w.end);
    const activeRms = segRms.filter((p) => p.value > noiseFloorDb + 2);
    if (activeRms.length < Math.max(2, segRms.length * 0.4)) continue;

    // 1. Tempo / Rushing / Dragging (strictly respects rit., accel., fermatas, and final cadence!)
    const hasExpressiveTempo = w.measures.some((m) => m.hasRit || m.hasAccel);
    const localDroneKey = w.measures[0]?.localKeyRoot || estimatedRoot;
    let avgDrift = 0;
    if (w.measures.length > 0) {
      const steadyMeasures = w.measures.filter((m) => !m.hasRit && !m.hasAccel);
      avgDrift = steadyMeasures.length > 0 ? mean(steadyMeasures.map((m) => m.tempoDriftPct)) : 0;
    } else {
      const segDrift = driftPctSeries.filter((p) => p.time >= w.start && p.time <= w.end);
      avgDrift = segDrift.length > 0 ? mean(segDrift.map((p) => p.value)) : 0;
    }

    if (!hasExpressiveTempo && Math.abs(avgDrift) >= 3.5) {
      const isRushing = avgDrift > 0;
      const baseScore = clamp(Math.round(92 - Math.abs(avgDrift) * 3.4), 45, 86);
      candidates.push({
        start: w.start,
        end: w.end,
        priority: Math.abs(avgDrift) * 16,
        mission: {
          id: `mission-tempo-${w.start.toFixed(1)}`,
          start: Number(w.start.toFixed(1)),
          end: Number(w.end.toFixed(1)),
          startMeasure: w.startMeasure,
          endMeasure: w.endMeasure,
          category: 'tempo',
          severity: Math.abs(avgDrift) >= 5.5 ? 'high' : 'medium',
          title: isRushing
            ? `趕拍（+${Math.abs(avgDrift).toFixed(1)}%）`
            : `拖拍（-${Math.abs(avgDrift).toFixed(1)}%）`,
          reason: isRushing
            ? `這幾小節速度越拉越急（+${Math.abs(avgDrift).toFixed(1)}%），容易把後面的音擠在一起。`
            : `這幾小節速度往後掉了 ${Math.abs(avgDrift).toFixed(1)}%，拍子推不動。`,
          practiceTip: isRushing
            ? '先開「疊加穩定拍點」聽出哪一小節跑快，再用「每小節第 1 拍／兩小節留白」節拍器穩住內在脈動。'
            : '開「每小節第 1 拍」節拍器，確保每小節收尾都能準時落到下一個強拍點。',
          drillSteps: [
            '開啟「疊加穩定拍點」重聽這段，確認從哪一小節開始偏移',
            '開節拍器切「只響第 1 拍」或「每兩小節留白」，穩穩拉順 2 遍',
            '關掉節拍器看呼吸再錄一次 PK，確認拍速已穩住',
          ],
          drillSettings: {
            recommendedRate: 1.0,
            targetBpm: Math.round(w.measures[0]?.expectedBpm ?? medianBpm),
            droneKey: localDroneKey,
            focusMetric: 'tempo',
          },
          baselineScore: baseScore,
        },
      });
    }

    // 2. Intonation / Harmonic Blending — always report explicit Sharp (+) vs Flat (-) direction when detectable!
    const segPitchAll = pitchSeries.filter(
      (p) => p.time >= w.start && p.time <= w.end && p.cents !== null && p.clarity >= 0.85
    );
    const signedCentsAvg = segPitchAll.length >= 4 ? mean(segPitchAll.map((p) => p.cents as number)) : null;
    const absCentsAvg = segPitchAll.length >= 4 ? mean(segPitchAll.map((p) => Math.abs(p.cents as number))) : null;

    if (mode === 'solo') {
      const avgScorePitch =
        w.measures.length > 0 ? mean(w.measures.map((m) => m.pitchMatchScore)) : 80;

      // Only trigger intonation drift when genuinely >= 8 cents off, or wrong-note check if score match < 66
      if (absCentsAvg !== null && signedCentsAvg !== null && (absCentsAvg >= 8.0 || avgScorePitch < 66)) {
        const isWrongNoteIssue = absCentsAvg < 7.0 && avgScorePitch < 66;
        const dirTitle = isWrongNoteIssue
          ? '音高／錯音需核對'
          : signedCentsAvg >= 4
          ? `音準偏高（+${Math.round(signedCentsAvg)}c）`
          : signedCentsAvg <= -4
          ? `音準偏低（${Math.round(signedCentsAvg)}c）`
          : `音準浮動（±${Math.round(absCentsAvg)}c）`;
        const adjustHint = isWrongNoteIssue
          ? '對照樂譜升降記號與調性，把這幾小節慢拉核對一次音名與把位。'
          : signedCentsAvg >= 4
          ? '拉到這段高音／換把落點時煞車定格 3 秒，把手指微往琴頭方向退一點直到綠燈。'
          : signedCentsAvg <= -4
          ? '拉到這段換把落點時煞車定格 3 秒，把手指微往琴橋方向推一點直到綠燈。'
          : '拉到長音處定格 3 秒（關揉弦），對準音準燈鎖定左手框架。';
        const baseScore = clamp(Math.round(isWrongNoteIssue ? avgScorePitch : 95 - absCentsAvg * 2.2), 45, 86);
        candidates.push({
          start: w.start,
          end: w.end,
          priority: absCentsAvg * 5.2 + Math.max(0, 75 - avgScorePitch) * 1.4,
          mission: {
            id: `mission-intonation-${w.start.toFixed(1)}`,
            start: Number(w.start.toFixed(1)),
            end: Number(w.end.toFixed(1)),
            startMeasure: w.startMeasure,
            endMeasure: w.endMeasure,
            category: 'intonation',
            severity: absCentsAvg >= 14 || avgScorePitch < 60 ? 'high' : 'medium',
            title: dirTitle,
            reason: isWrongNoteIssue
              ? '這段實測音高與樂譜預期音群略有落差，建議核對調號與臨時記號。'
              : `這段音準平均偏移 ${absCentsAvg.toFixed(0)} cents（${signedCentsAvg >= 0 ? '整體偏高' : '整體偏低'}），尤其是高把位與長音落點需要微調。`,
            practiceTip: adjustHint,
            drillSteps: [
              '拉到問題音／高把位落點時直接「定格拉長 3 秒」（關揉弦）',
              '看即時音準儀確認偏高或偏低幾音分，微調手指位置直到亮綠燈',
              '把前後兩小節連起來重拉，按「再錄一次 PK」確認過關',
            ],
            drillSettings: {
              recommendedRate: 1.0,
              targetBpm: Math.round(w.measures[0]?.expectedBpm ?? medianBpm),
              droneKey: localDroneKey,
              focusMetric: 'intonation',
            },
            baselineScore: baseScore,
          },
        });
      }
    } else {
      // In ensemble mode, a single mic cannot attribute single-note sharp/flat cents to one specific player;
      // evaluate overall chord blend / harmonic purity instead!
      const segHarm = harmonicStabilitySeries.filter((p) => p.time >= w.start && p.time <= w.end);
      const avgHarm = segHarm.length > 0 ? mean(segHarm.map((p) => p.value)) : 78;
      const avgMatch =
        w.measures.length > 0 ? mean(w.measures.map((m) => m.pitchMatchScore)) : 80;
      const combined = avgHarm * 0.65 + avgMatch * 0.35;

      if (combined < 75) {
        const baseScore = clamp(Math.round(combined), 48, 84);
        candidates.push({
          start: w.start,
          end: w.end,
          priority: (82 - combined) * 4.2,
          mission: {
            id: `mission-harmonic-${w.start.toFixed(1)}`,
            start: Number(w.start.toFixed(1)),
            end: Number(w.end.toFixed(1)),
            startMeasure: w.startMeasure,
            endMeasure: w.endMeasure,
            category: 'intonation',
            severity: combined < 66 ? 'high' : 'medium',
            title: '整體和聲略毛躁／聲部未貼合',
            reason: '這段四部和弦堆疊時泛音共鳴略顯分散，建議放慢定格逐聲部聽共鳴。',
            practiceTip:
              '拉到問題和弦處直接定格停 3 秒！打開主音持續音，由大提琴往上逐聲部關揉弦疊入對齊。',
            drillSteps: [
              `打開 ${localDroneKey} 調持續音，拉到這段長音／和弦處煞車定格 3 秒`,
              '依序從大提琴 → 中提琴 → 第二小提琴 → 第一小提琴關揉弦疊入微調',
              '聽到和弦透明發亮後串起來拉一遍，按「再錄一次 PK」驗收',
            ],
            drillSettings: {
              recommendedRate: 1.0,
              targetBpm: Math.round(w.measures[0]?.expectedBpm ?? medianBpm),
              droneKey: localDroneKey,
              focusMetric: 'intonation',
            },
            baselineScore: baseScore,
          },
        });
      }
    }

    // 3. Articulation / Evenness (Fast runs & Staccato)
    const segOnsets = onsets.filter((o) => o.time >= w.start && o.time <= w.end);
    const fastIois = segOnsets
      .map((o) => o.ioi)
      .filter((ioi): ioi is number => ioi !== null && ioi >= 0.085 && ioi <= 0.36);
    const segAttacks = attackSeries.filter((p) => p.time >= w.start && p.time <= w.end);
    const avgAttack = segAttacks.length > 0 ? mean(segAttacks.map((p) => p.value)) : 68;

    if (fastIois.length >= 5) {
      const cv = stdDev(fastIois) / Math.max(0.01, mean(fastIois));
      const cvThresh = mode === 'ensemble' ? 0.21 : 0.15;
      if (cv >= cvThresh || avgAttack < 48) {
        const baseScore = clamp(Math.round(92 - cv * 140), 46, 85);
        candidates.push({
          start: w.start,
          end: w.end,
          priority: cv * 210 + Math.max(0, 60 - avgAttack),
          mission: {
            id: `mission-art-${w.start.toFixed(1)}`,
            start: Number(w.start.toFixed(1)),
            end: Number(w.end.toFixed(1)),
            startMeasure: w.startMeasure,
            endMeasure: w.endMeasure,
            category: 'articulation',
            severity: cv >= 0.24 ? 'high' : 'medium',
            title:
              mode === 'ensemble'
                ? '重奏起音略散／快速音顆粒不齊'
                : '快速音顆粒不均／起音偏糊',
            reason:
              mode === 'ensemble'
                ? '這段斷奏或十六分音符四個聲部出弓時間點略有落差，顆粒感不夠俐落。'
                : '這段快速音符間距略有不均，右手起音與左手換指還可以更乾脆。',
            practiceTip:
              '只切這幾小節反覆練，統一弓段部位（中弓偏下段）、弓毛貼弦乾脆起音，再用「每小節第 1 拍」節拍器對齊！',
            drillSteps: [
              '開「疊加穩定拍點」重聽這段，找出哪一拍起音最散',
              '統一用弓部位與斷奏收尾長度，搭配「只響第 1 拍」節拍器連拉 2 遍',
              '關掉節拍器看呼吸再錄一次 PK，聽起音有沒有變乾脆',
            ],
            drillSettings: {
              recommendedRate: 1.0,
              targetBpm: Math.round(w.measures[0]?.expectedBpm ?? medianBpm),
              droneKey: localDroneKey,
              focusMetric: 'articulation',
            },
            baselineScore: baseScore,
          },
        });
      }
    }

    // 4. Dynamics / Expression
    const segDb = activeRms.map((p) => p.value);
    const localRange = percentile(segDb, 95) - percentile(segDb, 10);
    if (localRange < 7.5) {
      const baseScore = clamp(Math.round(58 + localRange * 3.5), 55, 84);
      candidates.push({
        start: w.start,
        end: w.end,
        priority: (10 - localRange) * 8,
        mission: {
          id: `mission-dyn-${w.start.toFixed(1)}`,
          start: Number(w.start.toFixed(1)),
          end: Number(w.end.toFixed(1)),
          startMeasure: w.startMeasure,
          endMeasure: w.endMeasure,
          category: 'dynamics',
          severity: 'low',
          title: '強弱對比偏平',
          reason: `這段音量落差僅 ${localRange.toFixed(1)} dB，強弱對比拉開後音樂張力會立體很多。`,
          practiceTip: '弱音刻意把弓點移近指板輕拉，漸強時靠近琴橋加快弓速，馬上做出明顯對比。',
          drillSteps: [
            '先確認這段最弱與最強的目標小節位置',
            '刻意把弱音再壓低一格、做出清楚的漸強弧線拉 2 遍',
            '按「再錄一次 PK」直接比較前後強弱層次',
          ],
          drillSettings: {
            recommendedRate: 1.0,
            targetBpm: Math.round(w.measures[0]?.expectedBpm ?? medianBpm),
            droneKey: localDroneKey,
            focusMetric: 'dynamics',
          },
          baselineScore: baseScore,
        },
      });
    }
  }

  // Pick Top 3 non-overlapping, diverse missions (perfect workload for a junior high practice session!)
  candidates.sort((a, b) => b.priority - a.priority);
  const selected: PracticeMission[] = [];
  const usedCats = new Set<string>();

  for (const c of candidates) {
    if (selected.length >= 3) break;
    if (usedCats.has(c.mission.category)) continue;
    const overlaps = selected.some((s) => Math.min(s.end, c.end) - Math.max(s.start, c.start) > 1.5);
    if (!overlaps) {
      selected.push(c.mission);
      usedCats.add(c.mission.category);
    }
  }

  for (const c of candidates) {
    if (selected.length >= 3) break;
    if (selected.some((s) => s.id === c.mission.id)) continue;
    const overlaps = selected.some((s) => Math.min(s.end, c.end) - Math.max(s.start, c.start) > 1.5);
    if (!overlaps) selected.push(c.mission);
  }

  if (selected.length === 0 && duration > 3) {
    const start = Number(Math.max(0.5, duration * 0.25).toFixed(1));
    const end = Number(Math.min(duration - 0.5, start + Math.min(10, duration * 0.35)).toFixed(1));
    const mapped = mapTimeRangeToMeasures(start, end, measureAlignments);
    selected.push({
      id: 'mission-polish-1',
      start: mapped.snappedStart,
      end: mapped.snappedEnd,
      startMeasure: mapped.startMeasure,
      endMeasure: mapped.endMeasure,
      category: 'dynamics',
      severity: 'low',
      title: '整體已經很棒！試著把表情拉得更生動',
      reason: '基本節奏與音準都很穩，可以進一步雕琢換弓順暢度與強弱對比。',
      practiceTip: '搭配大拍節拍器重拉這段，專心把強弱起伏與句尾收音做得更立體。',
      drillSteps: [
        '重聽這段並對照樂譜，確認每個樂句最高點與句尾收音是否乾淨',
        '刻意把弱音再收輕一格、漸強更有張力，再錄一次用波形對比驗收',
      ],
      drillSettings: {
        recommendedRate: 1.0,
        targetBpm: Math.round(medianBpm),
        droneKey: estimatedRoot,
        focusMetric: 'dynamics',
      },
      baselineScore: 84,
    });
  }

  return selected.sort((a, b) => a.start - b.start);
}

export async function analyzeAudioBuffer(
  audioBuffer: AudioBuffer,
  options: AnalyzeOptions
): Promise<AnalysisResult> {
  const { mode, referenceA4, temperament, parsedScore, onProgress } = options;
  onProgress?.(6, '正在讀取演奏錄音...');

  const sampleRate = audioBuffer.sampleRate;
  const mono = mixToMono(audioBuffer);
  const duration = audioBuffer.duration;

  const frameSize = 2048;
  const hopSize = 1024;
  const hopSec = hopSize / sampleRate;
  const numFrames = Math.max(1, Math.floor((mono.length - frameSize) / hopSize));

  Meyda.bufferSize = frameSize;
  Meyda.sampleRate = sampleRate;
  // Force Meyda to rebuild its cached chroma filterbank whenever sampleRate changes across recordings (e.g. 48kHz -> 44.1kHz)
  (Meyda as unknown as { chromaFilterBank?: unknown }).chromaFilterBank = undefined;
  const pitchDetector = PitchDetector.forFloat32Array(frameSize);

  const rmsDbArr = new Float32Array(numFrames);
  const fluxArr = new Float32Array(numFrames);
  const macroFluxArr = new Float32Array(numFrames);
  const flatnessArr = new Float32Array(numFrames);
  const harmonicPromArr = new Float32Array(numFrames);
  const rawPitchFreqs = new Float32Array(numFrames);
  const rawPitchClarities = new Float32Array(numFrames);
  const chromaSum = new Array<number>(12).fill(0);
  const chromaFrames: ChromaFrame[] = [];
  let activeChromaFrames = 0;

  let prevSpec: Float32Array | null = null;
  const frameBuf = new Float32Array(frameSize);
  const chromaStride = Math.max(1, Math.floor(numFrames / 1600));
  const pitchStride = numFrames > 2500 ? 2 : 1; // ~46ms spacing on long recordings -> 2x faster with zero visual loss

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    const avail = Math.min(frameSize, Math.max(0, mono.length - offset));
    if (avail < frameSize) frameBuf.fill(0);
    if (avail > 0) frameBuf.set(mono.subarray(offset, offset + avail));

    const wantChroma = f % chromaStride === 0;
    const featureList: ('rms' | 'amplitudeSpectrum' | 'spectralFlatness' | 'chroma')[] = wantChroma
      ? ['rms', 'amplitudeSpectrum', 'spectralFlatness', 'chroma']
      : ['rms', 'amplitudeSpectrum', 'spectralFlatness'];

    const features = Meyda.extract(featureList, frameBuf) as {
      rms?: number;
      amplitudeSpectrum?: Float32Array;
      spectralFlatness?: number;
      chroma?: number[];
    } | null;

    const rms = features?.rms ?? 0;
    const db = clamp(20 * Math.log10(rms + 1e-6), -60, 0);
    rmsDbArr[f] = db;

    const spec = features?.amplitudeSpectrum;
    if (spec) {
      if (prevSpec) {
        let flux = 0;
        const limit = Math.min(spec.length, 420);
        for (let k = 2; k < limit; k++) {
          const diff = spec[k] - prevSpec[k];
          if (diff > 0) flux += diff;
        }
        fluxArr[f] = flux / limit;

        // Low-mid spectral flux (45Hz..2100Hz) + positive energy slope for macro-beat downbeat tracking
        let lowFlux = 0;
        const lowLim = Math.min(spec.length, 96);
        for (let k = 2; k < lowLim; k++) {
          const diff = spec[k] - prevSpec[k];
          if (diff > 0) lowFlux += diff;
        }
        const dbRise = f > 0 ? Math.max(0, rmsDbArr[f] - rmsDbArr[f - 1]) / 12 : 0;
        macroFluxArr[f] = (lowFlux / lowLim) * 0.65 + dbRise * 0.35;
      }

      const bins = Math.min(spec.length, 320);
      let energySum = 0;
      let peakEnergy = 0;
      for (let k = 4; k < bins - 1; k++) {
        const val = spec[k];
        energySum += val;
        if (val > spec[k - 1] && val > spec[k + 1]) peakEnergy += val;
      }
      harmonicPromArr[f] = energySum > 1e-5 ? clamp((peakEnergy / energySum) * 145, 0, 100) : 0;
      if (!prevSpec || prevSpec.length !== spec.length) {
        prevSpec = new Float32Array(spec.length);
      }
      prevSpec.set(spec);
    }

    flatnessArr[f] = features?.spectralFlatness ?? 0.5;

    if (wantChroma && features?.chroma && features.chroma.length === 12) {
      if (db > -44) {
        for (let c = 0; c < 12; c++) chromaSum[c] += features.chroma[c];
        activeChromaFrames++;
      }
      chromaFrames.push({
        time: Number((f * hopSec).toFixed(3)),
        chroma: Array.from(features.chroma),
        rmsDb: Number(db.toFixed(1)),
      });
    }

    if (db > -42 && f % pitchStride === 0) {
      const [freq, clarity] = pitchDetector.findPitch(frameBuf, sampleRate);
      // Capture down to clarity 0.72 for richer visual frequency curves (scoring still enforces >=0.85)
      if (freq >= 65 && freq <= 2800 && clarity >= 0.72) {
        rawPitchFreqs[f] = freq;
        rawPitchClarities[f] = clarity;
      }
    }

    if (f % 480 === 0) {
      onProgress?.(10 + Math.round((f / numFrames) * 56), '分析聲音的音高、節奏與和聲中...');
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  onProgress?.(72, '計算速度穩定度與起音均勻度...');
  await new Promise((r) => setTimeout(r, 0));

  const chromaAvg =
    activeChromaFrames > 0 ? chromaSum.map((v) => v / activeChromaFrames) : new Array(12).fill(1);
  const { keyLabel: estimatedKey, root: estimatedRoot } = estimateKeyFromChroma(
    chromaAvg,
    parsedScore?.keyFifths,
    parsedScore?.keyMode
  );

  const maxDb = percentile(Array.from(rmsDbArr), 98);
  const noiseFloorDb = Math.max(-48, maxDb - 34);

  const activeRmsList: number[] = [];
  for (let i = 0; i < numFrames; i++) {
    if (rmsDbArr[i] > noiseFloorDb) activeRmsList.push(rmsDbArr[i]);
  }
  const activeDuration = activeRmsList.length * hopSec;

  const globalBpm = estimateGlobalBpm(fluxArr, hopSec);
  const { bpmSeries, driftPctSeries } = estimateLocalBpmSeries(
    fluxArr,
    rmsDbArr,
    hopSec,
    globalBpm,
    noiseFloorDb
  );

  const medianBpm =
    bpmSeries.length > 0 ? percentile(bpmSeries.map((p) => p.value), 50) : globalBpm;
  const bpmSd = bpmSeries.length > 1 ? stdDev(bpmSeries.map((p) => p.value)) : 1.5;
  const maxDriftPct =
    driftPctSeries.length > 0 ? Math.max(...driftPctSeries.map((p) => Math.abs(p.value))) : 0;

  const onsets = detectOnsets(fluxArr, rmsDbArr, hopSec, noiseFloorDb);
  const fastIois = onsets
    .map((o) => o.ioi)
    .filter((ioi): ioi is number => ioi !== null && ioi >= 0.085 && ioi <= 0.36);
  const ioiEvennessCv =
    fastIois.length >= 4 ? stdDev(fastIois) / Math.max(0.01, mean(fastIois)) : 0.14;
  const avgAttackClarity = onsets.length > 0 ? mean(onsets.map((o) => o.attackSharpness)) : 70;

  const attackSeries: TimePoint[] = [];
  for (let t = 0; t < duration; t += 1.0) {
    const bucket = onsets.filter((o) => o.time >= t && o.time < t + 1.0);
    if (bucket.length > 0) {
      attackSeries.push({
        time: Number((t + 0.5).toFixed(2)),
        value: Number(mean(bucket.map((o) => o.attackSharpness)).toFixed(1)),
      });
    }
  }

  const dynamicRangeDb =
    activeRmsList.length > 10 ? percentile(activeRmsList, 95) - percentile(activeRmsList, 10) : 8;
  const avgRmsDb = activeRmsList.length > 0 ? mean(activeRmsList) : -24;

  const frameDiffs: number[] = [];
  for (let i = 2; i < numFrames - 2; i++) {
    if (rmsDbArr[i] > noiseFloorDb + 6 && fluxArr[i] < 0.03) {
      frameDiffs.push(Math.abs(rmsDbArr[i] - rmsDbArr[i - 1]));
    }
  }
  const bowSteadinessScore = clamp(
    Math.round(100 - (frameDiffs.length > 10 ? mean(frameDiffs) : 1.1) * 16),
    35,
    98
  );

  // Step 1: Run Score Alignment (DTW) FIRST so every frame knows its true local key modulation & expected written notes!
  let measureAlignments: MeasureAlignment[] = [];
  if (parsedScore && parsedScore.measures.length > 0) {
    onProgress?.(82, '使用 DTW 自動對齊樂譜小節與錄音...');
    await new Promise((r) => setTimeout(r, 0));
    measureAlignments = alignScoreToAudio(parsedScore, chromaFrames, [], mode);
  }

  // Step 1b: Track TRUE Acoustic Macro-Beats (Ellis DP Beat Tracker) for BOTH quarter-note ("每拍 ♩")
  // and measure-level ("每小節") pulses — decoupled from DTW barline jitter & 16th-note blur!
  onProgress?.(86, '追蹤大拍節奏脈動...');
  await new Promise((r) => setTimeout(r, 0));
  const macroBeats = trackMacroBeats({
    macroFlux: macroFluxArr,
    rmsDb: rmsDbArr,
    hopSec,
    noiseFloorDb,
    fallbackGlobalBpm: medianBpm,
    measureAlignments,
    parsedScore,
    isEnsemble: mode === 'ensemble',
  });

  // Replace DTW bar-length BPM jitter on measureAlignments with TRUE tracked macro-beat BPM & drift!
  if (measureAlignments.length > 0 && macroBeats.quarter.beats.length >= 6) {
    const qBeats = macroBeats.quarter.beats;
    let bPtr = 0;
    measureAlignments = measureAlignments.map((ma) => {
      while (bPtr < qBeats.length && qBeats[bPtr].time < ma.startTime - 0.15) bPtr++;
      let k = bPtr;
      let sumBpm = 0;
      let sumExp = 0;
      let sumDrift = 0;
      let cnt = 0;
      while (k < qBeats.length && qBeats[k].time <= ma.endTime + 0.15) {
        sumBpm += qBeats[k].localBpm;
        sumExp += qBeats[k].expectedBpm;
        sumDrift += qBeats[k].driftPct;
        cnt++;
        k++;
      }
      if (cnt > 0 && !ma.hasRit && !ma.hasAccel) {
        return {
          ...ma,
          actualBpm: Number((sumBpm / cnt).toFixed(1)),
          expectedBpm: Number((sumExp / cnt).toFixed(1)),
          tempoDriftPct: Number((sumDrift / cnt).toFixed(1)),
        };
      }
      return ma;
    });
  }

  // Use true macro-beat series as canonical bpmSeries & driftPctSeries when available
  const effectiveBpmSeries =
    macroBeats.quarter.bpmSeries.length >= 6 ? macroBeats.quarter.bpmSeries : bpmSeries;
  const effectiveDriftSeries =
    macroBeats.quarter.driftPctSeries.length >= 6 ? macroBeats.quarter.driftPctSeries : driftPctSeries;
  const effectiveMedianBpm =
    macroBeats.quarter.beats.length >= 6 ? macroBeats.quarter.medianBpm : medianBpm;
  const effectiveBpmSd =
    effectiveBpmSeries.length > 1 ? stdDev(effectiveBpmSeries.map((p) => p.value)) : bpmSd;
  const effectiveMaxDrift =
    effectiveDriftSeries.length > 0
      ? Math.max(...effectiveDriftSeries.map((p) => Math.abs(p.value)))
      : maxDriftPct;

  // Prebuild expected pitch-class lookup per aligned measure to reject polyphonic sub-harmonic glitches
  const measureExpectedPcs: Set<number>[] = parsedScore
    ? parsedScore.measures.map((m) => new Set(m.expectedMidis.map((md) => ((md % 12) + 12) % 12)))
    : [];

  const pitchSeries: PitchFrame[] = [];
  const rawHarmSeries: TimePoint[] = [];
  const rawRmsSeries: TimePoint[] = [];

  let alignPtr = 0;
  for (let f = 0; f < numFrames; f++) {
    const time = Number((f * hopSec).toFixed(3));
    rawRmsSeries.push({ time, value: Number(rmsDbArr[f].toFixed(2)) });

    if (rmsDbArr[f] > noiseFloorDb) {
      const tonalPurity = clamp((1 - flatnessArr[f] * 3.8) * 100, 15, 100);
      rawHarmSeries.push({
        time,
        value: Number(clamp(tonalPurity * 0.55 + harmonicPromArr[f] * 0.45, 20, 99).toFixed(1)),
      });
    }

    if (rawPitchFreqs[f] > 0) {
      while (
        alignPtr + 1 < measureAlignments.length &&
        time > measureAlignments[alignPtr].endTime
      ) {
        alignPtr++;
      }
      const curAlign =
        measureAlignments.length > 0 &&
        time >= measureAlignments[alignPtr].startTime - 0.15 &&
        time <= measureAlignments[alignPtr].endTime + 0.15
          ? measureAlignments[alignPtr]
          : null;

      // Use the aligned measure's LOCAL key root so mid-piece modulations (A minor, G major, C minor)
      // evaluate Just Intonation against their TRUE harmonic center!
      const localRoot = curAlign?.localKeyRoot || estimatedRoot;
      const info = freqToPitchInfo(rawPitchFreqs[f], referenceA4, temperament, localRoot);

      // In ensemble mode with an aligned score, reject polyphonic ghost sub-harmonics not in the measure's written notes
      let acceptPitch = true;
      if (mode === 'ensemble') {
        if (Math.abs(info.cents) > 45 && rawPitchClarities[f] < 0.92) {
          acceptPitch = false;
        } else if (curAlign && measureExpectedPcs[curAlign.index]?.size > 0) {
          const expectedPcs = measureExpectedPcs[curAlign.index];
          const pc = ((info.midi % 12) + 12) % 12;
          if (!expectedPcs.has(pc) && rawPitchClarities[f] < 0.9) {
            acceptPitch = false;
          }
        }
      }

      if (acceptPitch) {
        pitchSeries.push({
          time,
          freq: Number(rawPitchFreqs[f].toFixed(2)),
          clarity: Number(rawPitchClarities[f].toFixed(3)),
          noteName: info.noteName,
          cents: Number(info.cents.toFixed(1)),
          midi: info.midi,
        });
      }
    }
  }

  // Refine per-measure pitchMatchScore in solo mode now that modulation-aware pitchSeries is ready
  if (mode === 'solo' && parsedScore && measureAlignments.length > 0) {
    measureAlignments = measureAlignments.map((ma) => {
      const expectedPcs = measureExpectedPcs[ma.index];
      if (!expectedPcs || expectedPcs.size === 0) return ma;
      const segPitch = pitchSeries.filter(
        (p) => p.time >= ma.startTime && p.time <= ma.endTime && p.midi !== null && p.clarity >= 0.84
      );
      if (segPitch.length < 4) return ma;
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
      const scoreVal = clamp(Math.round(noteAccuracy * 70 + Math.max(0, 30 - avgCents * 1.1)), 30, 99);
      return { ...ma, pitchMatchScore: scoreVal };
    });
  }

  const reliablePitch = pitchSeries.filter((p) => p.clarity >= 0.86 && p.cents !== null);
  let avgAbsCents: number | null = null;
  let inTunePct: number | null = null;
  let intonationScore = 76;

  if (mode === 'solo' && reliablePitch.length >= 10) {
    const absCents = reliablePitch.map((p) => Math.abs(p.cents as number));
    avgAbsCents = Number(mean(absCents).toFixed(1));
    inTunePct = Number(
      ((absCents.filter((c) => c <= 10).length / absCents.length) * 100).toFixed(1)
    );
    intonationScore = clamp(Math.round(100 - avgAbsCents * 2.4), 35, 99);
    if (measureAlignments.length > 0) {
      const avgScoreMatch = mean(measureAlignments.map((m) => m.pitchMatchScore));
      intonationScore = clamp(Math.round(intonationScore * 0.55 + avgScoreMatch * 0.45), 35, 99);
    }
  } else {
    const avgHarm = rawHarmSeries.length > 0 ? mean(rawHarmSeries.map((p) => p.value)) : 74;
    if (reliablePitch.length >= 10) {
      const absCents = reliablePitch.map((p) => Math.abs(p.cents as number));
      avgAbsCents = Number(mean(absCents).toFixed(1));
      inTunePct = Number(
        ((absCents.filter((c) => c <= 12).length / absCents.length) * 100).toFixed(1)
      );
    }
    intonationScore = clamp(Math.round(avgHarm * 0.92 + 6), 40, 96);
    if (measureAlignments.length > 0) {
      const avgScoreMatch = mean(measureAlignments.map((m) => m.pitchMatchScore));
      intonationScore = clamp(Math.round(intonationScore * 0.65 + avgScoreMatch * 0.35), 40, 97);
    }
  }

  // Tempo score respects rit., accel., fermatas, and mid-piece written tempo changes!
  const audioTempoScore = clamp(
    Math.round(
      100 -
        (effectiveBpmSd / Math.max(40, effectiveMedianBpm)) * 340 -
        Math.max(0, effectiveMaxDrift - 4.0) * 1.0
    ),
    48,
    98
  );
  let tempoScore = audioTempoScore;
  if (measureAlignments.length >= 6) {
    const chunkBars = measureAlignments.length < 24 ? 2 : 4;
    const phraseDrifts: number[] = [];
    for (let p = 0; p + chunkBars <= measureAlignments.length; p += chunkBars) {
      const seg = measureAlignments.slice(p, p + chunkBars).filter((m) => !m.hasRit && !m.hasAccel);
      if (seg.length === 0) continue;
      phraseDrifts.push(Math.abs(mean(seg.map((m) => m.tempoDriftPct))));
    }
    if (phraseDrifts.length > 0) {
      const scoreAlignedTempo = clamp(Math.round(97 - mean(phraseDrifts) * 2.8), 48, 98);
      const hasWrittenTempoShifts =
        parsedScore !== null &&
        parsedScore !== undefined &&
        (parsedScore.measures.some((m) => Math.abs(m.tempoBpm - parsedScore.defaultTempoBpm) >= 5) ||
          parsedScore.measures.some((m) => m.hasAccel));
      tempoScore = hasWrittenTempoShifts
        ? scoreAlignedTempo
        : Math.round(scoreAlignedTempo * 0.75 + audioTempoScore * 0.25);
    }
  }

  const dynamicsScore = clamp(
    Math.round(clamp((dynamicRangeDb / 18) * 65, 25, 68) + bowSteadinessScore * 0.32),
    42,
    98
  );
  const articulationScore = clamp(
    Math.round(avgAttackClarity * 0.48 + clamp((1 - ioiEvennessCv * 2.1) * 58, 12, 52)),
    40,
    98
  );
  const overallScore = Math.round(
    tempoScore * 0.28 + intonationScore * 0.30 + articulationScore * 0.22 + dynamicsScore * 0.20
  );

  onProgress?.(94, '整理今天必練的 3 個重點段落...');
  await new Promise((r) => setTimeout(r, 0));

  const rmsDbSeries = downsampleSeries(rawRmsSeries, 1000);
  const harmonicStabilitySeries = downsampleSeries(rawHarmSeries, 360);

  const missions = buildPracticeMissions({
    mode,
    duration,
    medianBpm: effectiveMedianBpm,
    estimatedRoot,
    driftPctSeries: effectiveDriftSeries,
    rmsDbSeries,
    attackSeries,
    harmonicStabilitySeries,
    pitchSeries,
    onsets,
    measureAlignments,
    noiseFloorDb,
  });

  onProgress?.(100, '分析完成');

  return {
    mode,
    referenceA4,
    temperament,
    metrics: {
      duration: Number(duration.toFixed(2)),
      activeDuration: Number(activeDuration.toFixed(2)),
      medianBpm: Number(effectiveMedianBpm.toFixed(1)),
      bpmSd: Number(effectiveBpmSd.toFixed(2)),
      maxDriftPct: Number(effectiveMaxDrift.toFixed(1)),
      dynamicRangeDb: Number(dynamicRangeDb.toFixed(1)),
      avgRmsDb: Number(avgRmsDb.toFixed(1)),
      bowSteadinessScore,
      ioiEvennessCv: Number((ioiEvennessCv * 100).toFixed(1)),
      attackClarityScore: Math.round(avgAttackClarity),
      intonationScore,
      avgAbsCents,
      inTunePct,
      estimatedKey,
      estimatedRoot,
      overallScore,
      scores: {
        tempo: tempoScore,
        dynamics: dynamicsScore,
        articulation: articulationScore,
        intonation: intonationScore,
      },
    },
    bpmSeries: effectiveBpmSeries,
    driftPctSeries: effectiveDriftSeries,
    rmsDbSeries,
    attackSeries,
    harmonicStabilitySeries,
    pitchSeries: pitchSeries.filter(
      (_, idx) => idx % Math.max(1, Math.floor(pitchSeries.length / 1400)) === 0
    ),
    chromaFrames,
    onsets,
    measureAlignments,
    macroBeats,
    missions,
  };
}
