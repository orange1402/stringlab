import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AudioWaveform,
  Crosshair,
  Layers,
  Play,
  Radio,
} from 'lucide-react';
import {
  AnalysisResult,
  MeasureAlignment,
  OnsetEvent,
  PitchFrame,
  PracticeMission,
  TimePoint,
} from '../types/analysis';
import { formatTimePrecise } from '../audio/intonation';

type DiagTab = 'dual' | 'pitch' | 'rhythm';

interface VisualPitchRhythmPanelProps {
  analysis: AnalysisResult;
  measureAlignments: MeasureAlignment[];
  missions?: PracticeMission[];
  selectedMissionId?: string | null;
  windowStart?: number;
  windowEnd?: number;
  currentTime: number;
  isPlaying: boolean;
  title?: string;
  subtitle?: string;
  onSeek?: (timeSec: number, autoPlay?: boolean) => void;
}

interface HotspotItem {
  id: string;
  kind: 'sharp' | 'flat' | 'rush' | 'drag';
  time: number;
  measureNumber: number | null;
  label: string;
  detail: string;
  severity: number;
}

interface OnsetTimingPoint {
  time: number;
  errMs: number; // negative = early (rushing), positive = late (dragging)
  nearestBeatTime: number;
  measureNumber: number | null;
}

const PAD_L = 62;
const PAD_R = 16;

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function findMeasureAtTime(
  alignments: MeasureAlignment[],
  t: number
): MeasureAlignment | null {
  if (alignments.length === 0) return null;
  let lo = 0;
  let hi = alignments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const m = alignments[mid];
    if (t < m.startTime) {
      hi = mid - 1;
    } else if (t > m.endTime) {
      lo = mid + 1;
    } else {
      return m;
    }
  }
  const idx = Math.max(0, Math.min(alignments.length - 1, lo));
  return alignments[idx];
}

function findNearestByTime<T extends { time: number }>(
  arr: T[],
  targetTime: number,
  maxDistSec: number
): T | null {
  if (arr.length === 0) return null;
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].time < targetTime) lo = mid + 1;
    else hi = mid;
  }
  let best = arr[lo];
  let bestD = Math.abs(best.time - targetTime);
  if (lo > 0) {
    const prev = arr[lo - 1];
    const d = Math.abs(prev.time - targetTime);
    if (d < bestD) {
      best = prev;
      bestD = d;
    }
  }
  return bestD <= maxDistSec ? best : null;
}

/**
 * Interactive Frequency (Intonation) & Rhythm (Timing/Beat Grid) Visual Comparator.
 * Shows students *exact* places where pitch went sharp/flat (with Hz vs target Hz)
 * and where rhythm rushed/dragged (with ms offset & BPM drift), with 1-click jump-to-listen.
 */
