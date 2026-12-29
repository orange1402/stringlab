import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AudioWaveform, Crosshair, Radio } from 'lucide-react';
import {
  AnalysisMode,
  AnalysisResult,
  IssueCategory,
  OnsetEvent,
  PitchFrame,
  TimePoint,
} from '../types/analysis';

type CompareTab = 'pitch' | 'rhythm' | 'waveform';

interface BeforeAfterComparePanelProps {
  mode: AnalysisMode;
  defaultCategory: IssueCategory;
  targetBpm: number;
  beforeStart: number;
  beforeEnd: number;
  beforeAudioBuffer: AudioBuffer | null;
  beforeAnalysis: AnalysisResult;
  afterAudioBuffer: AudioBuffer | null;
  afterAnalysis: AnalysisResult;
}

function sliceActiveWindow(buffer: AudioBuffer, startSec: number, endSec: number): Float32Array {
  const sr = buffer.sampleRate;
  const s = Math.max(0, Math.floor(startSec * sr));
  const e = Math.min(buffer.length, Math.max(s + 1, Math.floor(endSec * sr)));
  return buffer.getChannelData(0).subarray(s, e);
}

function trimSilenceSlice(data: Float32Array, sampleRate: number): Float32Array {
  const win = Math.max(256, Math.round(sampleRate * 0.03));
  let maxAmp = 0.001;
  for (let i = 0; i < data.length; i += 8) {
    const a = Math.abs(data[i]);
    if (a > maxAmp) maxAmp = a;
  }
  const thresh = Math.max(0.012, maxAmp * 0.1);
  let start = 0;
  let end = data.length;

  for (let i = 0; i < data.length; i += win) {
    let peak = 0;
    const lim = Math.min(data.length, i + win);
    for (let j = i; j < lim; j++) {
      const a = Math.abs(data[j]);
      if (a > peak) peak = a;
    }
    if (peak >= thresh) {
      start = Math.max(0, i - Math.round(sampleRate * 0.05));
      break;
    }
  }
  for (let i = data.length - win; i > start; i -= win) {
    let peak = 0;
    const lim = Math.min(data.length, i + win);
    for (let j = i; j < lim; j++) {
      const a = Math.abs(data[j]);
      if (a > peak) peak = a;
    }
    if (peak >= thresh) {
      end = Math.min(data.length, i + win + Math.round(sampleRate * 0.08));
      break;
    }
  }
  return data.subarray(start, Math.max(start + 1, end));
}

function computePeaks(samples: Float32Array, numBins: number): Float32Array {
  const peaks = new Float32Array(numBins);
  if (samples.length === 0) return peaks;
  const step = samples.length / numBins;
  let maxVal = 0.001;
  for (let b = 0; b < numBins; b++) {
    const s = Math.floor(b * step);
    const e = Math.min(samples.length, Math.max(s + 1, Math.floor((b + 1) * step)));
    let p = 0;
    for (let i = s; i < e; i++) {
      const a = Math.abs(samples[i]);
      if (a > p) p = a;
    }
    peaks[b] = p;
    if (p > maxVal) maxVal = p;
  }
  for (let b = 0; b < numBins; b++) peaks[b] /= maxVal;
  return peaks;
}

