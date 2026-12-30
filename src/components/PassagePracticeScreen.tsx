import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  AudioWaveform,
  CheckCircle2,
  Circle,
  Loader2,
  Mic,
  MicOff,
  Minus,
  Pause,
  Play,
  Plus,
  Radio,
  Repeat,
  Square,
  Trophy,
  Upload,
  Volume2,
} from 'lucide-react';
import {
  AnalysisMode,
  AnalysisResult,
  MeasureAlignment,
  OnsetEvent,
  ParsedScore,
  PracticeMission,
  ReferenceA4,
  Temperament,
  VerificationResult,
} from '../types/analysis';
import { PassageOverlayPlayer } from '../audio/clickOverlayPlayer';
import { ConservatoryAudioRig, MetronomeSpacing } from '../audio/droneMetronome';
import { LiveMicFrame, LiveMicMonitor } from '../audio/liveMicMonitor';
import { abortRecorder, createCrossBrowserRecorder } from '../audio/mediaRecorder';
import { analyzeAudioBuffer } from '../audio/analyzer';
import { formatTime, NOTE_NAMES } from '../audio/intonation';
import { ScoreSheet } from './ScoreSheet';
import { BeforeAfterComparePanel } from './BeforeAfterComparePanel';
import { VisualPitchRhythmPanel } from './VisualPitchRhythmPanel';
import { clearTransport, publishTransport } from './StickyTransportBar';

interface PassagePracticeScreenProps {
  mode: AnalysisMode;
  mission: PracticeMission;
  audioBuffer: AudioBuffer | null;
  originalAudioUrl: string;
  beforeAnalysis: AnalysisResult;
  onsets: OnsetEvent[];
  parsedScore: ParsedScore | null;
  selectedPartIndex: number | 'all';
  measureAlignments: MeasureAlignment[];
  referenceA4: ReferenceA4;
  temperament: Temperament;
  isCompleted: boolean;
  onSelectPart: (idx: number | 'all') => void;
  onBack: () => void;
  onMarkCompleted: (missionId: string) => void;
}

const STACK_GUIDE = [
  '1. 大提琴（根音）',
  '2. + 中提琴',
  '3. + 二提',
  '4. + 一提（微調三度）',
];