export const VisualPitchRhythmPanel: React.FC<VisualPitchRhythmPanelProps> = React.memo(({
  analysis,
  measureAlignments,
  missions = [],
  selectedMissionId = null,
  windowStart = 0,
  windowEnd,
  currentTime,
  isPlaying,
  title = '頻率 × 節奏比對',
  subtitle = '滑過看數值，點偏差處試聽',
  onSeek,
}) => {
  const [activeTab, setActiveTab] = useState<DiagTab>('dual');
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [hoverXRatio, setHoverXRatio] = useState<number | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const startSec = Math.max(0, windowStart);
  const endSec = Math.max(
    startSec + 0.5,
    windowEnd !== undefined ? Math.min(analysis.metrics.duration, windowEnd) : analysis.metrics.duration
  );
  const spanSec = Math.max(0.5, endSec - startSec);
  const isZoomedPassage = spanSec < analysis.metrics.duration * 0.75;

  // Responsive HiDPI width observer (never triggers on height changes!)
  useEffect(() => {
    const el = wrapRef.current;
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

  // Slice data to [startSec, endSec]
  const pitchFrames: PitchFrame[] = useMemo(
    () =>
      analysis.pitchSeries.filter(
        (p) => p.time >= startSec && p.time <= endSec && p.cents !== null && p.freq !== null
      ),
    [analysis.pitchSeries, startSec, endSec]
  );

  const harmSeries: TimePoint[] = useMemo(
    () =>
      analysis.harmonicStabilitySeries.filter(
        (p) => p.time >= startSec && p.time <= endSec
      ),
    [analysis.harmonicStabilitySeries, startSec, endSec]
  );

  const driftSeries: TimePoint[] = useMemo(
    () => analysis.driftPctSeries.filter((p) => p.time >= startSec && p.time <= endSec),
    [analysis.driftPctSeries, startSec, endSec]
  );

  const bpmSeries: TimePoint[] = useMemo(
    () => analysis.bpmSeries.filter((p) => p.time >= startSec && p.time <= endSec),
    [analysis.bpmSeries, startSec, endSec]
  );

  const windowMeasures: MeasureAlignment[] = useMemo(
    () => measureAlignments.filter((m) => m.endTime >= startSec && m.startTime <= endSec),
    [measureAlignments, startSec, endSec]
  );

  const windowOnsets: OnsetEvent[] = useMemo(
    () => analysis.onsets.filter((o) => o.time >= startSec && o.time <= endSec),
    [analysis.onsets, startSec, endSec]
  );

  // Build phase-locked beat grid & measure each student onset's early/late ms error
  // Uses measure-local pulse when score-aligned, or phrase-local phase-locking on long audio-only files
  // so breaths / ritardando never cause permanent half-beat phase drift across a 3-minute piece!
  const { beatGridTimes, onsetTimings, medianBpm } = useMemo(() => {
    const baseBpm = Math.max(45, analysis.metrics.medianBpm || 120);
    const beatPeriod = 60 / baseBpm;
    const grid: number[] = [];

    if (windowMeasures.length >= 2) {
      // Score-aligned beat grid: exact beats inside every aligned measure
      for (const m of windowMeasures) {
        const mDur = Math.max(0.25, m.endTime - m.startTime);
        const estBeats = m.beatsPerMeasure
          ? Math.max(1, Math.round(m.beatsPerMeasure))
          : Math.max(1, Math.min(8, Math.round((m.expectedBpm / 60) * mDur)));
        for (let b = 0; b < estBeats; b++) {
          const t = m.startTime + (b / estBeats) * mDur;
          if (t >= startSec && t <= endSec) grid.push(t);
        }
      }

      const timings: OnsetTimingPoint[] = windowOnsets.map((o) => {
        const m = findMeasureAtTime(windowMeasures, o.time);
        if (m && m.endTime > m.startTime) {
          const mDur = Math.max(0.25, m.endTime - m.startTime);
          const beatsInBar = m.beatsPerMeasure
            ? Math.max(1, m.beatsPerMeasure)
            : Math.max(1, Math.min(8, Math.round((m.expectedBpm / 60) * mDur)));
          const localPeriod = mDur / beatsInBar;
          const relBeat = (o.time - m.startTime) / localPeriod;

          // When the score provides exact written note onset beat offsets (e.g. 16th notes 0, 0.25, 0.5, 0.75...),
          // snap directly to the nearest written onset beat so 16th-note runs are NEVER falsely penalized!
          let expectedT = o.time;
          if (m.onsetBeats && m.onsetBeats.length > 0) {
            let bestBeat = m.onsetBeats[0];
            let bestD = Math.abs(relBeat - bestBeat);
            for (let k = 1; k < m.onsetBeats.length; k++) {
              const d = Math.abs(relBeat - m.onsetBeats[k]);
              if (d < bestD) {
                bestD = d;
                bestBeat = m.onsetBeats[k];
              }
            }
            // Also check downbeat of next bar (beatsInBar)
            if (Math.abs(relBeat - beatsInBar) < bestD) {
              bestBeat = beatsInBar;
            }
            expectedT = m.startTime + bestBeat * localPeriod;
          } else {
            const subDiv = localPeriod >= 0.36 ? 4 : 2;
            const nearestSub = Math.round(relBeat * subDiv) / subDiv;
            expectedT = m.startTime + nearestSub * localPeriod;
          }

          const errMs = (o.time - expectedT) * 1000;
          return {
            time: o.time,
            errMs,
            nearestBeatTime: expectedT,
            measureNumber: m.measureNumber,
          };
        }
        return {
          time: o.time,
          errMs: 0,
          nearestBeatTime: o.time,
          measureNumber: null,
        };
      });

      return { beatGridTimes: grid, onsetTimings: timings, medianBpm: baseBpm };
    }

    // Audio-only mode: single anchor for short passages (<=20s), phrase-local anchor (~8s chunks) for full pieces
    const chunkSec = spanSec <= 20 ? spanSec + 1 : 8.0;
    const anchorForTime = (t: number): number => {
      if (spanSec <= 20) return windowOnsets[0]?.time ?? startSec;
      const chunkIdx = Math.floor((t - startSec) / chunkSec);
      const chunkStart = startSec + chunkIdx * chunkSec;
      const firstInChunk = windowOnsets.find(
        (o) => o.time >= chunkStart && o.time < chunkStart + chunkSec
      );
      return firstInChunk?.time ?? chunkStart;
    };

    const numChunks = Math.max(1, Math.ceil(spanSec / chunkSec));
    for (let c = 0; c < numChunks; c++) {
      const cStart = startSec + c * chunkSec;
      const cEnd = Math.min(endSec, cStart + chunkSec);
      const anchor = anchorForTime(cStart + 0.01);
      const firstIdx = Math.ceil((cStart - anchor) / beatPeriod);
      const lastIdx = Math.floor((cEnd - anchor) / beatPeriod);
      for (let k = firstIdx; k <= lastIdx; k++) {
        const t = anchor + k * beatPeriod;
        if (t >= cStart && t <= cEnd) grid.push(t);
      }
    }

    const timings: OnsetTimingPoint[] = windowOnsets.map((o) => {
      const anchor = anchorForTime(o.time);
      const rel = (o.time - anchor) / beatPeriod;
      const nearestSub = Math.round(rel * 2) / 2;
      const expectedT = anchor + nearestSub * beatPeriod;
      const errMs = (o.time - expectedT) * 1000;
      return {
        time: o.time,
        errMs,
        nearestBeatTime: expectedT,
        measureNumber: null,
      };
    });

    return { beatGridTimes: grid, onsetTimings: timings, medianBpm: baseBpm };
  }, [analysis.metrics.medianBpm, windowOnsets, windowMeasures, startSec, endSec, spanSec]);

  // Extract Top 4 clickable visual hotspots (worst sharp/flat & rush/drag spots)
  const hotspots: HotspotItem[] = useMemo(() => {
    const out: HotspotItem[] = [];
    const minSepSec = Math.max(1.2, spanSec * 0.12);

    // 1. Pitch hotspots (|cents| between 11c and 42c, high clarity >= 0.85, confirmed by neighboring frame to reject single-frame chord glitches!)
    const pitchCand = pitchFrames
      .map((p, idx) => ({ p, idx }))
      .filter(({ p, idx }) => {
        if (p.cents === null || p.clarity < 0.85) return false;
        const absC = Math.abs(p.cents);
        if (absC < 11 || absC > 42) return false;
        // Require at least one neighbor within 0.45s leaning the same direction
        const prev = idx > 0 ? pitchFrames[idx - 1] : null;
        const next = idx + 1 < pitchFrames.length ? pitchFrames[idx + 1] : null;
        const sameDir = (nb: PitchFrame | null) =>
          nb !== null &&
          nb.cents !== null &&
          Math.abs(nb.time - p.time) <= 0.45 &&
          Math.sign(nb.cents) === Math.sign(p.cents!) &&
          Math.abs(nb.cents) >= 7;
        return sameDir(prev) || sameDir(next);
      })
      .sort((a, b) => Math.abs(b.p.cents ?? 0) - Math.abs(a.p.cents ?? 0))
      .map((x) => x.p);

    let pitchAdded = 0;
    for (const p of pitchCand) {
      if (pitchAdded >= 2) break;
      if (out.some((h) => Math.abs(h.time - p.time) < minSepSec)) continue;
      const c = p.cents as number;
      const m = findMeasureAtTime(windowMeasures, p.time);
      const loc = m ? `m.${m.measureNumber}` : formatTimePrecise(p.time);
      out.push({
        id: `hp-p-${p.time.toFixed(2)}`,
        kind: c > 0 ? 'sharp' : 'flat',
        time: p.time,
        measureNumber: m?.measureNumber ?? null,
        label: `${loc} ${p.noteName ?? ''} ${c > 0 ? `+${Math.round(c)}c 偏高` : `${Math.round(c)}c 偏低`}`,
        detail: `${p.freq?.toFixed(1) ?? ''} Hz`,
        severity: Math.abs(c),
      });
      pitchAdded++;
    }

    // 2. Rhythm hotspots (BPM drift >= 4.0% OR onset offset >= 42ms, strictly excluding rit. & accel. measures!)
    const rhythmAddedList: HotspotItem[] = [];
    if (windowMeasures.length >= 2) {
      const mCand = windowMeasures
        .filter((m) => !m.hasRit && !m.hasAccel && Math.abs(m.tempoDriftPct) >= 4.0)
        .sort((a, b) => Math.abs(b.tempoDriftPct) - Math.abs(a.tempoDriftPct));
      for (const m of mCand) {
        if (rhythmAddedList.length >= 2) break;
        const midT = (m.startTime + m.endTime) / 2;
        if (rhythmAddedList.some((h) => Math.abs(h.time - midT) < minSepSec)) continue;
        const isRush = m.tempoDriftPct > 0;
        rhythmAddedList.push({
          id: `hp-rm-${m.measureNumber}`,
          kind: isRush ? 'rush' : 'drag',
          time: m.startTime,
          measureNumber: m.measureNumber,
          label: `m.${m.measureNumber} ${isRush ? `趕拍 +${m.tempoDriftPct.toFixed(1)}%` : `拖拍 ${m.tempoDriftPct.toFixed(1)}%`}`,
          detail: `${m.actualBpm} BPM`,
          severity: Math.abs(m.tempoDriftPct),
        });
      }
    }

    if (rhythmAddedList.length < 2) {
      const driftCand = driftSeries
        .filter((d) => Math.abs(d.value) >= 3.0)
        .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
      for (const d of driftCand) {
        if (rhythmAddedList.length >= 2) break;
        if (rhythmAddedList.some((h) => Math.abs(h.time - d.time) < minSepSec)) continue;
        const m = findMeasureAtTime(windowMeasures, d.time);
        if (m?.hasRit || m?.hasAccel) continue;
        const isRush = d.value > 0;
        const loc = m ? `m.${m.measureNumber}` : formatTimePrecise(d.time);
        rhythmAddedList.push({
          id: `hp-rd-${d.time.toFixed(2)}`,
          kind: isRush ? 'rush' : 'drag',
          time: d.time,
          measureNumber: m?.measureNumber ?? null,
          label: `${loc} ${isRush ? `趕拍 +${d.value.toFixed(1)}%` : `拖拍 ${d.value.toFixed(1)}%`}`,
          detail: '',
          severity: Math.abs(d.value),
        });
      }
    }

    if (rhythmAddedList.length < 2) {
      const onsetCand = onsetTimings
        .filter((o) => Math.abs(o.errMs) >= 38)
        .sort((a, b) => Math.abs(b.errMs) - Math.abs(a.errMs));
      for (const o of onsetCand) {
        if (rhythmAddedList.length >= 2) break;
        if (rhythmAddedList.some((h) => Math.abs(h.time - o.time) < minSepSec)) continue;
        const isRush = o.errMs < 0;
        const loc = o.measureNumber ? `m.${o.measureNumber}` : formatTimePrecise(o.time);
        rhythmAddedList.push({
          id: `hp-ro-${o.time.toFixed(2)}`,
          kind: isRush ? 'rush' : 'drag',
          time: o.time,
          measureNumber: o.measureNumber,
          label: `${loc} ${isRush ? `搶拍 ${Math.round(o.errMs)}ms` : `拖拍 +${Math.round(o.errMs)}ms`}`,
          detail: '',
          severity: Math.abs(o.errMs),
        });
      }
    }

    return [...out, ...rhythmAddedList].sort((a, b) => a.time - b.time);
  }, [pitchFrames, windowMeasures, driftSeries, onsetTimings, spanSec]);

  // Quick summary metrics for the current window
  const windowStats = useMemo(() => {
    const validPitch = pitchFrames.filter((p) => p.cents !== null && p.clarity >= 0.8);
    const tuneTol = analysis.mode === 'ensemble' ? 12 : 10;
    const inTuneCount = validPitch.filter((p) => Math.abs(p.cents as number) <= tuneTol).length;
    const sharpCount = validPitch.filter((p) => (p.cents as number) > tuneTol).length;
    const flatCount = validPitch.filter((p) => (p.cents as number) < -tuneTol).length;
    const inTunePct = validPitch.length > 0 ? Math.round((inTuneCount / validPitch.length) * 100) : null;

    const avgTimingMs =
      onsetTimings.length > 0
        ? Math.round(onsetTimings.reduce((s, o) => s + Math.abs(o.errMs), 0) / onsetTimings.length)
        : null;
    const steadyBeatPct =
      onsetTimings.length > 0
        ? Math.round((onsetTimings.filter((o) => Math.abs(o.errMs) <= 32).length / onsetTimings.length) * 100)
        : null;

    return { inTunePct, sharpCount, flatCount, avgTimingMs, steadyBeatPct, pitchCount: validPitch.length };
  }, [pitchFrames, onsetTimings, analysis.mode]);

  // Canvas height by view mode
  const canvasHeight = activeTab === 'dual' ? 276 : 220;

  // Draw static HiDPI diagnostic canvas (ZERO redraws during playback — playhead is CSS overlay!)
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
    const plotW = Math.max(40, w - PAD_L - PAD_R);

    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, w, h);

    const xOfTime = (t: number) => PAD_L + Math.max(0, Math.min(1, (t - startSec) / spanSec)) * plotW;

    // Helper: draw highlighted mission spans & measure barlines across a vertical band
    const drawSharedTimelineBg = (topY: number, bandH: number, drawMeasureLabels: boolean) => {
      // Subtle mission highlight bands (only in overview mode), with stronger spotlight on selected mission
      if (!isZoomedPassage && missions.length > 0) {
        missions.forEach((m) => {
          const x1 = xOfTime(m.start);
          const x2 = xOfTime(m.end);
          if (x2 > PAD_L && x1 < w - PAD_R) {
            const isSel = selectedMissionId === m.id;
            ctx.fillStyle = isSel ? 'rgba(245, 158, 11, 0.14)' : 'rgba(245, 158, 11, 0.05)';
            ctx.fillRect(x1, topY, Math.max(2, x2 - x1), bandH);
            if (isSel) {
              ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
              ctx.lineWidth = 1;
              ctx.strokeRect(x1, topY, Math.max(2, x2 - x1), bandH);
            }
          }
        });
      }

      // Measure barlines (when score is aligned) or time ticks
      if (windowMeasures.length > 0) {
        const step = Math.max(1, Math.ceil(windowMeasures.length / Math.max(6, Math.floor(plotW / 54))));
        ctx.font = '9px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        windowMeasures.forEach((m, idx) => {
          const x = xOfTime(m.startTime);
          if (x < PAD_L || x > w - PAD_R) return;
          const isLabeled = idx % step === 0;
          ctx.strokeStyle = isLabeled ? 'rgba(148, 163, 184, 0.16)' : 'rgba(148, 163, 184, 0.06)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, topY);
          ctx.lineTo(x, topY + bandH);
          ctx.stroke();

          if (m.hasRit || m.hasAccel) {
            ctx.fillStyle = 'rgba(148, 163, 184, 0.09)';
            ctx.fillRect(x, topY, Math.max(2, xOfTime(m.endTime) - x), bandH);
          }

          if (drawMeasureLabels && isLabeled && x < w - PAD_R - 24) {
            ctx.fillStyle = '#64748b';
            ctx.fillText(`m.${m.measureNumber}`, x + 3, topY + bandH + 4);
          }
        });
      } else {
        const numTicks = Math.max(4, Math.min(10, Math.floor(plotW / 80)));
        ctx.font = '9px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        for (let i = 0; i <= numTicks; i++) {
          const t = startSec + (i / numTicks) * spanSec;
          const x = xOfTime(t);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.09)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, topY);
          ctx.lineTo(x, topY + bandH);
          ctx.stroke();
          if (drawMeasureLabels && i > 0 && i < numTicks) {
            ctx.fillStyle = '#64748b';
            ctx.fillText(formatTimePrecise(t), x, topY + bandH + 4);
          }
        }
      }
    };

    // ===== LANE 1: FREQUENCY / INTONATION TRACK =====
    const drawPitchTrack = (topY: number, bandH: number, showBottomAxis: boolean) => {
      drawSharedTimelineBg(topY, bandH, showBottomAxis);

      const maxC = 45;
      const yOfCents = (c: number) =>
        topY + bandH * (0.5 - Math.max(-maxC, Math.min(maxC, c)) / (2 * maxC));

      // Sharp zone (>+8c) soft rose tint, Flat zone (<-8c) soft blue tint, ±8c green corridor
      const yPlus8 = yOfCents(8);
      const yMinus8 = yOfCents(-8);
      ctx.fillStyle = 'rgba(244, 63, 94, 0.055)';
      ctx.fillRect(PAD_L, topY, plotW, yPlus8 - topY);
      ctx.fillStyle = 'rgba(16, 185, 129, 0.13)';
      ctx.fillRect(PAD_L, yPlus8, plotW, yMinus8 - yPlus8);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.055)';
      ctx.fillRect(PAD_L, yMinus8, plotW, topY + bandH - yMinus8);

      // Ensemble harmonic roughness alert wash (when harmonic purity drops < 70)
      if (analysis.mode === 'ensemble' && harmSeries.length > 1) {
        for (let i = 0; i < harmSeries.length - 1; i++) {
          if (harmSeries[i].value < 70) {
            const x1 = xOfTime(harmSeries[i].time);
            const x2 = xOfTime(harmSeries[i + 1].time);
            ctx.fillStyle = 'rgba(168, 85, 247, 0.11)';
            ctx.fillRect(x1, topY, Math.max(2, x2 - x1), bandH);
          }
        }
      }

      // Horizontal reference lines (±25c)
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
      ctx.lineWidth = 1;
      [-25, 25].forEach((c) => {
        const y = yOfCents(c);
        ctx.beginPath();
        ctx.moveTo(PAD_L, y);
        ctx.lineTo(w - PAD_R, y);
        ctx.stroke();
      });

      // Target 0c Standard Frequency Baseline
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(PAD_L, yOfCents(0));
      ctx.lineTo(w - PAD_R, yOfCents(0));
      ctx.stroke();
      ctx.setLineDash([]);

      // Left axis labels
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fb7185';
      ctx.fillText('偏高 +45c', PAD_L - 7, topY + 8);
      ctx.fillStyle = '#34d399';
      ctx.fillText('標準 0c', PAD_L - 7, yOfCents(0));
      ctx.fillStyle = '#38bdf8';
      ctx.fillText('偏低 -45c', PAD_L - 7, topY + bandH - 8);

      // Subtle lane title badge
      ctx.font = 'bold 10px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.78)';
      ctx.fillText(
        `頻率音準（A4=${analysis.referenceA4} · ${analysis.temperament === 'just' ? '純律' : '平均律'}）`,
        PAD_L + 6,
        topY + 4
      );

      // Plot pitch deviation curve + color-coded stems & dots
      // In whole-piece overview mode, aggregate into clean median buckets (~150 pts) to avoid dense confetti!
      if (pitchFrames.length > 0) {
        const displayPitch: { time: number; cents: number }[] = [];
        const maxBins = Math.max(90, Math.min(200, Math.floor(plotW / 2.6)));
        if (!isZoomedPassage && pitchFrames.length > maxBins) {
          const binSpan = spanSec / maxBins;
          let idx = 0;
          for (let b = 0; b < maxBins; b++) {
            const bStart = startSec + b * binSpan;
            const bEnd = bStart + binSpan;
            const vals: number[] = [];
            while (idx < pitchFrames.length && pitchFrames[idx].time < bStart) idx++;
            let k = idx;
            while (k < pitchFrames.length && pitchFrames[k].time <= bEnd) {
              const c = pitchFrames[k].cents;
              if (c !== null && Math.abs(c) <= 46) vals.push(c);
              k++;
            }
            if (vals.length > 0) {
              vals.sort((a, c2) => a - c2);
              displayPitch.push({
                time: bStart + binSpan * 0.5,
                cents: vals[Math.floor(vals.length / 2)],
              });
            }
          }
        } else {
          for (const p of pitchFrames) {
            if (p.cents !== null && Math.abs(p.cents) <= 46) {
              displayPitch.push({ time: p.time, cents: p.cents });
            }
          }
        }

        const maxGapSec = Math.max(0.55, spanSec * 0.04);

        // Connecting thin trajectory line
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.32)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let prevT = -999;
        for (const p of displayPitch) {
          const x = xOfTime(p.time);
          const y = yOfCents(p.cents);
          if (p.time - prevT > maxGapSec) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
          prevT = p.time;
        }
        ctx.stroke();

        // Colored deviation stems + dots (Green = in tune, Rose = sharp, Sky = flat)
        const dotR = isZoomedPassage ? 3.2 : 2.4;
        const yZero = yOfCents(0);
        for (const p of displayPitch) {
          const c = p.cents;
          const x = xOfTime(p.time);
          const y = yOfCents(c);
          const isSharp = c > 8;
          const isFlat = c < -8;
          const color = isSharp ? '#fb7185' : isFlat ? '#38bdf8' : '#34d399';

          if (isSharp || isFlat) {
            ctx.strokeStyle = isSharp ? 'rgba(251, 113, 133, 0.35)' : 'rgba(56, 189, 248, 0.35)';
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.moveTo(x, yZero);
            ctx.lineTo(x, y);
            ctx.stroke();
          }

          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(x, y, dotR, 0, Math.PI * 2);
          ctx.fill();
        }

        // Annotate top pitch hotspots directly on canvas (with collision avoidance & Safari-safe rounded rects)
        const placedBoxes: { x1: number; x2: number; y1: number; y2: number }[] = [];
        hotspots
          .filter((hp) => hp.kind === 'sharp' || hp.kind === 'flat')
          .forEach((hp) => {
            const p = findNearestByTime(pitchFrames, hp.time, 0.5);
            if (!p || p.cents === null) return;
            const x = xOfTime(p.time);
            const y = yOfCents(p.cents);
            const isSharp = p.cents > 0;
            const tag = `${p.noteName ?? ''} ${isSharp ? `+${Math.round(p.cents)}c` : `${Math.round(p.cents)}c`}`;

            ctx.font = 'bold 10px "JetBrains Mono", monospace';
            const tw = ctx.measureText(tag).width + 10;
            const th = 15;
            const tx = Math.max(PAD_L + 4, Math.min(w - PAD_R - tw - 4, x - tw / 2));
            let ty = isSharp ? Math.max(topY + 18, y - 20) : Math.min(topY + bandH - th - 4, y + 6);

            // Avoid overlapping another hotspot badge
            for (const b of placedBoxes) {
              if (tx < b.x2 + 4 && tx + tw > b.x1 - 4 && ty < b.y2 + 2 && ty + th > b.y1 - 2) {
                ty = isSharp ? Math.min(topY + bandH - th - 4, b.y2 + 3) : Math.max(topY + 18, b.y1 - th - 3);
              }
            }
            placedBoxes.push({ x1: tx, x2: tx + tw, y1: ty, y2: ty + th });

            ctx.fillStyle = isSharp ? 'rgba(159, 18, 57, 0.92)' : 'rgba(12, 74, 110, 0.92)';
            drawRoundedRect(ctx, tx, ty, tw, th, 4);
            ctx.fill();

            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(tag, tx + tw / 2, ty + th / 2);
          });
      } else {
        ctx.fillStyle = '#64748b';
        ctx.font = '12px "Noto Sans TC", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          '多聲部濃密和弦（請用「定格對音」逐聲部檢查）',
          PAD_L + plotW / 2,
          topY + bandH / 2
        );
      }
    };

    // ===== LANE 2: RHYTHM / BEAT GRID + TEMPO DRIFT TRACK =====
    const drawRhythmTrack = (topY: number, bandH: number, showBottomAxis: boolean) => {
      drawSharedTimelineBg(topY, bandH, showBottomAxis);

      // Split rhythm lane into: Top 44% = Beat-Grid Onset Alignment Ruler, Bottom 56% = BPM Drift Curve
      const rulerH = bandH * 0.42;
      const rulerMidY = topY + rulerH * 0.62;
      const curveTop = topY + rulerH + 6;
      const curveH = Math.max(28, bandH - rulerH - 8);

      // Subtle divider between beat ruler and tempo drift curve
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD_L, curveTop - 3);
      ctx.lineTo(w - PAD_R, curveTop - 3);
      ctx.stroke();

      // --- Part A: Steady Beat Grid + Onset Timing Arrows ---
      const gridStep = Math.max(1, Math.ceil(beatGridTimes.length / Math.max(12, Math.floor(plotW / 18))));
      for (let i = 0; i < beatGridTimes.length; i += gridStep) {
        const x = xOfTime(beatGridTimes[i]);
        ctx.strokeStyle = i % 2 === 0 ? 'rgba(148, 163, 184, 0.28)' : 'rgba(148, 163, 184, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, topY + 14);
        ctx.lineTo(x, topY + rulerH);
        ctx.stroke();
      }

      // Rail line
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
      ctx.beginPath();
      ctx.moveTo(PAD_L, rulerMidY);
      ctx.lineTo(w - PAD_R, rulerMidY);
      ctx.stroke();

      // Plot onset dots + horizontal drift arrows toward ideal beat
      const maxOnsetsDraw = 220;
      const onsetStep = Math.max(1, Math.ceil(onsetTimings.length / maxOnsetsDraw));
      for (let i = 0; i < onsetTimings.length; i += onsetStep) {
        const o = onsetTimings[i];
        const x = xOfTime(o.time);
        const absMs = Math.abs(o.errMs);
        const isTight = absMs <= 30;
        const isRush = o.errMs < -30;
        const color = isTight ? '#34d399' : isRush ? '#fb923c' : '#38bdf8';

        if (!isTight) {
          const xTarget = xOfTime(o.nearestBeatTime);
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(x, rulerMidY);
          ctx.lineTo(xTarget, rulerMidY);
          ctx.stroke();
        }

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, rulerMidY, isZoomedPassage ? 3.8 : 2.8, 0, Math.PI * 2);
        ctx.fill();
      }

      // --- Part B: Tempo Drift Curve (% vs Median BPM) ---
      const maxDrift = 12; // ±12%
      const yOfDrift = (pct: number) =>
        curveTop + curveH * (0.5 - Math.max(-maxDrift, Math.min(maxDrift, pct)) / (2 * maxDrift));

      // ±2.5% steady tempo green band
      ctx.fillStyle = 'rgba(16, 185, 129, 0.11)';
      ctx.fillRect(PAD_L, yOfDrift(2.5), plotW, yOfDrift(-2.5) - yOfDrift(2.5));

      // 0% center reference line
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.55)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(PAD_L, yOfDrift(0));
      ctx.lineTo(w - PAD_R, yOfDrift(0));
      ctx.stroke();
      ctx.setLineDash([]);

      // Build unified drift points with full-width edge anchors
      const curvePts: { time: number; pct: number; isRit: boolean }[] = [];
      if (windowMeasures.length >= 2) {
        const firstM = windowMeasures[0];
        const lastM = windowMeasures[windowMeasures.length - 1];
        curvePts.push({
          time: Math.max(startSec, firstM.startTime),
          pct: firstM.tempoDriftPct,
          isRit: Boolean(firstM.hasRit || firstM.hasAccel),
        });
        windowMeasures.forEach((m) => {
          curvePts.push({
            time: (m.startTime + m.endTime) / 2,
            pct: m.tempoDriftPct,
            isRit: Boolean(m.hasRit || m.hasAccel),
          });
        });
        curvePts.push({
          time: Math.min(endSec, lastM.endTime),
          pct: lastM.tempoDriftPct,
          isRit: Boolean(lastM.hasRit || lastM.hasAccel),
        });
      } else {
        driftSeries.forEach((d) => {
          curvePts.push({ time: d.time, pct: d.value, isRit: false });
        });
      }

      if (curvePts.length >= 2) {
        const yZero = yOfDrift(0);
        const fillSeg = (
          sx1: number,
          sy1: number,
          sx2: number,
          sy2: number,
          avgPct: number,
          isRit: boolean
        ) => {
          ctx.fillStyle = isRit
            ? 'rgba(148, 163, 184, 0.14)'
            : avgPct > 2.5
            ? 'rgba(251, 146, 60, 0.22)'
            : avgPct < -2.5
            ? 'rgba(56, 189, 248, 0.22)'
            : 'rgba(52, 211, 153, 0.14)';
          ctx.beginPath();
          ctx.moveTo(sx1, yZero);
          ctx.lineTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          ctx.lineTo(sx2, yZero);
          ctx.closePath();
          ctx.fill();

          ctx.strokeStyle = isRit
            ? '#94a3b8'
            : avgPct > 2.5
            ? '#fb923c'
            : avgPct < -2.5
            ? '#38bdf8'
            : '#34d399';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(sx1, sy1);
          ctx.lineTo(sx2, sy2);
          ctx.stroke();
        };

        // Split cleanly at zero crossings so rush (+) and drag (-) areas never self-intersect
        for (let i = 0; i < curvePts.length - 1; i++) {
          const a = curvePts[i];
          const b = curvePts[i + 1];
          const x1 = xOfTime(a.time);
          const y1 = yOfDrift(a.pct);
          const x2 = xOfTime(b.time);
          const y2 = yOfDrift(b.pct);
          const isRit = a.isRit || b.isRit;

          if ((a.pct > 0 && b.pct < 0) || (a.pct < 0 && b.pct > 0)) {
            const tZero = a.pct / (a.pct - b.pct);
            const xMid = x1 + tZero * (x2 - x1);
            fillSeg(x1, y1, xMid, yZero, a.pct * 0.5, isRit);
            fillSeg(xMid, yZero, x2, y2, b.pct * 0.5, isRit);
          } else {
            fillSeg(x1, y1, x2, y2, (a.pct + b.pct) / 2, isRit);
          }
        }
      }

      // Left axis labels for Rhythm track
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText('拍點尺', PAD_L - 7, rulerMidY);
      ctx.fillStyle = '#fb923c';
      ctx.fillText('趕拍 +%', PAD_L - 7, curveTop + 6);
      ctx.fillStyle = '#34d399';
      ctx.fillText(`${Math.round(medianBpm)}`, PAD_L - 7, yOfDrift(0));
      ctx.fillStyle = '#38bdf8';
      ctx.fillText('拖拍 -%', PAD_L - 7, curveTop + curveH - 5);

      ctx.font = 'bold 10px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.78)';
      ctx.fillText(
        '節奏拍點（綠穩 · 橘趕 · 藍拖）',
        PAD_L + 6,
        topY + 2
      );
    };

    if (activeTab === 'dual') {
      const topPad = 8;
      const midGap = 14;
      const botPad = 20;
      const usableH = h - topPad - midGap - botPad;
      const pitchH = Math.round(usableH * 0.49);
      const rhythmTop = topPad + pitchH + midGap;
      const rhythmH = usableH - pitchH;

      drawPitchTrack(topPad, pitchH, false);

      // Clean horizontal divider between pitch & rhythm tracks
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.9)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(0, topPad + pitchH + midGap / 2);
      ctx.lineTo(w, topPad + pitchH + midGap / 2);
      ctx.stroke();

      drawRhythmTrack(rhythmTop, rhythmH, true);
    } else if (activeTab === 'pitch') {
      drawPitchTrack(8, h - 28, true);
    } else {
      drawRhythmTrack(8, h - 28, true);
    }
  }, [
    activeTab,
    containerWidth,
    pitchFrames,
    harmSeries,
    driftSeries,
    windowMeasures,
    beatGridTimes,
    onsetTimings,
    hotspots,
    missions,
    selectedMissionId,
    analysis.mode,
    analysis.referenceA4,
    analysis.temperament,
    medianBpm,
    startSec,
    endSec,
    spanSec,
    isZoomedPassage,
  ]);

  // Compute inspector readout for either hovered time or current playback time
  const inspectTime = useMemo(() => {
    if (hoverXRatio !== null) {
      return startSec + hoverXRatio * spanSec;
    }
    if (currentTime >= startSec && currentTime <= endSec) {
      return currentTime;
    }
    return startSec;
  }, [hoverXRatio, startSec, endSec, spanSec, currentTime]);

  const inspection = useMemo(() => {
    const m = findMeasureAtTime(windowMeasures, inspectTime);
    const p = findNearestByTime(pitchFrames, inspectTime, Math.max(0.25, spanSec * 0.03));
    const o = findNearestByTime(onsetTimings, inspectTime, Math.max(0.35, spanSec * 0.04));
    const b = findNearestByTime(bpmSeries, inspectTime, Math.max(0.8, spanSec * 0.08));
    const d = findNearestByTime(driftSeries, inspectTime, Math.max(0.8, spanSec * 0.08));
    const hm = findNearestByTime(harmSeries, inspectTime, Math.max(0.5, spanSec * 0.05));

    let targetFreq: number | null = null;
    if (p && p.freq !== null && p.cents !== null) {
      targetFreq = p.freq / Math.pow(2, p.cents / 1200);
    }

    const driftPct = m ? m.tempoDriftPct : d?.value ?? null;
    const actualBpm = m ? m.actualBpm : b?.value ?? null;

    return {
      measureNumber: m?.measureNumber ?? null,
      isRit: m?.hasRit ?? false,
      isAccel: m?.hasAccel ?? false,
      localKeyLabel: m?.localKeyLabel ?? null,
      pitch: p,
      targetFreq,
      onset: o,
      actualBpm,
      driftPct,
      harmPurity: hm?.value ?? null,
    };
  }, [inspectTime, windowMeasures, pitchFrames, onsetTimings, bpmSeries, driftSeries, harmSeries, spanSec]);

  const ratioFromPointer = (clientX: number): number | null => {
    const el = canvasRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const plotW = Math.max(1, rect.width - PAD_L - PAD_R);
    const relX = clientX - rect.left - PAD_L;
    return Math.max(0, Math.min(1, relX / plotW));
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    setHoverXRatio(ratioFromPointer(e.clientX));
  };

  const handlePointerClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onSeek) return;
    const ratio = ratioFromPointer(e.clientX);
    if (ratio === null) return;
    const targetSec = startSec + ratio * spanSec;
    onSeek(targetSec, true);
  };

  // Playhead & hover vertical guide percentages aligned to [PAD_L, width - PAD_R]
  const plotLeftPx = PAD_L;
  const plotWidthPx = Math.max(1, containerWidth - PAD_L - PAD_R);
  const playheadRatio =
    currentTime >= startSec && currentTime <= endSec
      ? Math.max(0, Math.min(1, (currentTime - startSec) / spanSec))
      : null;

  return (
    <div className="rounded-2xl border border-slate-800 bg-[#111622] p-4">
      {/* Header + 3 Tabs */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-bold text-slate-100">
            <Activity className="h-4 w-4 text-amber-400" />
            <span>{title}</span>
          </h3>
          <p className="mt-0.5 text-[11px] text-slate-400">{subtitle}</p>
        </div>

        <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-[#080b12] p-1 text-xs">
          {[
            { key: 'dual' as DiagTab, label: '雙軌同步', icon: Layers },
            { key: 'pitch' as DiagTab, label: '頻率音準', icon: AudioWaveform },
            { key: 'rhythm' as DiagTab, label: '節奏拍點', icon: Radio },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-bold transition cursor-pointer ${
                  active
                    ? 'bg-amber-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Live Numerical Inspector Strip: Option 1 concise single-line rows (zero wrap jitter, always keeps both Pitch + Rhythm!) */}
      <div className="mb-2.5 space-y-1 rounded-xl border border-slate-800/90 bg-[#090d16] px-3 py-2 font-mono-num text-[11px]">
        {/* Row 1: Position + Summary Pills */}
        <div className="flex h-5 items-center justify-between gap-2 overflow-hidden">
          <span className="flex shrink-0 items-center gap-1 font-bold text-amber-300 whitespace-nowrap">
            <Crosshair className="h-3.5 w-3.5" />
            {inspection.measureNumber !== null ? `m.${inspection.measureNumber} · ` : ''}
            {inspection.localKeyLabel ? `${inspection.localKeyLabel} · ` : ''}
            {formatTimePrecise(inspectTime)}
          </span>
          <div className="flex shrink-0 items-center gap-1.5 text-[10px]">
            {windowStats.inTunePct !== null && (
              <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300 whitespace-nowrap">
                準音 {windowStats.inTunePct}%
              </span>
            )}
            {windowStats.steadyBeatPct !== null && (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-300 whitespace-nowrap">
                穩拍 {windowStats.steadyBeatPct}%
                <span className="hidden sm:inline"> (±{windowStats.avgTimingMs}ms)</span>
              </span>
            )}
          </div>
        </div>

        {/* Row 2: Pitch / Frequency (Option 1: Note · Hz · Direction +Cents, locked to 1 line) */}
        <div className="h-5 leading-5 truncate whitespace-nowrap text-slate-200">
          {inspection.pitch && inspection.pitch.cents !== null && inspection.pitch.freq !== null ? (
            <>
              <strong className="text-white">{inspection.pitch.noteName}</strong>
              <span className="text-slate-400"> · {Math.round(inspection.pitch.freq)}Hz · </span>
              <strong
                className={
                  Math.abs(inspection.pitch.cents) <= 8
                    ? 'text-emerald-400'
                    : inspection.pitch.cents > 0
                    ? 'text-rose-400'
                    : 'text-sky-400'
                }
              >
                {Math.abs(inspection.pitch.cents) <= 8
                  ? `準 ${inspection.pitch.cents >= 0 ? '+' : ''}${Math.round(inspection.pitch.cents)}c`
                  : inspection.pitch.cents > 0
                  ? `偏高 +${Math.round(inspection.pitch.cents)}c`
                  : `偏低 ${Math.round(inspection.pitch.cents)}c`}
              </strong>
            </>
          ) : (
            <span className="text-slate-400">
              {analysis.mode === 'ensemble' && inspection.harmPurity !== null
                ? `和聲純淨度 ${Math.round(inspection.harmPurity)} 分`
                : '頻率：—'}
            </span>
          )}
        </div>

        {/* Row 3: Rhythm / Timing (locked to 1 line) */}
        <div className="h-5 leading-5 truncate whitespace-nowrap text-slate-200">
          <span className="text-slate-400">節奏：</span>
          {inspection.isRit ? (
            <span className="text-slate-400">漸慢／停頓 (rit.)</span>
          ) : inspection.isAccel ? (
            <span className="text-slate-400">漸快 (accel.)</span>
          ) : inspection.driftPct !== null ? (
            <strong
              className={
                Math.abs(inspection.driftPct) <= 2.5
                  ? 'text-emerald-400'
                  : inspection.driftPct > 0
                  ? 'text-orange-400'
                  : 'text-sky-400'
              }
            >
              {inspection.actualBpm ? `${Math.round(inspection.actualBpm)} BPM ` : ''}
              {Math.abs(inspection.driftPct) <= 2.5
                ? '穩拍'
                : inspection.driftPct > 0
                ? `趕拍 +${Math.round(inspection.driftPct)}%`
                : `拖拍 ${Math.round(inspection.driftPct)}%`}
            </strong>
          ) : (
            <span className="text-slate-400">基準 {Math.round(medianBpm)} BPM</span>
          )}
          {inspection.onset && (
            <span
              className={
                Math.abs(inspection.onset.errMs) <= 30
                  ? ' text-emerald-400'
                  : inspection.onset.errMs < 0
                  ? ' text-orange-400'
                  : ' text-sky-400'
              }
            >
              {' '}
              ({Math.abs(inspection.onset.errMs) <= 30
                ? `±${Math.round(Math.abs(inspection.onset.errMs))}ms`
                : inspection.onset.errMs < 0
                ? `${Math.round(inspection.onset.errMs)}ms`
                : `+${Math.round(inspection.onset.errMs)}ms`})
            </span>
          )}
        </div>
      </div>

      {/* Interactive HiDPI Canvas + CSS-Composited Playhead & Hover Crosshair */}
      <div
        ref={wrapRef}
        className="relative overflow-hidden rounded-xl border border-slate-800 bg-[#090d16] select-none"
      >
        <canvas
          ref={canvasRef}
          style={{ height: `${canvasHeight}px` }}
          className="block w-full cursor-crosshair touch-pan-y"
          onPointerMove={handlePointerMove}
          onPointerLeave={() => setHoverXRatio(null)}
          onClick={handlePointerClick}
        />

        {/* Hover Crosshair */}
        {hoverXRatio !== null && containerWidth > 0 && (
          <div
            style={{ left: `${plotLeftPx + hoverXRatio * plotWidthPx}px` }}
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-slate-300/60"
          />
        )}

        {/* Zero-Redraw Synced Playback Cursor */}
        {playheadRatio !== null && containerWidth > 0 && (isPlaying || currentTime > startSec + 0.05) && (
          <div
            style={{ left: `${plotLeftPx + playheadRatio * plotWidthPx}px` }}
            className="pointer-events-none absolute top-0 bottom-0 w-[2px] -translate-x-1/2 bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.95)] transition-[left] duration-100"
          />
        )}
      </div>

      {/* Bottom: 1-Click Jump-to-Problem Hotspot Pills + Legend */}
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {hotspots.length > 0 ? (
            <>
              <span className="text-slate-400">點偏差處試聽：</span>
              {hotspots.map((hp) => {
                const style =
                  hp.kind === 'sharp'
                    ? 'border-rose-500/45 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : hp.kind === 'flat'
                    ? 'border-sky-500/45 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
                    : hp.kind === 'rush'
                    ? 'border-orange-500/45 bg-orange-500/15 text-orange-200 hover:bg-orange-500/25'
                    : 'border-cyan-500/45 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25';
                return (
                  <button
                    key={hp.id}
                    onClick={() => {
                      setHoverXRatio(Math.max(0, Math.min(1, (hp.time - startSec) / spanSec)));
                      onSeek?.(Math.max(startSec, hp.time - 0.6), true);
                    }}
                    className={`flex items-center gap-1 rounded-lg border px-2 py-1 font-mono-num font-semibold transition cursor-pointer ${style}`}
                    title={`跳到 ${formatTimePrecise(hp.time)} 試聽`}
                  >
                    <Play className="h-2.5 w-2.5 fill-current" />
                    <span>{hp.label}</span>
                  </button>
                );
              })}
            </>
          ) : (
            <span className="text-emerald-300">
              ✓ 此區間頻率與拍點穩定，點圖任意處可跳播
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-emerald-400" /> 準／穩拍
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-rose-400" /> 音偏高
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-orange-400" /> 趕拍
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-full bg-sky-400" /> 音偏低／拖拍
          </span>
        </div>
      </div>
    </div>
  );
});
