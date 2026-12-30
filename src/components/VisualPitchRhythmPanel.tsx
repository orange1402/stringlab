import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AudioWaveform,
  Crosshair,
  Layers,
  Play,
  Radio,
  TrendingUp,
} from 'lucide-react';
import {
  AnalysisResult,
  MeasureAlignment,
  PitchFrame,
  PracticeMission,
  TimePoint,
} from '../types/analysis';
import { formatTimePrecise } from '../audio/intonation';

type DiagTab = 'dual' | 'dynamics' | 'pitch' | 'rhythm';
type MacroBeatUnit = 'quarter' | 'measure';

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
  kind: 'sharp' | 'flat' | 'rush' | 'drag' | 'dyn_flat' | 'dyn_peak';
  time: number;
  measureNumber: number | null;
  label: string;
  detail: string;
  severity: number;
}

interface MacroBeatPoint {
  time: number; // acoustic macro-beat timestamp (seconds)
  matchedTime: number | null; // actual beat time on ruler
  errMs: number | null; // (actual IBI - expected beat period) in ms: negative = rushing, positive = dragging
  localBpm?: number;
  driftPct?: number;
  isDownbeat: boolean;
  measureNumber: number | null;
  hasExpr: boolean;
}

interface FlatDynZone {
  start: number;
  end: number;
  rangeDb: number;
  startMeasure: number | null;
  endMeasure: number | null;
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

function percentileNum(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

/**
 * Interactive Visual Comparator tailored by mode:
 * - Ensemble mode (團體排練): Dynamics Envelope (強弱表情線) × Macro-Beat Rhythm (大拍節奏),
 *   filtering out ambiguous single-voice pitch dots and 16th-note bow blur.
 * - Solo mode (個人練習): Frequency Intonation (頻率音準) × Macro-Beat Rhythm + Dynamics tab.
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
  title,
  subtitle,
  onSeek,
}) => {
  const isEnsemble = analysis.mode === 'ensemble';
  const [activeTab, setActiveTab] = useState<DiagTab>('dual');
  const [beatUnit, setBeatUnit] = useState<MacroBeatUnit>('quarter');
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [hoverXRatio, setHoverXRatio] = useState<number | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // If switching from Solo (pitch tab) to Ensemble, return cleanly to Ensemble's Dual (Dynamics × Macro-Beat) view
  useEffect(() => {
    if (isEnsemble && activeTab === 'pitch') {
      setActiveTab('dual');
    }
  }, [isEnsemble, activeTab]);

  const startSec = Math.max(0, windowStart);
  const endSec = Math.max(
    startSec + 0.5,
    windowEnd !== undefined ? Math.min(analysis.metrics.duration, windowEnd) : analysis.metrics.duration
  );
  const spanSec = Math.max(0.5, endSec - startSec);
  const isZoomedPassage = spanSec < analysis.metrics.duration * 0.75;

  const resolvedTitle = title ?? (isEnsemble ? '強弱表情 × 大拍節奏' : '頻率音準 × 大拍節奏');
  const resolvedSubtitle =
    subtitle ?? (isEnsemble ? '看樂句強弱起伏與大拍趕拖，點圖直接跳播' : '滑過看數值，點偏差處試聽');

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
  const rmsSeries: TimePoint[] = useMemo(
    () => analysis.rmsDbSeries.filter((p) => p.time >= startSec && p.time <= endSec),
    [analysis.rmsDbSeries, startSec, endSec]
  );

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

  // Dynamics statistics & flat-expression zone detector for current window
  const dynSummary = useMemo(() => {
    if (rmsSeries.length === 0) {
      return {
        floorDb: -48,
        ceilDb: -6,
        p10Db: -34,
        p50Db: -22,
        p80Db: -15,
        p95Db: -10,
        rangeDb: 0,
        peakPt: null as TimePoint | null,
        flatZones: [] as FlatDynZone[],
      };
    }
    const allSorted = rmsSeries.map((p) => p.value).sort((a, b) => a - b);
    const rawMax = allSorted[allSorted.length - 1] ?? -10;
    const activeFloor = Math.max(-46, rawMax - 32);
    const activePts = rmsSeries.filter((p) => p.value >= activeFloor);
    const activeSorted = (activePts.length >= 6 ? activePts : rmsSeries)
      .map((p) => p.value)
      .sort((a, b) => a - b);

    const p10Db = percentileNum(activeSorted, 10);
    const p50Db = percentileNum(activeSorted, 50);
    const p80Db = percentileNum(activeSorted, 80);
    const p95Db = percentileNum(activeSorted, 95);
    const rangeDb = Math.max(0, Number((p95Db - p10Db).toFixed(1)));
    const ceilDb = Math.min(0, Math.ceil((rawMax + 2) / 4) * 4);
    const floorDb = Math.max(-52, Math.min(ceilDb - 20, Math.floor((p10Db - 6) / 4) * 4));

    let peakPt: TimePoint | null = null;
    for (const p of activePts) {
      if (!peakPt || p.value > peakPt.value) peakPt = p;
    }

    // Identify musically flat phrases (4–8 bars where dynamic span < 6.8 dB)
    const flatZones: FlatDynZone[] = [];
    if (!isZoomedPassage && windowMeasures.length >= 8) {
      const phraseBars = windowMeasures.length <= 24 ? 4 : 8;
      for (let i = 0; i + phraseBars <= windowMeasures.length; i += phraseBars) {
        const sM = windowMeasures[i];
        const eM = windowMeasures[i + phraseBars - 1];
        const seg = activePts.filter((p) => p.time >= sM.startTime && p.time <= eM.endTime);
        if (seg.length < 4) continue;
        const vals = seg.map((p) => p.value).sort((a, b) => a - b);
        const r = percentileNum(vals, 95) - percentileNum(vals, 10);
        if (r < 6.8) {
          flatZones.push({
            start: sM.startTime,
            end: eM.endTime,
            rangeDb: Number(r.toFixed(1)),
            startMeasure: sM.measureNumber,
            endMeasure: eM.measureNumber,
          });
        }
      }
    }

    return { floorDb, ceilDb, p10Db, p50Db, p80Db, p95Db, rangeDb, peakPt, flatZones };
  }, [rmsSeries, windowMeasures, isZoomedPassage]);

  // Use TRUE Ellis-DP Tracked Macro-Beats (analysis.macroBeats.quarter vs .measure) whenever available!
  // Completely eliminates 16th-note blur & DTW barline sawtooth spikes, AND makes [每拍 ♩ | 每小節]
  // switch the ENTIRE rhythm track (dots, BPM curve, steadiness %, and rushing/dragging hotspots)!
  const activeMacroTrack = useMemo(() => {
    if (!analysis.macroBeats) return null;
    return beatUnit === 'measure' ? analysis.macroBeats.measure : analysis.macroBeats.quarter;
  }, [analysis.macroBeats, beatUnit]);

  const { macroBeats, medianBpm } = useMemo(() => {
    if (activeMacroTrack && activeMacroTrack.beats.length >= 3) {
      const sliced: MacroBeatPoint[] = activeMacroTrack.beats
        .filter((b) => b.time >= startSec && b.time <= endSec)
        .map((b) => ({
          time: b.time,
          matchedTime: b.time,
          errMs: b.errMs,
          localBpm: b.localBpm,
          driftPct: b.driftPct,
          isDownbeat: b.isDownbeat,
          measureNumber: b.measureNumber,
          hasExpr: b.hasExpr,
        }));
      return {
        macroBeats: sliced,
        medianBpm: activeMacroTrack.medianBpm,
      };
    }

    // Graceful fallback for older cached takes without `analysis.macroBeats`
    const baseBpm = Math.max(45, analysis.metrics.medianBpm || 120);
    const basePeriod = 60 / baseBpm;
    const stepPeriod = beatUnit === 'measure' ? basePeriod * 2 : basePeriod;
    const beats: MacroBeatPoint[] = [];
    for (let t = startSec; t <= endSec; t += stepPeriod) {
      beats.push({
        time: t,
        matchedTime: t,
        errMs: 0,
        localBpm: beatUnit === 'measure' ? baseBpm / 2 : baseBpm,
        driftPct: 0,
        isDownbeat: true,
        measureNumber: findMeasureAtTime(windowMeasures, t)?.measureNumber ?? null,
        hasExpr: false,
      });
    }
    return {
      macroBeats: beats,
      medianBpm: beatUnit === 'measure' ? baseBpm / 2 : baseBpm,
    };
  }, [activeMacroTrack, analysis.metrics.medianBpm, windowMeasures, beatUnit, startSec, endSec]);

  // Extract Top 4 clickable visual hotspots (Mode-aware!)
  const hotspots: HotspotItem[] = useMemo(() => {
    const out: HotspotItem[] = [];
    const minSepSec = Math.max(1.2, spanSec * 0.12);

    if (isEnsemble) {
      // 1. Dynamics hotspots (flattest passages first, plus dramatic climax peak!)
      const flatSorted = [...dynSummary.flatZones].sort((a, b) => a.rangeDb - b.rangeDb);
      for (const fz of flatSorted) {
        if (out.length >= 2) break;
        const mid = (fz.start + fz.end) / 2;
        if (out.some((h) => Math.abs(h.time - mid) < minSepSec)) continue;
        const loc =
          fz.startMeasure !== null && fz.endMeasure !== null
            ? `m.${fz.startMeasure}–${fz.endMeasure}`
            : formatTimePrecise(fz.start);
        out.push({
          id: `hp-df-${fz.start.toFixed(1)}`,
          kind: 'dyn_flat',
          time: fz.start,
          measureNumber: fz.startMeasure,
          label: `${loc} 強弱偏平 ${fz.rangeDb}dB`,
          detail: `${fz.rangeDb} dB`,
          severity: 10 - fz.rangeDb,
        });
      }
      if (out.length < 2 && dynSummary.peakPt && dynSummary.rangeDb >= 6.5) {
        const pk = dynSummary.peakPt;
        if (!out.some((h) => Math.abs(h.time - pk.time) < minSepSec)) {
          const m = findMeasureAtTime(windowMeasures, pk.time);
          const loc = m ? `m.${m.measureNumber}` : formatTimePrecise(pk.time);
          out.push({
            id: `hp-dp-${pk.time.toFixed(1)}`,
            kind: 'dyn_peak',
            time: pk.time,
            measureNumber: m?.measureNumber ?? null,
            label: `${loc} 強音高點 ${Math.round(pk.value)}dB`,
            detail: `${pk.value.toFixed(1)} dB`,
            severity: 8,
          });
        }
      }
    } else {
      // Solo mode: Pitch hotspots (confirmed by neighbor to avoid transient glitches)
      const pitchCand = pitchFrames
        .map((p, idx) => ({ p, idx }))
        .filter(({ p, idx }) => {
          if (p.cents === null || p.clarity < 0.85) return false;
          const absC = Math.abs(p.cents);
          if (absC < 11 || absC > 42) return false;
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
    }

    // 2. Macro-Beat Rhythm hotspots: directly from TRUE tracked macro-beat drift (follows [每拍 ♩ | 每小節]!)
    const rhythmAddedList: HotspotItem[] = [];
    const trackedDriftCand = macroBeats
      .filter((b) => !b.hasExpr && b.driftPct !== undefined && Math.abs(b.driftPct) >= 3.5)
      .sort((a, b) => Math.abs(b.driftPct ?? 0) - Math.abs(a.driftPct ?? 0));

    for (const b of trackedDriftCand) {
      if (rhythmAddedList.length >= 2) break;
      if (rhythmAddedList.some((h) => Math.abs(h.time - b.time) < minSepSec)) continue;
      const pct = b.driftPct as number;
      const isRush = pct > 0;
      const loc = b.measureNumber ? `m.${b.measureNumber}` : formatTimePrecise(b.time);
      rhythmAddedList.push({
        id: `hp-mb-${b.time.toFixed(2)}`,
        kind: isRush ? 'rush' : 'drag',
        time: b.time,
        measureNumber: b.measureNumber,
        label: `${loc} ${isRush ? `大拍趕 +${pct.toFixed(1)}%` : `大拍拖 ${pct.toFixed(1)}%`}`,
        detail: b.localBpm ? `${b.localBpm} BPM` : '',
        severity: Math.abs(pct),
      });
    }

    if (rhythmAddedList.length < 2) {
      const beatTol = beatUnit === 'measure' ? (isEnsemble ? 54 : 42) : isEnsemble ? 40 : 32;
      const beatCand = macroBeats
        .filter((b) => !b.hasExpr && b.errMs !== null && Math.abs(b.errMs) >= beatTol)
        .sort((a, b) => Math.abs(b.errMs ?? 0) - Math.abs(a.errMs ?? 0));
      for (const b of beatCand) {
        if (rhythmAddedList.length >= 2) break;
        if (rhythmAddedList.some((h) => Math.abs(h.time - b.time) < minSepSec)) continue;
        const err = b.errMs as number;
        const isRush = err < 0;
        const loc = b.measureNumber ? `m.${b.measureNumber}` : formatTimePrecise(b.time);
        rhythmAddedList.push({
          id: `hp-rb-${b.time.toFixed(2)}`,
          kind: isRush ? 'rush' : 'drag',
          time: b.time,
          measureNumber: b.measureNumber,
          label: `${loc} ${isRush ? `大拍搶 ${Math.round(err)}ms` : `大拍拖 +${Math.round(err)}ms`}`,
          detail: '',
          severity: Math.abs(err),
        });
      }
    }

    return [...out, ...rhythmAddedList].sort((a, b) => a.time - b.time);
  }, [isEnsemble, beatUnit, dynSummary, pitchFrames, windowMeasures, macroBeats, spanSec]);

  // Quick summary metrics for current window
  const windowStats = useMemo(() => {
    const validPitch = pitchFrames.filter((p) => p.cents !== null && p.clarity >= 0.8);
    const tuneTol = isEnsemble ? 12 : 10;
    const inTuneCount = validPitch.filter((p) => Math.abs(p.cents as number) <= tuneTol).length;
    const inTunePct = validPitch.length > 0 ? Math.round((inTuneCount / validPitch.length) * 100) : null;

    // Macro-beat steadiness: evaluate tracked non-expressive macro-beats in current window!
    const validBeats = macroBeats.filter((b) => b.errMs !== null && !b.hasExpr);
    const beatTol = beatUnit === 'measure' ? (isEnsemble ? 54 : 42) : isEnsemble ? 38 : 30;
    const avgTimingMs =
      validBeats.length > 0
        ? Math.round(validBeats.reduce((s, b) => s + Math.abs(b.errMs as number), 0) / validBeats.length)
        : null;
    const steadyBeatPct =
      validBeats.length > 0
        ? Math.round((validBeats.filter((b) => Math.abs(b.errMs as number) <= beatTol).length / validBeats.length) * 100)
        : null;

    return {
      inTunePct,
      avgTimingMs,
      steadyBeatPct,
      rangeDb: dynSummary.rangeDb,
    };
  }, [pitchFrames, macroBeats, isEnsemble, beatUnit, dynSummary.rangeDb]);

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
      if (!isZoomedPassage && missions.length > 0) {
        missions.forEach((m) => {
          const x1 = xOfTime(m.start);
          const x2 = xOfTime(m.end);
          if (x2 > PAD_L && x1 < w - PAD_R) {
            const isSel = selectedMissionId === m.id;
            ctx.fillStyle = isSel ? 'rgba(245, 158, 11, 0.14)' : 'rgba(245, 158, 11, 0.045)';
            ctx.fillRect(x1, topY, Math.max(2, x2 - x1), bandH);
            if (isSel) {
              ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
              ctx.lineWidth = 1;
              ctx.strokeRect(x1, topY, Math.max(2, x2 - x1), bandH);
            }
          }
        });
      }

      if (windowMeasures.length > 0) {
        const step = Math.max(1, Math.ceil(windowMeasures.length / Math.max(6, Math.floor(plotW / 54))));
        ctx.font = '9px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        let lastLabelX = -999;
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

          if (drawMeasureLabels && isLabeled && x < w - PAD_R - 24 && x - lastLabelX >= 36) {
            lastLabelX = x;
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

    // ===== LANE A (ENSEMBLE TOP): DYNAMICS / EXPRESSION ENVELOPE =====
    const drawDynamicsTrack = (topY: number, bandH: number, showBottomAxis: boolean) => {
      drawSharedTimelineBg(topY, bandH, showBottomAxis);

      const { floorDb, ceilDb, p50Db, p80Db, p10Db, rangeDb, flatZones } = dynSummary;
      const dbSpan = Math.max(12, ceilDb - floorDb);
      const yOfDb = (db: number) =>
        topY + 14 + (bandH - 18) * (1 - Math.max(0, Math.min(1, (db - floorDb) / dbSpan)));

      // Subtle flat-dynamics alert wash where phrase dynamic contrast < 6.8 dB
      flatZones.forEach((fz) => {
        const x1 = xOfTime(fz.start);
        const x2 = xOfTime(fz.end);
        if (x2 > PAD_L && x1 < w - PAD_R) {
          ctx.fillStyle = 'rgba(56, 189, 248, 0.09)';
          ctx.fillRect(x1, topY, Math.max(2, x2 - x1), bandH);
        }
      });

      // Horizontal reference lines (p80 strong, p50 median, p10 soft)
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.11)';
      ctx.lineWidth = 1;
      [p80Db, p10Db].forEach((db) => {
        const y = yOfDb(db);
        ctx.beginPath();
        ctx.moveTo(PAD_L, y);
        ctx.lineTo(w - PAD_R, y);
        ctx.stroke();
      });

      // Median dynamics dashed reference line
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.5)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(PAD_L, yOfDb(p50Db));
      ctx.lineTo(w - PAD_R, yOfDb(p50Db));
      ctx.stroke();
      ctx.setLineDash([]);

      // Left axis musical labels (強 f / 中 mf / 弱 p)
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fbbf24';
      ctx.fillText('強 f', PAD_L - 8, topY + 18);
      ctx.fillStyle = '#34d399';
      ctx.fillText('中 mf', PAD_L - 8, yOfDb(p50Db));
      ctx.fillStyle = '#38bdf8';
      ctx.fillText('弱 p', PAD_L - 8, topY + bandH - 8);

      // Subtle lane header
      ctx.font = 'bold 10px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.82)';
      ctx.fillText(`強弱表情線（動態落差 ${rangeDb.toFixed(1)} dB）`, PAD_L + 6, topY + 3);

      // Render printed score dynamic markings (pp/p/mp/mf/f/ff/cresc./dim.) cleanly along the top if present!
      let lastDynX = -999;
      ctx.font = 'italic bold 10px Georgia, serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      for (const m of windowMeasures) {
        if (!m.dynamicMark) continue;
        const x = xOfTime(m.startTime);
        if (x < PAD_L + 6 || x > w - PAD_R - 18 || x - lastDynX < 28) continue;
        lastDynX = x;
        ctx.fillStyle = '#fde68a';
        ctx.fillText(m.dynamicMark, x + 2, topY + 16);
      }

      if (rmsSeries.length >= 2) {
        // Gentle 3-point moving average so phrase phrasing arc reads cleanly like a musical contour
        const smoothed: { time: number; db: number }[] = rmsSeries.map((pt, idx) => {
          const prev = rmsSeries[Math.max(0, idx - 1)].value;
          const next = rmsSeries[Math.min(rmsSeries.length - 1, idx + 1)].value;
          return { time: pt.time, db: prev * 0.22 + pt.value * 0.56 + next * 0.22 };
        });

        const baseY = topY + bandH - 2;
        const grad = ctx.createLinearGradient(0, topY + 12, 0, baseY);
        grad.addColorStop(0, 'rgba(251, 191, 36, 0.34)');
        grad.addColorStop(0.45, 'rgba(52, 211, 153, 0.18)');
        grad.addColorStop(1, 'rgba(56, 189, 248, 0.05)');

        ctx.beginPath();
        ctx.moveTo(xOfTime(smoothed[0].time), baseY);
        for (const pt of smoothed) {
          ctx.lineTo(xOfTime(pt.time), yOfDb(pt.db));
        }
        ctx.lineTo(xOfTime(smoothed[smoothed.length - 1].time), baseY);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // Color-coded contour stroke by loudness band
        const strongThresh = p50Db + (p80Db - p50Db) * 0.65;
        const softThresh = p50Db - (p50Db - p10Db) * 0.55;
        ctx.lineWidth = 2;
        for (let i = 0; i < smoothed.length - 1; i++) {
          const a = smoothed[i];
          const b = smoothed[i + 1];
          const avg = (a.db + b.db) / 2;
          ctx.strokeStyle = avg >= strongThresh ? '#fbbf24' : avg <= softThresh ? '#38bdf8' : '#34d399';
          ctx.beginPath();
          ctx.moveTo(xOfTime(a.time), yOfDb(a.db));
          ctx.lineTo(xOfTime(b.time), yOfDb(b.db));
          ctx.stroke();
        }

        // Annotate top dynamics hotspots on canvas
        const placedBoxes: { x1: number; x2: number; y1: number; y2: number }[] = [];
        hotspots
          .filter((hp) => hp.kind === 'dyn_flat' || hp.kind === 'dyn_peak')
          .forEach((hp) => {
            const pt = findNearestByTime(rmsSeries, hp.time, 0.8);
            if (!pt) return;
            const x = xOfTime(pt.time);
            const y = yOfDb(pt.value);
            const isPeak = hp.kind === 'dyn_peak';
            const tag = isPeak ? `高點 ${Math.round(pt.value)}dB` : `偏平 ${hp.detail}`;
            ctx.font = 'bold 10px "JetBrains Mono", monospace';
            const tw = ctx.measureText(tag).width + 10;
            const th = 15;
            const tx = Math.max(PAD_L + 4, Math.min(w - PAD_R - tw - 4, x - tw / 2));
            let ty = isPeak ? Math.max(topY + 18, y - 20) : Math.min(topY + bandH - th - 4, y + 6);
            for (const b of placedBoxes) {
              if (tx < b.x2 + 4 && tx + tw > b.x1 - 4 && ty < b.y2 + 2 && ty + th > b.y1 - 2) {
                ty = isPeak ? Math.min(topY + bandH - th - 4, b.y2 + 3) : Math.max(topY + 18, b.y1 - th - 3);
              }
            }
            placedBoxes.push({ x1: tx, x2: tx + tw, y1: ty, y2: ty + th });
            ctx.fillStyle = isPeak ? 'rgba(180, 83, 9, 0.92)' : 'rgba(12, 74, 110, 0.92)';
            drawRoundedRect(ctx, tx, ty, tw, th, 4);
            ctx.fill();
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(tag, tx + tw / 2, ty + th / 2);
          });
      }
    };

    // ===== LANE B (SOLO TOP): FREQUENCY / INTONATION TRACK =====
    const drawPitchTrack = (topY: number, bandH: number, showBottomAxis: boolean) => {
      drawSharedTimelineBg(topY, bandH, showBottomAxis);

      const maxC = 45;
      const yOfCents = (c: number) =>
        topY + bandH * (0.5 - Math.max(-maxC, Math.min(maxC, c)) / (2 * maxC));

      const yPlus8 = yOfCents(8);
      const yMinus8 = yOfCents(-8);
      ctx.fillStyle = 'rgba(244, 63, 94, 0.055)';
      ctx.fillRect(PAD_L, topY, plotW, yPlus8 - topY);
      ctx.fillStyle = 'rgba(16, 185, 129, 0.13)';
      ctx.fillRect(PAD_L, yPlus8, plotW, yMinus8 - yPlus8);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.055)';
      ctx.fillRect(PAD_L, yMinus8, plotW, topY + bandH - yMinus8);

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
      ctx.lineWidth = 1;
      [-25, 25].forEach((c) => {
        const y = yOfCents(c);
        ctx.beginPath();
        ctx.moveTo(PAD_L, y);
        ctx.lineTo(w - PAD_R, y);
        ctx.stroke();
      });

      ctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(PAD_L, yOfCents(0));
      ctx.lineTo(w - PAD_R, yOfCents(0));
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#fb7185';
      ctx.fillText('偏高 +45c', PAD_L - 7, topY + 8);
      ctx.fillStyle = '#34d399';
      ctx.fillText('標準 0c', PAD_L - 7, yOfCents(0));
      ctx.fillStyle = '#38bdf8';
      ctx.fillText('偏低 -45c', PAD_L - 7, topY + bandH - 8);

      ctx.font = 'bold 10px "Noto Sans TC", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.78)';
      ctx.fillText(
        `頻率音準（A4=${analysis.referenceA4} · ${analysis.temperament === 'just' ? '純律' : '平均律'}）`,
        PAD_L + 6,
        topY + 4
      );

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
      }
    };

    // ===== LANE C (BOTTOM): MACRO-BEAT RULER + PHRASE TEMPO DRIFT TRACK =====
    const drawRhythmTrack = (topY: number, bandH: number, showBottomAxis: boolean) => {
      drawSharedTimelineBg(topY, bandH, showBottomAxis);

      const rulerH = bandH * 0.42;
      const rulerMidY = topY + rulerH * 0.62;
      const curveTop = topY + rulerH + 6;
      const curveH = Math.max(28, bandH - rulerH - 8);

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(PAD_L, curveTop - 3);
      ctx.lineTo(w - PAD_R, curveTop - 3);
      ctx.stroke();

      // --- Part A: Clean Macro-Beat Grid & Downbeat/Quarter Pulse Markers ---
      const maxDrawBeats = Math.max(24, Math.floor(plotW / 7));
      const beatStride = Math.max(1, Math.ceil(macroBeats.length / maxDrawBeats));

      // Rail line
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
      ctx.beginPath();
      ctx.moveTo(PAD_L, rulerMidY);
      ctx.lineTo(w - PAD_R, rulerMidY);
      ctx.stroke();

      const beatTol = beatUnit === 'measure' ? (isEnsemble ? 54 : 42) : isEnsemble ? 38 : 30;
      for (let i = 0; i < macroBeats.length; i += beatStride) {
        const b = macroBeats[i];
        const xBeat = xOfTime(b.time);

        // Acoustic macro-beat vertical pulse tick (brighter on downbeats)
        ctx.strokeStyle = b.isDownbeat ? 'rgba(226, 232, 240, 0.28)' : 'rgba(148, 163, 184, 0.13)';
        ctx.lineWidth = b.isDownbeat ? 1.2 : 1;
        ctx.beginPath();
        ctx.moveTo(xBeat, topY + (b.isDownbeat ? 14 : 18));
        ctx.lineTo(xBeat, topY + rulerH);
        ctx.stroke();

        const errMs = b.errMs ?? 0;
        const absMs = Math.abs(errMs);
        const isTight = b.hasExpr || absMs <= beatTol;
        const isRush = !b.hasExpr && errMs < -beatTol;
        const color = b.hasExpr ? '#94a3b8' : isTight ? '#34d399' : isRush ? '#fb923c' : '#38bdf8';

        const r = b.isDownbeat ? (isZoomedPassage ? 4.4 : 3.2) : isZoomedPassage ? 3.2 : 2.3;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(xBeat, rulerMidY, r, 0, Math.PI * 2);
        ctx.fill();
      }

      // --- Part B: Smooth Phrase Macro-Beat Tempo Drift Curve (directly from Ellis DP beats — ZERO DTW sawtooth!) ---
      const maxDrift = 12; // ±12%
      const yOfDrift = (pct: number) =>
        curveTop + curveH * (0.5 - Math.max(-maxDrift, Math.min(maxDrift, pct)) / (2 * maxDrift));

      ctx.fillStyle = 'rgba(16, 185, 129, 0.11)';
      ctx.fillRect(PAD_L, yOfDrift(2.5), plotW, yOfDrift(-2.5) - yOfDrift(2.5));

      ctx.strokeStyle = 'rgba(52, 211, 153, 0.55)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(PAD_L, yOfDrift(0));
      ctx.lineTo(w - PAD_R, yOfDrift(0));
      ctx.stroke();
      ctx.setLineDash([]);

      const curvePts: { time: number; pct: number; isRit: boolean }[] = [];
      if (macroBeats.length >= 2 && macroBeats[0].driftPct !== undefined) {
        const stride = Math.max(1, Math.floor(macroBeats.length / 180));
        for (let i = 0; i < macroBeats.length; i += stride) {
          const b = macroBeats[i];
          curvePts.push({
            time: b.time,
            pct: b.driftPct ?? 0,
            isRit: b.hasExpr,
          });
        }
        const lastB = macroBeats[macroBeats.length - 1];
        if (curvePts[curvePts.length - 1]?.time !== lastB.time) {
          curvePts.push({
            time: lastB.time,
            pct: lastB.driftPct ?? 0,
            isRit: lastB.hasExpr,
          });
        }
      } else if (windowMeasures.length >= 2) {
        windowMeasures.forEach((m) => {
          curvePts.push({
            time: (m.startTime + m.endTime) / 2,
            pct: m.tempoDriftPct,
            isRit: Boolean(m.hasRit || m.hasAccel),
          });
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

      // Render printed tempo/expression terms (rit., accel., fermata, a tempo) gently on the rhythm lane
      let lastExprX = -999;
      ctx.font = 'italic 9px Georgia, serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      for (const m of windowMeasures) {
        if (!m.expressionText) continue;
        const x = xOfTime(m.startTime);
        if (x < PAD_L + 6 || x > w - PAD_R - 36 || x - lastExprX < 52) continue;
        lastExprX = x;
        ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
        ctx.fillText(m.expressionText, x + 2, curveTop + 2);
      }

      // Left axis labels
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(beatUnit === 'measure' ? '小節拍' : '大拍尺', PAD_L - 7, rulerMidY);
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
        `大拍節奏（${beatUnit === 'measure' ? '每小節 1 大拍' : '每拍四分音符'} · 綠穩 · 橘趕 · 藍拖）`,
        PAD_L + 6,
        topY + 2
      );
    };

    if (activeTab === 'dual') {
      const topPad = 8;
      const midGap = 14;
      const botPad = 20;
      const usableH = h - topPad - midGap - botPad;
      const topH = Math.round(usableH * 0.49);
      const rhythmTop = topPad + topH + midGap;
      const rhythmH = usableH - topH;

      if (isEnsemble) {
        drawDynamicsTrack(topPad, topH, false);
      } else {
        drawPitchTrack(topPad, topH, false);
      }

      ctx.strokeStyle = 'rgba(51, 65, 85, 0.9)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(0, topPad + topH + midGap / 2);
      ctx.lineTo(w, topPad + topH + midGap / 2);
      ctx.stroke();

      drawRhythmTrack(rhythmTop, rhythmH, true);
    } else if (activeTab === 'dynamics') {
      drawDynamicsTrack(8, h - 28, true);
    } else if (activeTab === 'pitch') {
      drawPitchTrack(8, h - 28, true);
    } else {
      drawRhythmTrack(8, h - 28, true);
    }
  }, [
    activeTab,
    beatUnit,
    isEnsemble,
    containerWidth,
    rmsSeries,
    dynSummary,
    pitchFrames,
    harmSeries,
    driftSeries,
    windowMeasures,
    macroBeats,
    hotspots,
    missions,
    selectedMissionId,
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
    const r = findNearestByTime(rmsSeries, inspectTime, Math.max(0.85, spanSec * 0.08));
    const p = findNearestByTime(pitchFrames, inspectTime, Math.max(0.25, spanSec * 0.03));
    const mb = findNearestByTime(macroBeats, inspectTime, Math.max(1.2, spanSec * 0.08));
    const b = findNearestByTime(bpmSeries, inspectTime, Math.max(0.8, spanSec * 0.08));
    const d = findNearestByTime(driftSeries, inspectTime, Math.max(0.8, spanSec * 0.08));
    const hm = findNearestByTime(harmSeries, inspectTime, Math.max(0.5, spanSec * 0.05));

    // Prefer the active tracked macro-beat's true BPM & drift (switches cleanly with [每拍 ♩ | 每小節]!)
    const driftPct = mb?.driftPct !== undefined ? mb.driftPct : m ? m.tempoDriftPct : d?.value ?? null;
    const actualBpm = mb?.localBpm !== undefined ? mb.localBpm : m ? m.actualBpm : b?.value ?? null;

    let dynLevelLabel: string | null = null;
    let dynToneClass = 'text-emerald-400';
    if (r) {
      if (r.value >= dynSummary.p80Db) {
        dynLevelLabel = '強 (f)';
        dynToneClass = 'text-amber-400';
      } else if (r.value >= dynSummary.p50Db) {
        dynLevelLabel = '中強 (mf)';
        dynToneClass = 'text-emerald-400';
      } else if (r.value >= dynSummary.p10Db) {
        dynLevelLabel = '中弱 (mp)';
        dynToneClass = 'text-cyan-300';
      } else {
        dynLevelLabel = '弱 (p)';
        dynToneClass = 'text-sky-400';
      }
    }

    return {
      measureNumber: m?.measureNumber ?? null,
      isRit: m?.hasRit ?? false,
      isAccel: m?.hasAccel ?? false,
      localKeyLabel: m?.localKeyLabel ?? null,
      dynamicMark: m?.dynamicMark ?? null,
      expressionText: m?.expressionText ?? null,
      rmsDb: r?.value ?? null,
      dynLevelLabel,
      dynToneClass,
      pitch: p,
      macroBeat: mb,
      actualBpm,
      driftPct,
      harmPurity: hm?.value ?? null,
    };
  }, [
    inspectTime,
    windowMeasures,
    rmsSeries,
    dynSummary,
    pitchFrames,
    macroBeats,
    bpmSeries,
    driftSeries,
    harmSeries,
    spanSec,
  ]);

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

  const plotLeftPx = PAD_L;
  const plotWidthPx = Math.max(1, containerWidth - PAD_L - PAD_R);
  const playheadRatio =
    currentTime >= startSec && currentTime <= endSec
      ? Math.max(0, Math.min(1, (currentTime - startSec) / spanSec))
      : null;

  const tabs = isEnsemble
    ? [
        { key: 'dual' as DiagTab, label: '雙軌同步', icon: Layers },
        { key: 'dynamics' as DiagTab, label: '強弱表情', icon: TrendingUp },
        { key: 'rhythm' as DiagTab, label: '大拍節奏', icon: Radio },
      ]
    : [
        { key: 'dual' as DiagTab, label: '雙軌同步', icon: Layers },
        { key: 'pitch' as DiagTab, label: '頻率音準', icon: AudioWaveform },
        { key: 'rhythm' as DiagTab, label: '大拍節奏', icon: Radio },
        { key: 'dynamics' as DiagTab, label: '強弱表情', icon: TrendingUp },
      ];

  const showDynamicsRow = isEnsemble || activeTab === 'dynamics';

  return (
    <div className="rounded-2xl border border-slate-800 bg-[#111622] p-4">
      {/* Header + Mode-Aware Tabs + Macro-Beat Unit Toggle */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-bold text-slate-100">
            <Activity className="h-4 w-4 text-amber-400" />
            <span>{resolvedTitle}</span>
          </h3>
          <p className="mt-0.5 text-[11px] text-slate-400">{resolvedSubtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Macro-beat granularity toggle (Default: quarter-note ♩, optional: 1 macro-beat per measure) */}
          <div
            className="flex items-center gap-0.5 rounded-xl border border-slate-800 bg-[#080b12] p-1 text-[11px]"
            title="切換大拍抓拍單位：四分音符每拍 或 每小節 1 大拍"
          >
            <span className="px-1.5 text-[10px] text-slate-500">大拍</span>
            <button
              onClick={() => setBeatUnit('quarter')}
              className={`rounded-lg px-2 py-1 font-bold transition cursor-pointer ${
                beatUnit === 'quarter'
                  ? 'bg-slate-700 text-amber-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              每拍 ♩
            </button>
            <button
              onClick={() => setBeatUnit('measure')}
              className={`rounded-lg px-2 py-1 font-bold transition cursor-pointer ${
                beatUnit === 'measure'
                  ? 'bg-slate-700 text-amber-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              每小節
            </button>
          </div>

          <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-[#080b12] p-1 text-xs">
            {tabs.map((tab) => {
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
      </div>

      {/* Live Numerical Inspector Strip: Option 1 concise single-line rows (zero wrap jitter, always keeps both primary tracks visible!) */}
      <div className="mb-2.5 space-y-1 rounded-xl border border-slate-800/90 bg-[#090d16] px-3 py-2 font-mono-num text-[11px]">
        {/* Row 1: Position + Summary Pills */}
        <div className="flex h-5 items-center justify-between gap-2 overflow-hidden">
          <span className="flex shrink-0 items-center gap-1 font-bold text-amber-300 whitespace-nowrap">
            <Crosshair className="h-3.5 w-3.5" />
            {inspection.measureNumber !== null ? `m.${inspection.measureNumber} · ` : ''}
            {inspection.localKeyLabel ? `${inspection.localKeyLabel} · ` : ''}
            {formatTimePrecise(inspectTime)}
          </span>
          <div className="flex shrink-0 items-center gap-1 text-[10px]">
            {isEnsemble ? (
              <span className="rounded bg-cyan-500/10 px-1.5 py-0.5 text-cyan-300 whitespace-nowrap">
                動態 {windowStats.rangeDb.toFixed(1)}dB
              </span>
            ) : (
              windowStats.inTunePct !== null && (
                <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300 whitespace-nowrap">
                  準音 {windowStats.inTunePct}%
                </span>
              )
            )}
            {windowStats.steadyBeatPct !== null && (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-amber-300 whitespace-nowrap">
                穩拍 {windowStats.steadyBeatPct}%
                <span className="hidden sm:inline"> (±{windowStats.avgTimingMs}ms)</span>
              </span>
            )}
          </div>
        </div>

        {/* Row 2: Ensemble -> Dynamics Expression | Solo -> Frequency Pitch (locked to 1 line) */}
        <div className="h-5 leading-5 truncate whitespace-nowrap text-slate-200">
          {showDynamicsRow ? (
            <>
              <span className="text-slate-400">強弱：</span>
              {inspection.rmsDb !== null ? (
                <>
                  <strong className={inspection.dynToneClass}>{inspection.dynLevelLabel}</strong>
                  <span className="text-slate-400"> · {inspection.rmsDb.toFixed(1)} dB</span>
                  {inspection.dynamicMark && (
                    <span className="ml-1.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                      譜 {inspection.dynamicMark}
                    </span>
                  )}
                  {isEnsemble && inspection.harmPurity !== null && (
                    <span className="hidden text-slate-400 sm:inline">
                      {' '}
                      · 和聲 {Math.round(inspection.harmPurity)}分
                    </span>
                  )}
                </>
              ) : (
                <span className="text-slate-400">—</span>
              )}
            </>
          ) : inspection.pitch && inspection.pitch.cents !== null && inspection.pitch.freq !== null ? (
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
            <span className="text-slate-400">頻率：—</span>
          )}
        </div>

        {/* Row 3: Macro-Beat Rhythm (locked to 1 line) */}
        <div className="h-5 leading-5 truncate whitespace-nowrap text-slate-200">
          <span className="text-slate-400">大拍：</span>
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
          {inspection.macroBeat && inspection.macroBeat.errMs !== null && !inspection.isRit && !inspection.isAccel && (
            <span
              className={
                Math.abs(inspection.macroBeat.errMs) <= (isEnsemble ? 38 : 30)
                  ? ' text-emerald-400'
                  : inspection.macroBeat.errMs < 0
                  ? ' text-orange-400'
                  : ' text-sky-400'
              }
            >
              {' '}
              ({Math.abs(inspection.macroBeat.errMs) <= (isEnsemble ? 38 : 30)
                ? `±${Math.round(Math.abs(inspection.macroBeat.errMs))}ms`
                : inspection.macroBeat.errMs < 0
                ? `${Math.round(inspection.macroBeat.errMs)}ms`
                : `+${Math.round(inspection.macroBeat.errMs)}ms`})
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

        {hoverXRatio !== null && containerWidth > 0 && (
          <div
            style={{ left: `${plotLeftPx + hoverXRatio * plotWidthPx}px` }}
            className="pointer-events-none absolute top-0 bottom-0 w-px bg-slate-300/60"
          />
        )}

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
              <span className="text-slate-400">點問題處試聽：</span>
              {hotspots.map((hp) => {
                const style =
                  hp.kind === 'sharp'
                    ? 'border-rose-500/45 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                    : hp.kind === 'dyn_peak'
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                    : hp.kind === 'dyn_flat' || hp.kind === 'flat'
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
              ✓ 此區間強弱與大拍穩定，點圖任意處可跳播
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
          {isEnsemble ? (
            <>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-amber-400" /> 強音 f
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-emerald-400" /> 中強／大拍穩
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-orange-400" /> 大拍趕
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-sky-400" /> 弱音 p／大拍拖
              </span>
            </>
          ) : (
            <>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-emerald-400" /> 準／大拍穩
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-rose-400" /> 音偏高
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-orange-400" /> 大拍趕
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-sky-400" /> 音偏低／大拍拖
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