export const PassagePracticeScreen: React.FC<PassagePracticeScreenProps> = ({
  mode,
  mission,
  audioBuffer,
  originalAudioUrl,
  beforeAnalysis,
  onsets,
  parsedScore,
  selectedPartIndex,
  measureAlignments,
  referenceA4,
  temperament,
  isCompleted,
  onSelectPart,
  onBack,
  onMarkCompleted,
}) => {
  const [checkedSteps, setCheckedSteps] = useState<boolean[]>(
    mission.drillSteps.map(() => false)
  );

  // Tool 1: Passage Replay + Steady Click Overlay
  const overlayRef = useRef<PassageOverlayPlayer | null>(null);
  const [isLoopPlaying, setIsLoopPlaying] = useState(false);
  const [overlayClick, setOverlayClick] = useState(mission.category === 'tempo' || mission.category === 'articulation');
  const [loopCurrentTime, setLoopCurrentTime] = useState(mission.start);

  // Tool 2: Metronome with Leave-Out Spacing (每拍 / 第1拍 / 兩小節留白)
  const rigRef = useRef<ConservatoryAudioRig | null>(null);
  const [metroOn, setMetroOn] = useState(false);
  const [metroBpm, setMetroBpm] = useState(
    Math.max(48, Math.min(208, Math.round(mission.drillSettings.targetBpm || 120)))
  );
  const [beatsPerBar, setBeatsPerBar] = useState(
    parsedScore?.measures[0]?.beatsPerMeasure === 2 ? 2 : 4
  );
  const [metroSpacing, setMetroSpacing] = useState<MetronomeSpacing>('downbeat-only');
  const [activeBeatIdx, setActiveBeatIdx] = useState(-1);
  const [activeBeatAudible, setActiveBeatAudible] = useState(true);

  // Tool 3: Freeze-Note Intonation Monitor (Explicit Sharp +Xc / Flat -Xc) + Group Drone
  const micRef = useRef<LiveMicMonitor | null>(null);
  const [tunerOn, setTunerOn] = useState(false);
  const [liveFrame, setLiveFrame] = useState<LiveMicFrame | null>(null);
  const [droneOn, setDroneOn] = useState(false);
  const [droneRoot, setDroneRoot] = useState(mission.drillSettings.droneKey || 'C');
  const [micError, setMicError] = useState<string | null>(null);

  // Same-Page PK Verification Recording
  const [isRecording, setIsRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);
  const [isGrading, setIsGrading] = useState(false);
  const [verification, setVerification] = useState<VerificationResult | null>(null);
  const [afterAudioBuffer, setAfterAudioBuffer] = useState<AudioBuffer | null>(null);
  const [afterAnalysis, setAfterAnalysis] = useState<AnalysisResult | null>(null);
  const [playingSlot, setPlayingSlot] = useState<'before' | 'after' | null>(null);

  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const recStreamRef = useRef<MediaStream | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recTimerRef = useRef<number | null>(null);
  const abAudioRef = useRef<HTMLAudioElement | null>(null);
  const abCtxRef = useRef<AudioContext | null>(null);
  const abSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const spotTimerRef = useRef<number | null>(null);
  const afterAudioUrlRef = useRef<string | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const [isSpotPlaying, setIsSpotPlaying] = useState(false);

  // Memoize ScoreSheet array props so React.memo prevents re-renders during tuner/metronome ticks
  const singleMissionList = useMemo(() => [mission], [mission]);
  const completedIdsList = useMemo(
    () => (isCompleted ? [mission.id] : []),
    [isCompleted, mission.id]
  );

  const stopAB = () => {
    if (spotTimerRef.current !== null) {
      clearInterval(spotTimerRef.current);
      spotTimerRef.current = null;
    }
    setIsSpotPlaying(false);
    if (abSrcRef.current) {
      try {
        abSrcRef.current.onended = null;
        abSrcRef.current.stop();
        abSrcRef.current.disconnect();
      } catch {
        // ignore
      }
      abSrcRef.current = null;
    }
    if (abAudioRef.current) {
      abAudioRef.current.pause();
      abAudioRef.current = null;
    }
    setPlayingSlot(null);
  };

  useEffect(() => {
    isMountedRef.current = true;
    const overlay = new PassageOverlayPlayer();
    const rig = new ConservatoryAudioRig();
    const mic = new LiveMicMonitor();
    overlayRef.current = overlay;
    rigRef.current = rig;
    micRef.current = mic;

    overlay.setOnTimeUpdate((t) => setLoopCurrentTime(t));
    overlay.setBuffer(audioBuffer);

    return () => {
      isMountedRef.current = false;
      overlay.dispose();
      rig.dispose();
      mic.stop();
      if (recTimerRef.current) {
        clearInterval(recTimerRef.current);
        recTimerRef.current = null;
      }
      if (spotTimerRef.current !== null) {
        clearInterval(spotTimerRef.current);
        spotTimerRef.current = null;
      }
      abortRecorder(mediaRecRef.current, recStreamRef.current);
      mediaRecRef.current = null;
      recStreamRef.current = null;
      if (abSrcRef.current) {
        try {
          abSrcRef.current.onended = null;
          abSrcRef.current.stop();
        } catch {
          // ignore
        }
        abSrcRef.current = null;
      }
      if (abCtxRef.current && abCtxRef.current.state !== 'closed') {
        abCtxRef.current.close().catch(() => {});
        abCtxRef.current = null;
      }
      abAudioRef.current?.pause();
      abAudioRef.current = null;
      if (afterAudioUrlRef.current) {
        URL.revokeObjectURL(afterAudioUrlRef.current);
        afterAudioUrlRef.current = null;
      }
    };
  }, [audioBuffer]);

  useEffect(() => {
    overlayRef.current?.setOverlayClick(overlayClick);
  }, [overlayClick]);

  useEffect(() => {
    overlayRef.current?.setBpm(metroBpm);
    if (metroOn) {
      rigRef.current?.updateMetronome({ bpm: metroBpm, beatsPerBar, spacing: metroSpacing });
    }
  }, [metroOn, metroBpm, beatsPerBar, metroSpacing]);

  useEffect(() => {
    if (droneOn) {
      rigRef.current?.updateDrone({
        root: droneRoot,
        octave: 3,
        referenceA4,
        includeFifth: true,
        volume: 0.65,
      });
    }
  }, [droneOn, droneRoot, referenceA4]);

  useEffect(() => {
    micRef.current?.configure({ referenceA4, temperament, keyRoot: droneRoot });
  }, [referenceA4, temperament, droneRoot]);

  const toggleReplayLoop = async () => {
    if (!overlayRef.current || !audioBuffer) return;
    if (isLoopPlaying) {
      overlayRef.current.stop();
      setIsLoopPlaying(false);
    } else {
      stopAB();
      // Align steady click overlay to the first musical onset inside [mission.start, mission.end]
      const firstOnset = onsets.find((o) => o.time >= mission.start && o.time <= mission.start + 0.8);
      const onsetOffset = firstOnset ? Math.max(0, firstOnset.time - mission.start) : 0;
      await overlayRef.current.play({
        start: mission.start,
        end: mission.end,
        bpm: metroBpm,
        overlayClick,
        firstOnsetOffsetSec: onsetOffset,
      });
      setIsLoopPlaying(true);
    }
  };

  const toggleMetronome = async () => {
    if (!rigRef.current) return;
    if (metroOn) {
      rigRef.current.stopMetronome();
      setMetroOn(false);
      setActiveBeatIdx(-1);
    } else {
      await rigRef.current.startMetronome({
        bpm: metroBpm,
        beatsPerBar,
        spacing: metroSpacing,
        volume: 0.78,
        onBeat: (idx, isAudible) => {
          setActiveBeatIdx(idx);
          setActiveBeatAudible(isAudible);
        },
      });
      setMetroOn(true);
    }
  };

  const toggleTuner = async () => {
    if (!micRef.current) return;
    if (tunerOn) {
      micRef.current.stop();
      setTunerOn(false);
      setLiveFrame(null);
      return;
    }
    setMicError(null);
    try {
      micRef.current.configure({ referenceA4, temperament, keyRoot: droneRoot });
      await micRef.current.start((frame) => setLiveFrame(frame));
      setTunerOn(true);
    } catch {
      setMicError('無法開啟麥克風，請允許瀏覽器使用麥克風權限。');
    }
  };

  const toggleDrone = async () => {
    if (!rigRef.current) return;
    if (droneOn) {
      rigRef.current.stopDrone();
      setDroneOn(false);
    } else {
      await rigRef.current.startDrone({
        root: droneRoot,
        octave: 3,
        referenceA4,
        includeFifth: true,
        volume: 0.65,
      });
      setDroneOn(true);
    }
  };

  const gradeNewBlob = async (blob: Blob) => {
    if (!isMountedRef.current) return;
    setIsGrading(true);
    setMicError(null);
    const ctx = new AudioContext();
    try {
      const buf = await ctx.decodeAudioData((await blob.arrayBuffer()).slice(0));
      if (!isMountedRef.current) return;

      const res = await analyzeAudioBuffer(buf, {
        mode,
        referenceA4,
        temperament,
      });
      if (!isMountedRef.current) return;

      const dimScore =
        mission.category === 'tempo'
          ? res.metrics.scores.tempo
          : mission.category === 'intonation'
          ? res.metrics.scores.intonation
          : mission.category === 'articulation'
          ? res.metrics.scores.articulation
          : res.metrics.scores.dynamics;

      const afterScore = Math.round(dimScore * 0.65 + res.metrics.overallScore * 0.35);
      const beforeScore = mission.baselineScore;
      const delta = afterScore - beforeScore;
      const passed = afterScore >= 78 || delta >= 4;

      const prevUrl = afterAudioUrlRef.current;
      const nextUrl = URL.createObjectURL(blob);
      afterAudioUrlRef.current = nextUrl;
      if (prevUrl) {
        window.setTimeout(() => URL.revokeObjectURL(prevUrl), 1000);
      }

      const extraNote =
        mission.category === 'intonation' && res.metrics.avgAbsCents !== null
          ? `（目前平均音準偏差 ±${res.metrics.avgAbsCents} cents）`
          : mission.category === 'tempo'
          ? `（目前最大速度漂移 ${res.metrics.maxDriftPct}%）`
          : '';

      setAfterAudioBuffer(buf);
      setAfterAnalysis(res);
      setVerification({
        missionId: mission.id,
        recordedAt: Date.now(),
        beforeScore,
        afterScore,
        deltaScore: delta,
        passed,
        summary: passed
          ? `這段明顯改好了！${extraNote}`
          : `有進步空間，可以對照下方圖表與錄音再微調一次 ${extraNote}`,
        afterAudioUrl: nextUrl,
      });

      if (passed) onMarkCompleted(mission.id);
    } catch {
      if (isMountedRef.current) {
        setMicError('分析錄音失敗，請再錄一次。');
      }
    } finally {
      ctx.close().catch(() => {});
      if (isMountedRef.current) {
        setIsGrading(false);
      }
    }
  };

  const startVerifyRecord = async () => {
    stopAB();
    if (isLoopPlaying) {
      overlayRef.current?.stop();
      setIsLoopPlaying(false);
    }
    if (metroOn) {
      rigRef.current?.stopMetronome();
      setMetroOn(false);
    }
    if (tunerOn) {
      micRef.current?.stop();
      setTunerOn(false);
    }
    setMicError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (!isMountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      recStreamRef.current = stream;
      const { recorder: mr, mimeType } = createCrossBrowserRecorder(stream);
      recChunksRef.current = [];
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) recChunksRef.current.push(e.data);
      };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (recStreamRef.current === stream) recStreamRef.current = null;
        if (mediaRecRef.current === mr) mediaRecRef.current = null;
        if (!isMountedRef.current) return;
        const blob = new Blob(
          recChunksRef.current,
          mimeType ? { type: mimeType } : undefined
        );
        if (blob.size < 1200) {
          setMicError('錄音時間太短，請拉完這段後再停止。');
          return;
        }
        await gradeNewBlob(blob);
      };
      mediaRecRef.current = mr;
      mr.start(250);
      setIsRecording(true);
      setRecSec(0);
      recTimerRef.current = window.setInterval(() => setRecSec((s) => s + 1), 1000);
    } catch (err) {
      abortRecorder(mediaRecRef.current, recStreamRef.current);
      mediaRecRef.current = null;
      recStreamRef.current = null;
      setMicError(
        err instanceof Error && err.message.includes('瀏覽器')
          ? err.message
          : '無法開啟麥克風，請允許瀏覽器權限。'
      );
    }
  };

  const stopVerifyRecord = () => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    mediaRecRef.current?.stop();
    setIsRecording(false);
  };

  // Sample-accurate Web Audio A/B playback (fixes iPad/Safari currentTime seek bug before loadedmetadata!)
  const playAB = async (slot: 'before' | 'after') => {
    if (playingSlot === slot) {
      stopAB();
      return;
    }
    stopAB();
    if (isLoopPlaying) {
      overlayRef.current?.stop();
      setIsLoopPlaying(false);
    }

    const buf = slot === 'before' ? audioBuffer : afterAudioBuffer;
    if (buf) {
      try {
        if (!abCtxRef.current || abCtxRef.current.state === 'closed') {
          abCtxRef.current = new AudioContext();
        }
        if (abCtxRef.current.state === 'suspended') {
          await abCtxRef.current.resume();
        }
        const src = abCtxRef.current.createBufferSource();
        src.buffer = buf;
        src.connect(abCtxRef.current.destination);
        src.onended = () => {
          if (abSrcRef.current === src) {
            abSrcRef.current = null;
            if (isMountedRef.current) setPlayingSlot(null);
          }
        };
        if (slot === 'before') {
          const offset = Math.max(0, Math.min(mission.start, Math.max(0, buf.duration - 0.1)));
          const dur = Math.max(0.2, Math.min(mission.end, buf.duration) - offset);
          src.start(0, offset, dur);
        } else {
          src.start(0);
        }
        abSrcRef.current = src;
        setPlayingSlot(slot);
        return;
      } catch {
        // Fall through to HTMLAudio fallback
      }
    }

    const url = slot === 'before' ? originalAudioUrl : verification?.afterAudioUrl;
    if (!url) return;
    const audio = new Audio(url);
    abAudioRef.current = audio;
    const startPlayback = () => {
      if (slot === 'before') {
        try {
          audio.currentTime = mission.start;
        } catch {
          // ignore
        }
        audio.ontimeupdate = () => {
          if (audio.currentTime >= mission.end) {
            audio.pause();
            if (isMountedRef.current) setPlayingSlot(null);
          }
        };
      }
      audio.onended = () => {
        if (isMountedRef.current) setPlayingSlot(null);
      };
      audio.play().catch(() => {
        if (isMountedRef.current) setPlayingSlot(null);
      });
    };
    if (slot === 'before' && audio.readyState < 1) {
      audio.onloadedmetadata = startPlayback;
    } else {
      startPlayback();
    }
    setPlayingSlot(slot);
  };

  // Click any red/blue point on the zoomed passage frequency/rhythm chart to hear that exact spot!
  const handleInspectSeek = React.useCallback(
    async (spotSec: number, autoPlay = true) => {
      const clamped = Math.max(mission.start, Math.min(mission.end - 0.15, spotSec));
      setLoopCurrentTime(clamped);
      if (!autoPlay || !audioBuffer) return;

      stopAB();
      if (isLoopPlaying) {
        overlayRef.current?.stop();
        setIsLoopPlaying(false);
      }

      try {
        if (!abCtxRef.current || abCtxRef.current.state === 'closed') {
          abCtxRef.current = new AudioContext();
        }
        if (abCtxRef.current.state === 'suspended') {
          await abCtxRef.current.resume();
        }
        const ctx = abCtxRef.current;
        const dur = Math.max(0.4, Math.min(4.0, mission.end - clamped));
        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(ctx.destination);
        const startCtx = ctx.currentTime;

        src.onended = () => {
          if (abSrcRef.current === src) {
            abSrcRef.current = null;
            if (spotTimerRef.current !== null) {
              clearInterval(spotTimerRef.current);
              spotTimerRef.current = null;
            }
            if (isMountedRef.current) setIsSpotPlaying(false);
          }
        };

        src.start(0, clamped, dur);
        abSrcRef.current = src;
        setIsSpotPlaying(true);

        spotTimerRef.current = window.setInterval(() => {
          if (!isMountedRef.current) return;
          const elapsed = Math.max(0, ctx.currentTime - startCtx);
          setLoopCurrentTime(Math.min(mission.end, clamped + elapsed));
        }, 100);
      } catch {
        // ignore audio decode/play error
      }
    },
    [audioBuffer, isLoopPlaying, mission.start, mission.end]
  );

  const rangeLabel =
    mission.startMeasure !== null && mission.endMeasure !== null
      ? `第 ${mission.startMeasure}–${mission.endMeasure} 小節`
      : `${formatTime(mission.start)}–${formatTime(mission.end)}`;

  const currentPassageMeasure =
    measureAlignments.find((a) => loopCurrentTime >= a.startTime && loopCurrentTime <= a.endTime)
      ?.measureNumber ?? mission.startMeasure;

  // Keep always-visible top sticky Play/Pause bar synchronized with passage loop/spot playback
  const passageTransportRef = useRef({
    toggleSticky: () => {
      if (isSpotPlaying) {
        stopAB();
      } else {
        toggleReplayLoop();
      }
    },
    restartSticky: () => {
      const wasPlaying = isLoopPlaying || isSpotPlaying;
      stopAB();
      overlayRef.current?.stop();
      setIsLoopPlaying(false);
      setLoopCurrentTime(mission.start);
      if (wasPlaying) {
        // Restart loop cleanly from passage start
        window.setTimeout(() => {
          if (isMountedRef.current) toggleReplayLoop();
        }, 20);
      }
    },
    seekSticky: (sec: number) => {
      handleInspectSeek(sec, isLoopPlaying || isSpotPlaying);
    },
  });
  passageTransportRef.current = {
    toggleSticky: () => {
      if (isSpotPlaying) {
        stopAB();
      } else {
        toggleReplayLoop();
      }
    },
    restartSticky: () => {
      const wasPlaying = isLoopPlaying || isSpotPlaying;
      stopAB();
      overlayRef.current?.stop();
      setIsLoopPlaying(false);
      setLoopCurrentTime(mission.start);
      if (wasPlaying) {
        window.setTimeout(() => {
          if (isMountedRef.current) {
            const firstOnset = onsets.find((o) => o.time >= mission.start && o.time <= mission.start + 0.8);
            const onsetOffset = firstOnset ? Math.max(0, firstOnset.time - mission.start) : 0;
            overlayRef.current?.play({
              start: mission.start,
              end: mission.end,
              bpm: metroBpm,
              overlayClick,
              firstOnsetOffsetSec: onsetOffset,
            });
            setIsLoopPlaying(true);
          }
        }, 20);
      }
    },
    seekSticky: (sec: number) => {
      handleInspectSeek(sec, isLoopPlaying || isSpotPlaying);
    },
  };

  useEffect(() => {
    publishTransport({
      visible: true,
      label: `段落循環 · ${rangeLabel}${overlayClick ? '（疊拍中）' : ''}`,
      isPlaying: isLoopPlaying || isSpotPlaying,
      currentTime: loopCurrentTime,
      startTime: mission.start,
      endTime: mission.end,
      currentMeasure: currentPassageMeasure,
      canSeek: true,
      onTogglePlay: () => passageTransportRef.current.toggleSticky(),
      onRestart: () => passageTransportRef.current.restartSticky(),
      onSeek: (sec) => passageTransportRef.current.seekSticky(sec),
    });
  }, [
    rangeLabel,
    overlayClick,
    isLoopPlaying,
    isSpotPlaying,
    loopCurrentTime,
    mission.start,
    mission.end,
    currentPassageMeasure,
  ]);

  useEffect(() => {
    return () => clearTransport();
  }, []);

  const loopPct =
    mission.end > mission.start
      ? Math.max(0, Math.min(100, ((loopCurrentTime - mission.start) / (mission.end - mission.start)) * 100))
      : 0;

  const cents = liveFrame?.cents ?? null;
  const tunerPosPct = cents !== null ? Math.max(4, Math.min(96, 50 + (cents / 50) * 46)) : 50;
  const isInTune = cents !== null && Math.abs(cents) <= 6;

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          onClick={() => {
            stopAB();
            if (recTimerRef.current) {
              clearInterval(recTimerRef.current);
              recTimerRef.current = null;
            }
            abortRecorder(mediaRecRef.current, recStreamRef.current);
            mediaRecRef.current = null;
            recStreamRef.current = null;
            overlayRef.current?.stop();
            rigRef.current?.dispose();
            micRef.current?.stop();
            onBack();
          }}
          className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>回整首樂譜</span>
        </button>

        <div className="flex items-center gap-2">
          <span className="rounded-lg bg-amber-500/20 px-3 py-1 text-xs font-bold text-amber-300">
            練習段落 · {rangeLabel}
          </span>
          {isCompleted && (
            <span className="flex items-center gap-1 rounded-lg bg-emerald-500/20 px-3 py-1 text-xs font-bold text-emerald-300">
              <CheckCircle2 className="h-4 w-4" /> 已改好
            </span>
          )}
        </div>
      </div>

      {/* Mission Diagnosis + 3-Step Checklist */}
      <div className="rounded-2xl border border-amber-500/35 bg-gradient-to-r from-amber-500/12 via-[#131a29] to-[#111622] p-5">
        <h2 className="text-lg font-bold text-white">
          {rangeLabel}：{mission.title}
        </h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-300">{mission.reason}</p>

        <div className="mt-3.5 grid grid-cols-1 gap-2 md:grid-cols-3">
          {mission.drillSteps.map((step, idx) => {
            const checked = checkedSteps[idx];
            return (
              <button
                key={idx}
                onClick={() => setCheckedSteps((prev) => prev.map((v, i) => (i === idx ? !v : v)))}
                className={`flex items-start gap-2.5 rounded-xl border p-3 text-left text-xs transition cursor-pointer ${
                  checked
                    ? 'border-emerald-500/50 bg-emerald-500/12 text-emerald-200'
                    : 'border-slate-800 bg-[#0d121c] text-slate-200 hover:border-slate-700'
                }`}
              >
                {checked ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <Circle className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                )}
                <span className={checked ? 'line-through opacity-80' : ''}>
                  <strong className="text-amber-300">步驟 {idx + 1}：</strong>
                  {step}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Focused 4–8 Bar Sheet Music */}
      {parsedScore && mission.startMeasure !== null && mission.endMeasure !== null && (
        <div className="rounded-2xl border border-slate-800 bg-[#111622] p-4">
          <ScoreSheet
            scoreXml={parsedScore.rawXml}
            partNames={parsedScore.partNames}
            selectedPartIndex={selectedPartIndex}
            onSelectPart={onSelectPart}
            measureAlignments={measureAlignments}
            missions={singleMissionList}
            completedMissionIds={completedIdsList}
            currentTime={loopCurrentTime}
            isPlaying={isLoopPlaying || isSpotPlaying}
            fromMeasure={mission.startMeasure}
            toMeasure={mission.endMeasure}
            defaultZoom={selectedPartIndex === 'all' ? 0.88 : 1.18}
          />
        </div>
      )}

      {/* Zoomed Passage Visual Comparator (Synced with Loop & Sheet Music!) */}
      <VisualPitchRhythmPanel
        analysis={beforeAnalysis}
        measureAlignments={measureAlignments}
        windowStart={mission.start}
        windowEnd={mission.end}
        currentTime={loopCurrentTime}
        isPlaying={isLoopPlaying || isSpotPlaying}
        title={
          beforeAnalysis.mode === 'ensemble'
            ? `${rangeLabel} 強弱表情 × 大拍檢視`
            : `${rangeLabel} 頻率音準 × 大拍檢視`
        }
        subtitle={
          beforeAnalysis.mode === 'ensemble'
            ? '橘強 · 藍弱 · 綠穩大拍，點圖直接試聽'
            : '紅偏高 · 藍偏低 · 橘趕拍，點圖直接試聽'
        }
        onSeek={handleInspectSeek}
      />

      {/* 3-Tool Focused Practice Deck */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Tool 1: Passage Loop Replay + Steady Click Overlay */}
        <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-[#111622] p-5">
          <div>
            <div className="mb-3 flex items-center gap-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
                <Repeat className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">1. 重聽這段</h3>
                <p className="text-[11px] text-slate-400">反覆試聽這幾小節</p>
              </div>
            </div>

            <div className="mb-3 rounded-xl border border-slate-800 bg-[#0b0f18] p-3">
              <div className="mb-1.5 flex justify-between font-mono-num text-[11px] text-slate-400">
                <span>{formatTime(mission.start)}</span>
                <span className="font-semibold text-amber-300">{formatTime(loopCurrentTime)}</span>
                <span>{formatTime(mission.end)}</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-amber-400 transition-all duration-75"
                  style={{ width: `${loopPct}%` }}
                />
              </div>
            </div>

            <label className="flex items-start gap-2.5 rounded-xl border border-slate-800 bg-[#0b0f18] p-3 text-xs text-slate-200 cursor-pointer hover:border-amber-500/40">
              <input
                type="checkbox"
                checked={overlayClick}
                onChange={(e) => setOverlayClick(e.target.checked)}
                className="mt-0.5 accent-amber-400"
              />
              <div>
                <div className="font-semibold text-amber-300">疊加穩定拍點（{metroBpm} BPM）</div>
                <div className="mt-0.5 text-[11px] text-slate-400">
                  對照穩定拍點聽出趕拍或拖拍
                </div>
              </div>
            </label>
          </div>

          <button
            onClick={toggleReplayLoop}
            disabled={!audioBuffer}
            className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-amber-500 py-3 text-sm font-bold text-slate-950 hover:bg-amber-400 disabled:opacity-40 cursor-pointer"
          >
            {isLoopPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4 fill-current" />}
            <span>{isLoopPlaying ? '暫停重聽' : '循環重聽這段'}</span>
          </button>
        </div>

        {/* Tool 2: Leave-Out Bar Metronome */}
        <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-[#111622] p-5">
          <div>
            <div className="mb-3 flex items-center gap-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                <Radio className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">2. 留白節拍器</h3>
                <p className="text-[11px] text-slate-400">減少拍點，練穩內在脈動</p>
              </div>
            </div>

            {/* Beat LEDs */}
            <div className="mb-3 flex items-center justify-center gap-3 rounded-xl border border-slate-800 bg-[#0b0f18] py-3">
              {Array.from({ length: beatsPerBar }).map((_, idx) => {
                const isLit = metroOn && activeBeatIdx === idx;
                return (
                  <div
                    key={idx}
                    className={`flex h-8 w-8 items-center justify-center rounded-full font-mono-num text-xs font-bold transition-all ${
                      isLit
                        ? activeBeatAudible
                          ? 'scale-110 bg-amber-400 text-slate-950 shadow-lg shadow-amber-500/40'
                          : 'scale-105 bg-slate-600 text-white'
                        : 'bg-slate-800 text-slate-500'
                    }`}
                  >
                    {idx + 1}
                  </div>
                );
              })}
            </div>

            {/* 3 Leave-Out Spacing Modes */}
            <div className="mb-3 grid grid-cols-3 gap-1.5 text-[11px]">
              {[
                { key: 'every-beat' as MetronomeSpacing, label: '每拍響' },
                { key: 'downbeat-only' as MetronomeSpacing, label: '只響第 1 拍' },
                { key: 'every-2-bars' as MetronomeSpacing, label: '兩小節留白' },
              ].map((opt) => (
                <button
                  key={opt.key}
                  onClick={() => setMetroSpacing(opt.key)}
                  className={`rounded-xl border py-2 font-bold transition cursor-pointer ${
                    metroSpacing === opt.key
                      ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                      : 'border-slate-800 bg-[#0b0f18] text-slate-400 hover:bg-slate-800'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* BPM + BeatsPerBar */}
            <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-[#0b0f18] px-3 py-2">
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setMetroBpm((b) => Math.max(48, b - 2))}
                  className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 cursor-pointer"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="font-mono-num w-20 text-center text-base font-bold text-white">
                  {metroBpm} BPM
                </span>
                <button
                  onClick={() => setMetroBpm((b) => Math.min(208, b + 2))}
                  className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="flex gap-1 text-[11px]">
                {[2, 3, 4].map((b) => (
                  <button
                    key={b}
                    onClick={() => setBeatsPerBar(b)}
                    className={`rounded-md px-2 py-1 font-mono-num cursor-pointer ${
                      beatsPerBar === b ? 'bg-slate-700 text-white font-bold' : 'text-slate-400'
                    }`}
                  >
                    {b}/4
                  </button>
                ))}
              </div>
            </div>
          </div>

          <button
            onClick={toggleMetronome}
            className={`mt-4 flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-bold cursor-pointer ${
              metroOn
                ? 'bg-emerald-400 text-slate-950 hover:bg-emerald-300'
                : 'bg-slate-800 text-slate-100 hover:bg-slate-700'
            }`}
          >
            <Radio className="h-4 w-4" />
            <span>{metroOn ? '關閉節拍器' : '開啟節拍器'}</span>
          </button>
        </div>

        {/* Tool 3: Freeze-Note Intonation Monitor (Explicit Sharp / Flat) + Group Drone */}
        <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-[#111622] p-5">
          <div>
            <div className="mb-3 flex items-center gap-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/15 text-violet-400">
                <AudioWaveform className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">3. 定格對音</h3>
                <p className="text-[11px] text-slate-400">
                  長音停 3 秒測音準（A4={referenceA4}Hz）
                </p>
              </div>
            </div>

            {/* Live Sharp / Flat Meter */}
            <div className="rounded-xl border border-slate-800 bg-[#0b0f18] p-3.5 text-center">
              <div className="flex items-baseline justify-center gap-2.5">
                <span className="font-mono-num text-3xl font-bold text-white">
                  {liveFrame?.noteName ?? '—'}
                </span>
                <span
                  className={`font-mono-num text-sm font-bold ${
                    cents === null
                      ? 'text-slate-500'
                      : isInTune
                      ? 'text-emerald-400'
                      : cents > 0
                      ? 'text-rose-400'
                      : 'text-amber-400'
                  }`}
                >
                  {cents === null
                    ? tunerOn
                      ? '請拉出長音'
                      : '開啟測音'
                    : isInTune
                    ? '準 ✓'
                    : cents > 0
                    ? `偏高 +${Math.round(cents)}c`
                    : `偏低 ${Math.round(cents)}c`}
                </span>
              </div>

              <div className="relative mt-3 h-3.5 rounded-full bg-slate-800">
                <div className="absolute inset-y-0 left-1/2 w-[18%] -translate-x-1/2 rounded-full bg-emerald-500/25 border border-emerald-400/60" />
                <div className="absolute inset-y-0 left-1/2 w-0.5 bg-emerald-400" />
                {cents !== null && (
                  <div
                    style={{ left: `${tunerPosPct}%` }}
                    className={`absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white transition-all duration-75 ${
                      isInTune ? 'bg-emerald-400' : cents > 0 ? 'bg-rose-400' : 'bg-amber-400'
                    }`}
                  />
                )}
              </div>
              <div className="mt-1 flex justify-between text-[10px] text-slate-500">
                <span>偏低 · 往琴橋</span>
                <span className="text-emerald-400">準</span>
                <span>偏高 · 往琴頭</span>
              </div>
            </div>

            {/* Group mode extra: Harmonic Drone + 4-voice stacking order */}
            {mode === 'ensemble' && (
              <div className="mt-3 rounded-xl border border-slate-800 bg-[#0b0f18] p-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-cyan-300">團體和弦疊音順序</span>
                  <select
                    value={droneRoot}
                    onChange={(e) => setDroneRoot(e.target.value)}
                    className="rounded bg-slate-800 px-1.5 py-0.5 font-mono-num text-xs text-cyan-200 outline-none"
                  >
                    {NOTE_NAMES.map((n) => (
                      <option key={n} value={n} className="bg-slate-900">
                        {n} 調持續音
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-wrap gap-1 text-[10px] text-slate-300">
                  {STACK_GUIDE.map((s) => (
                    <span key={s} className="rounded bg-slate-800/90 px-1.5 py-0.5">
                      {s}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="mt-4 flex gap-2">
            <button
              onClick={toggleTuner}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl py-3 text-xs font-bold cursor-pointer ${
                tunerOn
                  ? 'bg-violet-400 text-slate-950 hover:bg-violet-300'
                  : 'bg-slate-800 text-slate-100 hover:bg-slate-700'
              }`}
            >
              {tunerOn ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              <span>{tunerOn ? '關閉測音' : '開啟定格測音'}</span>
            </button>
            {mode === 'ensemble' && (
              <button
                onClick={toggleDrone}
                className={`flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-3 text-xs font-bold cursor-pointer ${
                  droneOn
                    ? 'bg-cyan-400 text-slate-950 hover:bg-cyan-300'
                    : 'border border-cyan-500/40 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25'
                }`}
              >
                <AudioWaveform className="h-4 w-4" />
                <span>{droneOn ? '關持續音' : `${droneRoot} 持續音`}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {micError && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {micError}
        </div>
      )}

      {/* Same-Page PK Verification Card */}
      <div className="rounded-2xl border border-slate-800 bg-[#111622] p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="flex items-center gap-2 text-base font-bold text-white">
              <Trophy className="h-5 w-5 text-amber-400" />
              練完了嗎？再錄一次 PK
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              關節拍器再拉一遍「{rangeLabel}」，立即對比練習前後。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {!isRecording ? (
              <>
                <button
                  onClick={startVerifyRecord}
                  disabled={isGrading}
                  className="flex items-center gap-2 rounded-2xl bg-rose-500 px-6 py-3 text-sm font-bold text-white shadow-lg shadow-rose-500/25 hover:bg-rose-400 disabled:opacity-50 cursor-pointer"
                >
                  {isGrading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>比對中...</span>
                    </>
                  ) : (
                    <>
                      <Mic className="h-4 w-4" />
                      <span>再錄一次 PK</span>
                    </>
                  )}
                </button>
                <label className="flex items-center gap-1.5 rounded-2xl border border-slate-700 bg-slate-800 px-4 py-3 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer">
                  <Upload className="h-4 w-4 text-amber-400" />
                  <span>上傳新版</span>
                  <input
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) gradeNewBlob(f);
                      e.target.value = '';
                    }}
                  />
                </label>
              </>
            ) : (
              <button
                onClick={stopVerifyRecord}
                className="flex items-center gap-2 rounded-2xl bg-rose-600 px-6 py-3 text-sm font-bold text-white animate-pulse cursor-pointer"
              >
                <Square className="h-4 w-4 fill-current" />
                <span className="font-mono-num">停止並看 PK（{formatTime(recSec)}）</span>
              </button>
            )}
          </div>
        </div>

        {verification && (
          <div
            className={`mt-4 rounded-2xl border p-4 ${
              verification.passed
                ? 'border-emerald-500/45 bg-emerald-500/10'
                : 'border-amber-500/40 bg-amber-500/10'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-bold text-white">
                    {verification.passed ? '✅ 過關！有明顯改善' : '繼續微調再試一次'}
                  </span>
                  <span
                    className={`inline-flex items-center gap-0.5 rounded-full px-2.5 py-0.5 font-mono-num text-xs font-bold ${
                      verification.deltaScore >= 0
                        ? 'bg-emerald-500/25 text-emerald-200'
                        : 'bg-amber-500/25 text-amber-200'
                    }`}
                  >
                    {verification.deltaScore > 0 && <ArrowUpRight className="h-3.5 w-3.5" />}
                    {verification.beforeScore} → {verification.afterScore} 分
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-200">{verification.summary}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => playAB('before')}
                  className="flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-bold text-slate-200 hover:bg-slate-700 cursor-pointer"
                >
                  <Volume2 className="h-3.5 w-3.5" />
                  <span>{playingSlot === 'before' ? '停止' : '🔊 聽練習前'}</span>
                </button>
                <button
                  onClick={() => playAB('after')}
                  className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 cursor-pointer"
                >
                  <Volume2 className="h-3.5 w-3.5" />
                  <span>{playingSlot === 'after' ? '停止' : '🔊 聽練習後'}</span>
                </button>
                <button
                  onClick={onBack}
                  className="rounded-xl bg-amber-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-amber-400 cursor-pointer"
                >
                  回整首練下一段 →
                </button>
              </div>
            </div>

            {/* 3-Tab Visual Before/After Comparison: [音準對比] [節奏對比] [波形對比] */}
            {afterAnalysis && (
              <BeforeAfterComparePanel
                mode={mode}
                defaultCategory={mission.category}
                targetBpm={metroBpm}
                beforeStart={mission.start}
                beforeEnd={mission.end}
                beforeAudioBuffer={audioBuffer}
                beforeAnalysis={beforeAnalysis}
                afterAudioBuffer={afterAudioBuffer}
                afterAnalysis={afterAnalysis}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
};