export const BeforeAfterComparePanel: React.FC<BeforeAfterComparePanelProps> = React.memo(({
  mode,
  defaultCategory,
  targetBpm,
  beforeStart,
  beforeEnd,
  beforeAudioBuffer,
  beforeAnalysis,
  afterAudioBuffer,
  afterAnalysis,
}) => {
  const initialTab: CompareTab =
    defaultCategory === 'intonation'
      ? 'pitch'
      : defaultCategory === 'tempo'
      ? 'rhythm'
      : 'waveform';

  const [activeTab, setActiveTab] = useState<CompareTab>(initialTab);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Re-render HiDPI canvas crisply when window/iPad orientation width changes
  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastW = Math.round(el.getBoundingClientRect().width);
    setContainerWidth(lastW);
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0);
      if (w > 0 && Math.abs(w - lastW) >= 8) {
        lastW = w;
        setContainerWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Extract normalized Before & After passage slices
  const beforePitch: PitchFrame[] = useMemo(
    () =>
      beforeAnalysis.pitchSeries.filter(
        (p) => p.time >= beforeStart && p.time <= beforeEnd && p.cents !== null
      ),
    [beforeAnalysis.pitchSeries, beforeStart, beforeEnd]
  );

  const afterPitch: PitchFrame[] = useMemo(
    () => afterAnalysis.pitchSeries.filter((p) => p.cents !== null),
    [afterAnalysis.pitchSeries]
  );

  const beforeHarm: TimePoint[] = useMemo(
    () =>
      beforeAnalysis.harmonicStabilitySeries.filter(
        (p) => p.time >= beforeStart && p.time <= beforeEnd
      ),
    [beforeAnalysis.harmonicStabilitySeries, beforeStart, beforeEnd]
  );

  const afterHarm: TimePoint[] = useMemo(
    () => afterAnalysis.harmonicStabilitySeries,
    [afterAnalysis.harmonicStabilitySeries]
  );

  const beforeOnsets: OnsetEvent[] = useMemo(
    () => beforeAnalysis.onsets.filter((o) => o.time >= beforeStart && o.time <= beforeEnd),
    [beforeAnalysis.onsets, beforeStart, beforeEnd]
  );

  const afterOnsets: OnsetEvent[] = useMemo(() => afterAnalysis.onsets, [afterAnalysis.onsets]);

  const useCentPitchMode = mode === 'solo' || (beforePitch.length >= 10 && afterPitch.length >= 10);

  // Summary stats for each tab (including exact average beat timing error in ms!)
  const rhythmSummary = useMemo(() => {
    const beatPeriod = 60 / Math.max(48, targetBpm);
    const avgErrMs = (onsets: OnsetEvent[], anchor: number) => {
      if (onsets.length < 2) return null;
      let sum = 0;
      let cnt = 0;
      for (const o of onsets) {
        const rel = (o.time - anchor) / beatPeriod;
        if (rel < -0.05) continue;
        const nearest = Math.round(rel * 2) / 2;
        sum += Math.abs((rel - nearest) * beatPeriod * 1000);
        cnt++;
      }
      return cnt > 0 ? Math.round(sum / cnt) : null;
    };
    const bMs = avgErrMs(beforeOnsets, beforeOnsets[0]?.time ?? beforeStart);
    const aMs = avgErrMs(afterOnsets, afterOnsets[0]?.time ?? 0);
    return { bMs, aMs };
  }, [beforeOnsets, afterOnsets, beforeStart, targetBpm]);

  // Interactive hover comparison readout (Before vs After at same relative timeline ratio)
  const hoverInfo = useMemo(() => {
    if (hoverRatio === null) return null;
    const pctLabel = `進度 ${Math.round(hoverRatio * 100)}%`;

    if (activeTab === 'pitch') {
      if (useCentPitchMode && beforePitch.length > 0 && afterPitch.length > 0) {
        const bT = beforeStart + hoverRatio * Math.max(0.2, beforeEnd - beforeStart);
        const aS = afterPitch[0]?.time ?? 0;
        const aE = afterPitch[afterPitch.length - 1]?.time ?? afterAnalysis.metrics.duration;
        const aT = aS + hoverRatio * Math.max(0.2, aE - aS);

        const nearest = (arr: PitchFrame[], t: number) => {
          let best = arr[0];
          let d = Infinity;
          for (const p of arr) {
            const dist = Math.abs(p.time - t);
            if (dist < d) {
              d = dist;
              best = p;
            }
          }
          return d <= 0.6 ? best : null;
        };

        const bp = nearest(beforePitch, bT);
        const ap = nearest(afterPitch, aT);
        const fmtP = (p: PitchFrame | null) => {
          if (!p || p.cents === null) return '—';
          const c = p.cents;
          const dir = Math.abs(c) <= 8 ? '準' : c > 0 ? '偏高' : '偏低';
          return `${p.noteName ?? ''} ${p.freq ? `${p.freq.toFixed(0)}Hz ` : ''}(${c >= 0 ? '+' : ''}${c.toFixed(0)}c ${dir})`;
        };
        return `${pctLabel} ｜ 練習前：${fmtP(bp)}  →  練習後：${fmtP(ap)}`;
      }
      const bIdx = Math.min(beforeHarm.length - 1, Math.floor(hoverRatio * beforeHarm.length));
      const aIdx = Math.min(afterHarm.length - 1, Math.floor(hoverRatio * afterHarm.length));
      const bv = beforeHarm[bIdx]?.value;
      const av = afterHarm[aIdx]?.value;
      return `${pctLabel} ｜ 和聲純淨度：練習前 ${bv ? Math.round(bv) : '—'} 分 → 練習後 ${av ? Math.round(av) : '—'} 分`;
    }

    if (activeTab === 'rhythm') {
      const beatPeriod = 60 / Math.max(48, targetBpm);
      const bDur = Math.max(1, beforeEnd - beforeStart);
      const aFirst = afterOnsets[0]?.time ?? 0;
      const aLast = afterOnsets[afterOnsets.length - 1]?.time ?? afterAnalysis.metrics.duration;
      const totalBeats = Math.max(4, Math.ceil(Math.max(bDur, Math.max(1, aLast - aFirst), beatPeriod * 4) / beatPeriod));
      const targetBeat = hoverRatio * totalBeats;

      const findBeatErr = (onsets: OnsetEvent[], anchor: number) => {
        let bestErr: number | null = null;
        let bestDist = 0.65;
        for (const o of onsets) {
          const bf = (o.time - anchor) / beatPeriod;
          const dist = Math.abs(bf - targetBeat);
          if (dist < bestDist) {
            bestDist = dist;
            const nearestSub = Math.round(bf * 2) / 2;
            bestErr = (bf - nearestSub) * beatPeriod * 1000;
          }
        }
        if (bestErr === null) return '—';
        if (Math.abs(bestErr) <= 30) return `穩拍 (${Math.round(bestErr)}ms)`;
        return bestErr < 0 ? `趕拍 ${Math.round(bestErr)}ms` : `拖拍 +${Math.round(bestErr)}ms`;
      };

      const bTxt = findBeatErr(beforeOnsets, beforeOnsets[0]?.time ?? beforeStart);
      const aTxt = findBeatErr(afterOnsets, aFirst);
      return `第 ${Math.max(1, Math.round(targetBeat + 1))} 拍附近 ｜ 練習前：${bTxt}  →  練習後：${aTxt}`;
    }

    return `${pctLabel} ｜ 上方（紅）：練習前強弱波形 · 下方（綠）：練習後強弱波形`;
  }, [
    hoverRatio,
    activeTab,
    useCentPitchMode,
    beforePitch,
    afterPitch,
    beforeHarm,
    afterHarm,
    beforeOnsets,
    afterOnsets,
    beforeStart,
    beforeEnd,
    targetBpm,
    afterAnalysis.metrics.duration,
  ]);

  const pitchSummary = useMemo(() => {
    if (useCentPitchMode && beforePitch.length > 0 && afterPitch.length > 0) {
      const bAvg =
        beforePitch.reduce((s, p) => s + Math.abs(p.cents ?? 0), 0) / beforePitch.length;
      const aAvg = afterPitch.reduce((s, p) => s + Math.abs(p.cents ?? 0), 0) / afterPitch.length;
      const bIn =
        (beforePitch.filter((p) => Math.abs(p.cents ?? 0) <= 10).length / beforePitch.length) * 100;
      const aIn =
        (afterPitch.filter((p) => Math.abs(p.cents ?? 0) <= 10).length / afterPitch.length) * 100;
      return {
        labelA: `平均偏差：±${bAvg.toFixed(1)}c → ±${aAvg.toFixed(1)}c`,
        labelB: `綠帶準音率：${Math.round(bIn)}% → ${Math.round(aIn)}%`,
      };
    }
    const bHarmAvg =
      beforeHarm.length > 0
        ? beforeHarm.reduce((s, p) => s + p.value, 0) / beforeHarm.length
        : beforeAnalysis.metrics.scores.intonation;
    const aHarmAvg =
      afterHarm.length > 0
        ? afterHarm.reduce((s, p) => s + p.value, 0) / afterHarm.length
        : afterAnalysis.metrics.scores.intonation;
    return {
      labelA: `和聲純淨度：${Math.round(bHarmAvg)} 分 → ${Math.round(aHarmAvg)} 分`,
      labelB: '曲線越高代表泛音越乾淨無拍頻',
    };
  }, [useCentPitchMode, beforePitch, afterPitch, beforeHarm, afterHarm, beforeAnalysis, afterAnalysis]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    const w = rect.width;
    const h = rect.height;
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, w, h);

    const padL = 56;
    const padR = 16;
    const padT = 18;
    const padB = 22;
    const plotW = Math.max(20, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    if (activeTab === 'pitch') {
      if (useCentPitchMode) {
        // Overlaid ±45 cents Intonation Band: Before (dashed rose) vs After (solid emerald)
        const maxC = 45;
        const yOf = (c: number) =>
          padT + plotH * (0.5 - Math.max(-maxC, Math.min(maxC, c)) / (2 * maxC));

        // Sharp (>+8c) soft rose zone, ±8c conservatory safe band, Flat (<-8c) soft sky zone
        const yTop8 = yOf(8);
        const yBot8 = yOf(-8);
        ctx.fillStyle = 'rgba(244, 63, 94, 0.055)';
        ctx.fillRect(padL, padT, plotW, yTop8 - padT);
        ctx.fillStyle = 'rgba(16, 185, 129, 0.15)';
        ctx.fillRect(padL, yTop8, plotW, yBot8 - yTop8);
        ctx.fillStyle = 'rgba(56, 189, 248, 0.055)';
        ctx.fillRect(padL, yBot8, plotW, padT + plotH - yBot8);

        // Horizontal guides
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
        ctx.lineWidth = 1;
        [-30, -15, 15, 30].forEach((c) => {
          const y = yOf(c);
          ctx.beginPath();
          ctx.moveTo(padL, y);
          ctx.lineTo(w - padR, y);
          ctx.stroke();
        });

        // 0c center line
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(padL, yOf(0));
        ctx.lineTo(w - padR, yOf(0));
        ctx.stroke();
        ctx.setLineDash([]);

        // Labels
        ctx.fillStyle = '#94a3b8';
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText('偏高 +45c', padL - 6, padT + 4);
        ctx.fillStyle = '#34d399';
        ctx.fillText('準 0c', padL - 6, yOf(0));
        ctx.fillStyle = '#94a3b8';
        ctx.fillText('偏低 -45c', padL - 6, padT + plotH - 4);

        const drawPitchCurve = (
          frames: PitchFrame[],
          tStart: number,
          tEnd: number,
          stroke: string,
          dashed: boolean
        ) => {
          if (frames.length < 2) return;
          const span = Math.max(0.2, tEnd - tStart);
          const maxGapSec = Math.max(0.45, span * 0.08);
          ctx.save();
          ctx.strokeStyle = stroke;
          ctx.lineWidth = dashed ? 1.8 : 2.4;
          if (dashed) ctx.setLineDash([5, 4]);
          ctx.beginPath();
          let started = false;
          let prevTime = -999;
          for (let i = 0; i < frames.length; i++) {
            const c = frames[i].cents;
            if (c === null) {
              started = false;
              continue;
            }
            const x = padL + Math.max(0, Math.min(1, (frames[i].time - tStart) / span)) * plotW;
            const y = yOf(c);
            if (!started || frames[i].time - prevTime > maxGapSec) {
              ctx.moveTo(x, y);
              started = true;
            } else {
              ctx.lineTo(x, y);
            }
            prevTime = frames[i].time;
          }
          ctx.stroke();
          ctx.restore();
        };

        const aStart = afterPitch[0]?.time ?? 0;
        const aEnd = afterPitch[afterPitch.length - 1]?.time ?? afterAnalysis.metrics.duration;
        drawPitchCurve(beforePitch, beforeStart, beforeEnd, 'rgba(251, 113, 133, 0.78)', true);
        drawPitchCurve(afterPitch, aStart, aEnd, '#34d399', false);
      } else {
        // Ensemble Harmonic Purity Overlay (20..100)
        const yOf = (v: number) => padT + plotH * (1 - (Math.max(20, Math.min(100, v)) - 20) / 80);
        ctx.fillStyle = 'rgba(16, 185, 129, 0.12)';
        ctx.fillRect(padL, yOf(100), plotW, yOf(75) - yOf(100));

        ctx.fillStyle = '#94a3b8';
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText('透明 100', padL - 6, padT + 4);
        ctx.fillStyle = '#34d399';
        ctx.fillText('基準 75', padL - 6, yOf(75));
        ctx.fillStyle = '#94a3b8';
        ctx.fillText('毛躁 20', padL - 6, padT + plotH - 4);

        const drawHarm = (pts: TimePoint[], tS: number, tE: number, color: string, dashed: boolean) => {
          if (pts.length < 2) return;
          const span = Math.max(0.2, tE - tS);
          ctx.save();
          ctx.strokeStyle = color;
          ctx.lineWidth = dashed ? 1.8 : 2.5;
          if (dashed) ctx.setLineDash([5, 4]);
          ctx.beginPath();
          pts.forEach((p, idx) => {
            const x = padL + Math.max(0, Math.min(1, (p.time - tS) / span)) * plotW;
            const y = yOf(p.value);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.stroke();
          ctx.restore();
        };

        const aS = afterHarm[0]?.time ?? 0;
        const aE = afterHarm[afterHarm.length - 1]?.time ?? afterAnalysis.metrics.duration;
        drawHarm(beforeHarm, beforeStart, beforeEnd, 'rgba(251, 113, 133, 0.8)', true);
        drawHarm(afterHarm, aS, aE, '#34d399', false);
      }
    } else if (activeTab === 'rhythm') {
      // Beat Grid Alignment Ruler: Top lane = Before onsets, Bottom lane = After onsets
      const beatPeriod = 60 / Math.max(48, targetBpm);
      const bDur = Math.max(1, beforeEnd - beforeStart);
      const aFirst = afterOnsets[0]?.time ?? 0;
      const aLast = afterOnsets[afterOnsets.length - 1]?.time ?? afterAnalysis.metrics.duration;
      const aDur = Math.max(1, aLast - aFirst);
      const displaySec = Math.max(bDur, aDur, beatPeriod * 4);
      const totalBeats = Math.max(4, Math.ceil(displaySec / beatPeriod));

      const xOfBeat = (beatPos: number) => padL + (beatPos / totalBeats) * plotW;
      const laneBeforeY = padT + plotH * 0.28;
      const laneAfterY = padT + plotH * 0.74;

      // Vertical steady beat grid lines
      for (let b = 0; b <= totalBeats; b++) {
        const x = xOfBeat(b);
        const isBar = b % 2 === 0;
        ctx.strokeStyle = isBar ? 'rgba(148, 163, 184, 0.32)' : 'rgba(148, 163, 184, 0.13)';
        ctx.lineWidth = isBar ? 1.2 : 1;
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, padT + plotH);
        ctx.stroke();
        if (isBar && totalBeats <= 40) {
          ctx.fillStyle = '#64748b';
          ctx.font = '9px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.fillText(`${b + 1}`, x, padT + plotH + 12);
        }
      }

      // Horizontal lane rails
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
      ctx.beginPath();
      ctx.moveTo(padL, laneBeforeY);
      ctx.lineTo(w - padR, laneBeforeY);
      ctx.moveTo(padL, laneAfterY);
      ctx.lineTo(w - padR, laneAfterY);
      ctx.stroke();

      ctx.font = '11px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fb7185';
      ctx.fillText('練習前', padL - 8, laneBeforeY);
      ctx.fillStyle = '#34d399';
      ctx.fillText('練習後', padL - 8, laneAfterY);

      const drawOnsetLane = (onsets: OnsetEvent[], anchorT: number, y: number, isAfter: boolean) => {
        for (const o of onsets) {
          const relSec = o.time - anchorT;
          if (relSec < -0.05) continue;
          const beatFloat = relSec / beatPeriod;
          if (beatFloat > totalBeats) continue;
          const nearestSub = Math.round(beatFloat * 2) / 2; // snap to quarter or eighth grid
          const errBeats = beatFloat - nearestSub;
          const errMs = Math.abs(errBeats * beatPeriod * 1000);
          const x = xOfBeat(beatFloat);

          // Unified color language: emerald = tight, orange = rushing (left), sky = dragging (right)
          const isTight = errMs <= 30;
          const isRush = errBeats < 0;
          const color = isTight
            ? isAfter
              ? '#34d399'
              : '#6ee7b7'
            : isRush
            ? '#fb923c'
            : '#38bdf8';

          // Horizontal drift connector to nearest grid line if off-beat
          if (!isTight) {
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.lineTo(xOfBeat(nearestSub), y);
            ctx.stroke();
          }

          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(x, y, isAfter ? 4.5 : 4, 0, Math.PI * 2);
          ctx.fill();
        }
      };

      const bAnchor = beforeOnsets[0]?.time ?? beforeStart;
      drawOnsetLane(beforeOnsets, bAnchor, laneBeforeY, false);
      drawOnsetLane(afterOnsets, aFirst, laneAfterY, true);
    } else {
      // Split Synchronized Waveform: Top = Before (soft rose-slate), Bottom = After (crisp cyan-emerald)
      const bins = Math.min(260, Math.max(80, Math.floor(plotW / 2.5)));
      const beforeSamples = beforeAudioBuffer
        ? sliceActiveWindow(beforeAudioBuffer, beforeStart, beforeEnd)
        : new Float32Array(0);
      const afterSamples = afterAudioBuffer
        ? trimSilenceSlice(afterAudioBuffer.getChannelData(0), afterAudioBuffer.sampleRate)
        : new Float32Array(0);

      const bPeaks = computePeaks(beforeSamples, bins);
      const aPeaks = computePeaks(afterSamples, bins);

      const topMidY = padT + plotH * 0.25;
      const botMidY = padT + plotH * 0.75;
      const maxAmpH = plotH * 0.21;

      // Divider
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
      ctx.beginPath();
      ctx.moveTo(padL, padT + plotH / 2);
      ctx.lineTo(w - padR, padT + plotH / 2);
      ctx.stroke();

      ctx.font = '11px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fb7185';
      ctx.fillText('練習前', padL - 8, topMidY);
      ctx.fillStyle = '#34d399';
      ctx.fillText('練習後', padL - 8, botMidY);

      const barW = Math.max(1.5, plotW / bins - 0.8);
      for (let i = 0; i < bins; i++) {
        const x = padL + (i / bins) * plotW;
        const bh = Math.max(1.5, bPeaks[i] * maxAmpH);
        const ah = Math.max(1.5, aPeaks[i] * maxAmpH);

        ctx.fillStyle = 'rgba(251, 113, 133, 0.65)';
        ctx.fillRect(x, topMidY - bh, barW, bh * 2);

        ctx.fillStyle = 'rgba(52, 211, 153, 0.85)';
        ctx.fillRect(x, botMidY - ah, barW, ah * 2);
      }
    }
  }, [
    activeTab,
    useCentPitchMode,
    beforePitch,
    afterPitch,
    beforeHarm,
    afterHarm,
    beforeOnsets,
    afterOnsets,
    beforeAudioBuffer,
    afterAudioBuffer,
    beforeStart,
    beforeEnd,
    targetBpm,
    afterAnalysis.metrics.duration,
    containerWidth,
  ]);

  return (
    <div className="mt-4 rounded-2xl border border-slate-800 bg-[#0d121d] p-4">
      {/* 3 Sub-Tabs: [音準對比] [節奏對比] [波形對比] */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-[#080b12] p-1 text-xs">
          {[
            { key: 'pitch' as CompareTab, label: '音準對比', icon: AudioWaveform },
            { key: 'rhythm' as CompareTab, label: '節奏對比', icon: Radio },
            { key: 'waveform' as CompareTab, label: '波形對比', icon: Activity },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-bold transition cursor-pointer ${
                  active
                    ? 'bg-emerald-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Color Legend */}
        <div className="flex items-center gap-4 text-[11px] text-slate-300">
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4 border-t-2 border-dashed border-rose-400" />
            練習前
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-1 w-4 rounded-full bg-emerald-400" />
            練習後
          </span>
        </div>
      </div>

      {/* Persistent Hover Comparison Readout (fixed height — zero layout jump!) */}
      <div className="mb-2 flex min-h-[30px] items-center gap-1.5 rounded-lg border border-slate-800 bg-[#080b12] px-2.5 py-1.5 font-mono-num text-[11px]">
        <Crosshair className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span className={`truncate ${hoverInfo ? 'text-amber-200' : 'text-slate-400'}`}>
          {hoverInfo ?? '滑鼠移過或手指滑動圖表，即時比對練習前 vs 練習後的實測頻率與拍點毫秒差'}
        </span>
      </div>

      {/* High-DPI Comparison Canvas with Interactive Hover Crosshair */}
      <div
        ref={canvasWrapRef}
        className="relative overflow-hidden rounded-xl border border-slate-800 select-none"
      >
        <canvas
          ref={canvasRef}
          className="block h-[178px] w-full cursor-crosshair"
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const plotW = Math.max(1, rect.width - 56 - 16);
            const rel = (e.clientX - rect.left - 56) / plotW;
            setHoverRatio(Math.max(0, Math.min(1, rel)));
          }}
          onPointerLeave={() => setHoverRatio(null)}
        />
        {hoverRatio !== null && containerWidth > 0 && (
          <div
            style={{ left: `${56 + hoverRatio * Math.max(1, containerWidth - 56 - 16)}px` }}
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-amber-300/70"
          />
        )}
      </div>

      {/* Plain-Language Takeaway Footer */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 font-mono-num text-[11px] text-slate-300">
        {activeTab === 'pitch' && (
          <>
            <span className="text-emerald-300 font-semibold">{pitchSummary.labelA}</span>
            <span className="text-slate-400">{pitchSummary.labelB}（滑鼠移過可比對前後 Hz）</span>
          </>
        )}
        {activeTab === 'rhythm' && (
          <>
            <span className="text-emerald-300 font-semibold">
              {rhythmSummary.bMs !== null && rhythmSummary.aMs !== null
                ? `平均拍點誤差：±${rhythmSummary.bMs}ms → ±${rhythmSummary.aMs}ms · `
                : ''}
              速度漂移：±{beforeAnalysis.metrics.maxDriftPct}% → ±{afterAnalysis.metrics.maxDriftPct}% · 顆粒變異 CV：{beforeAnalysis.metrics.ioiEvennessCv}% → {afterAnalysis.metrics.ioiEvennessCv}%
            </span>
            <span className="text-slate-400">綠點貼線＝穩拍 · 橘點偏左＝趕拍 · 藍點偏右＝拖拍</span>
          </>
        )}
        {activeTab === 'waveform' && (
          <>
            <span className="text-emerald-300 font-semibold">
              動態寬度：{beforeAnalysis.metrics.dynamicRangeDb} dB → {afterAnalysis.metrics.dynamicRangeDb} dB · 起音清晰度：{beforeAnalysis.metrics.attackClarityScore} → {afterAnalysis.metrics.attackClarityScore}
            </span>
            <span className="text-slate-400">比較上下波形：強弱粗細變化更明顯、顆粒切分更俐落</span>
          </>
        )}
      </div>
    </div>
  );
});
