import React, { useEffect, useRef, useState } from 'react';
import WaveSurfer from 'wavesurfer.js';
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.esm.js';
import {
  ArrowRight,
  CheckCircle2,
  Crosshair,
  FileMusic,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Volume2,
} from 'lucide-react';
import {
  AnalysisResult,
  IssueCategory,
  MeasureAlignment,
  ParsedScore,
  PracticeMission,
} from '../types/analysis';
import { formatTime } from '../audio/intonation';
import { ScoreSheet } from './ScoreSheet';
import { VisualPitchRhythmPanel } from './VisualPitchRhythmPanel';
import { clearTransport, publishTransport } from './StickyTransportBar';

interface OverviewScreenProps {
  audioUrl: string;
  takeName: string;
  analysis: AnalysisResult;
  parsedScore: ParsedScore | null;
  measureAlignments: MeasureAlignment[];
  selectedPartIndex: number | 'all';
  completedMissionIds: string[];
  onSelectPart: (idx: number | 'all') => void;
  onCalibrateMeasure: (measureNumber: number, currentAudioTime: number) => void;
  onStartPassage: (mission: PracticeMission) => void;
  onRequestScoreUpload: () => void;
  onLoadHaydnScore: () => void;
}

const CAT_BADGE: Record<IssueCategory, { label: string; style: string }> = {
  tempo: { label: '節奏速度', style: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
  intonation: { label: '音準和聲', style: 'bg-violet-500/15 text-violet-300 border-violet-500/40' },
  articulation: { label: '起音顆粒', style: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  dynamics: { label: '強弱層次', style: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40' },
};

export const OverviewScreen: React.FC<OverviewScreenProps> = ({
  audioUrl,
  takeName,
  analysis,
  parsedScore,
  measureAlignments,
  selectedPartIndex,
  completedMissionIds,
  onSelectPart,
  onCalibrateMeasure,
  onStartPassage,
  onRequestScoreUpload,
  onLoadHaydnScore,
}) => {
  const waveContainerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const wsReadyRef = useRef<boolean>(false);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  // Start null so the sheet music opens cleanly on Page 1 (m.1-32) instead of jumping mid-piece on cold load!
  const [selectedMissionId, setSelectedMissionId] = useState<string | null>(null);
  const [calibrateMode, setCalibrateMode] = useState(false);
  const [calibrateToast, setCalibrateToast] = useState<string | null>(null);

  const missionsRef = useRef(analysis.missions);
  missionsRef.current = analysis.missions;

  const hasScore = Boolean(parsedScore);

  // Decoupled player lifecycle: ONLY recreates when audioUrl or hasScore changes (NEVER on calibration or mission completion!)
  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    wsReadyRef.current = false;

    if (hasScore) {
      const audio = new Audio(audioUrl);
      audioElRef.current = audio;
      let timerId: number | null = null;

      // Clean 120ms (~8fps) throttle instead of 60fps React re-render storm
      audio.onplay = () => {
        setIsPlaying(true);
        if (timerId !== null) clearInterval(timerId);
        timerId = window.setInterval(() => {
          setCurrentTime(audio.currentTime);
        }, 120);
      };
      audio.onpause = () => {
        setIsPlaying(false);
        if (timerId !== null) {
          clearInterval(timerId);
          timerId = null;
        }
        setCurrentTime(audio.currentTime);
      };
      audio.onended = () => {
        setIsPlaying(false);
        if (timerId !== null) {
          clearInterval(timerId);
          timerId = null;
        }
      };

      return () => {
        if (timerId !== null) clearInterval(timerId);
        audio.pause();
        audio.src = '';
        audioElRef.current = null;
      };
    }

    if (!waveContainerRef.current) return;
    const regions = RegionsPlugin.create();
    const ws = WaveSurfer.create({
      container: waveContainerRef.current,
      url: audioUrl,
      height: 112,
      waveColor: '#475569',
      progressColor: '#f59e0b',
      cursorColor: '#fbbf24',
      cursorWidth: 2,
      barWidth: 2,
      barGap: 1,
      barRadius: 2,
      normalize: true,
      plugins: [regions],
    });
    wsRef.current = ws;

    let lastUiUpdate = 0;
    ws.on('ready', () => {
      wsReadyRef.current = true;
      missionsRef.current.forEach((m, idx) => {
        regions.addRegion({
          id: m.id,
          start: m.start,
          end: m.end,
          color: 'rgba(245, 158, 11, 0.22)',
          content: `★ 段落 ${idx + 1}`,
          drag: false,
          resize: false,
        });
      });
    });
    ws.on('play', () => setIsPlaying(true));
    ws.on('pause', () => setIsPlaying(false));
    ws.on('finish', () => setIsPlaying(false));
    ws.on('timeupdate', (t) => {
      const now = performance.now();
      if (now - lastUiUpdate >= 120) {
        lastUiUpdate = now;
        setCurrentTime(t);
      }
    });

    regions.on('region-clicked', (region, e) => {
      e.stopPropagation();
      setSelectedMissionId(region.id);
      ws.setTime(region.start);
      ws.play().catch(() => setIsPlaying(false));
    });

    return () => {
      wsReadyRef.current = false;
      ws.destroy();
      wsRef.current = null;
    };
  }, [audioUrl, hasScore]);

  const togglePlay = () => {
    if (parsedScore && audioElRef.current) {
      if (audioElRef.current.paused) {
        audioElRef.current.play().catch(() => setIsPlaying(false));
      } else {
        audioElRef.current.pause();
      }
    } else if (wsRef.current && wsReadyRef.current) {
      wsRef.current.playPause().catch(() => setIsPlaying(false));
    }
  };

  const seekTo = React.useCallback(
    (sec: number, autoPlay = false) => {
      const target = Math.max(0, Math.min(analysis.metrics.duration, sec));
      setCurrentTime(target);
      if (parsedScore && audioElRef.current) {
        try {
          audioElRef.current.currentTime = target;
        } catch {
          // ignore if metadata not yet loaded
        }
        if (autoPlay) {
          audioElRef.current.play().catch(() => setIsPlaying(false));
        }
      } else if (wsRef.current && wsReadyRef.current) {
        wsRef.current.setTime(target);
        if (autoPlay) {
          wsRef.current.play().catch(() => setIsPlaying(false));
        }
      }
    },
    [analysis.metrics.duration, parsedScore]
  );

  const handleMeasureClick = (measureNumber: number, alignedTime: number) => {
    if (calibrateMode) {
      onCalibrateMeasure(measureNumber, currentTime);
      setCalibrateMode(false);
      setCalibrateToast(`已將 ${formatTime(currentTime)} 對齊至第 ${measureNumber} 小節`);
      setTimeout(() => setCalibrateToast(null), 3200);
      return;
    }
    seekTo(alignedTime, true);
  };

  const currentMeasure =
    measureAlignments.find((a) => currentTime >= a.startTime && currentTime <= a.endTime)
      ?.measureNumber ?? null;

  // Keep always-visible top sticky Play/Pause bar synchronized with whole-piece player
  const transportHandlersRef = useRef({ togglePlay, seekTo });
  transportHandlersRef.current = { togglePlay, seekTo };

  useEffect(() => {
    publishTransport({
      visible: true,
      label: `整首播放 · ${takeName}`,
      isPlaying,
      currentTime,
      startTime: 0,
      endTime: analysis.metrics.duration,
      currentMeasure,
      canSeek: true,
      onTogglePlay: () => transportHandlersRef.current.togglePlay(),
      onRestart: () => transportHandlersRef.current.seekTo(0, false),
      onSeek: (sec) => transportHandlersRef.current.seekTo(sec, false),
    });
  }, [takeName, isPlaying, currentTime, analysis.metrics.duration, currentMeasure]);

  useEffect(() => {
    return () => clearTransport();
  }, []);

  const doneCount = analysis.missions.filter((m) => completedMissionIds.includes(m.id)).length;

  return (
    <div className="space-y-5">
      {/* Compact Score Summary */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="rounded-2xl border border-amber-500/30 bg-gradient-to-br from-amber-500/15 to-[#121826] p-4">
          <div className="flex items-center justify-between text-xs text-amber-300">
            <span className="font-semibold">整首狀態</span>
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="font-mono-num text-3xl font-bold text-white">
              {analysis.metrics.overallScore}
            </span>
            <span className="text-xs text-slate-400">/ 100</span>
          </div>
          <div className="mt-1 font-mono-num text-[11px] text-slate-400">
            {analysis.metrics.estimatedKey} · {Math.round(analysis.metrics.medianBpm)} BPM
          </div>
        </div>

        {(analysis.mode === 'ensemble'
          ? [
              { label: '強弱表情', score: analysis.metrics.scores.dynamics, bar: 'bg-cyan-400', txt: 'text-cyan-300' },
              { label: '大拍節奏', score: analysis.metrics.scores.tempo, bar: 'bg-amber-400', txt: 'text-amber-300' },
              { label: '和聲乾淨度', score: analysis.metrics.scores.intonation, bar: 'bg-violet-400', txt: 'text-violet-300' },
            ]
          : [
              { label: '音準精準度', score: analysis.metrics.scores.intonation, bar: 'bg-violet-400', txt: 'text-violet-300' },
              { label: '大拍節奏', score: analysis.metrics.scores.tempo, bar: 'bg-amber-400', txt: 'text-amber-300' },
              { label: '強弱表情', score: analysis.metrics.scores.dynamics, bar: 'bg-cyan-400', txt: 'text-cyan-300' },
            ]
        ).map((item) => (
          <div
            key={item.label}
            className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-[#111622] p-4"
          >
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-300">{item.label}</span>
              <span className={`font-mono-num text-lg font-bold ${item.txt}`}>{item.score}</span>
            </div>
            <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div className={`h-full rounded-full ${item.bar}`} style={{ width: `${item.score}%` }} />
            </div>
          </div>
        ))}
      </div>

      {/* Main Split: Sheet Music (Left 7 cols) + Top 3 Practice Passages (Right 5 cols) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-3 lg:col-span-7">
          <div className="rounded-2xl border border-slate-800 bg-[#111622] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <button
                  onClick={togglePlay}
                  className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-500 text-slate-950 shadow-lg shadow-amber-500/20 hover:bg-amber-400 cursor-pointer"
                >
                  {isPlaying ? <Pause className="h-5 w-5" /> : <Play className="ml-0.5 h-5 w-5 fill-current" />}
                </button>
                <button
                  onClick={() => seekTo(0, false)}
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700 cursor-pointer"
                  title="回到開頭"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
                <div>
                  <div className="text-sm font-bold text-slate-100">{takeName}</div>
                  <div className="font-mono-num text-xs text-slate-400">
                    <span className="text-amber-300">{formatTime(currentTime)}</span> /{' '}
                    {formatTime(analysis.metrics.duration)}
                    {currentMeasure !== null && (
                      <span className="ml-2 rounded bg-amber-500/20 px-1.5 py-0.5 font-semibold text-amber-200">
                        第 {currentMeasure} 小節
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {parsedScore ? (
                  <button
                    onClick={() => setCalibrateMode((v) => !v)}
                    className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                      calibrateMode
                        ? 'border-cyan-400 bg-cyan-500/20 text-cyan-100 animate-pulse'
                        : 'border-slate-700 bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                    }`}
                    title="若反覆處游標略有偏差，點一下再點譜上目前聽到的那一小節即可對齊"
                  >
                    <Crosshair className="h-3.5 w-3.5" />
                    <span>{calibrateMode ? '請點目前小節' : '點小節對齊'}</span>
                  </button>
                ) : (
                  <>
                    <button
                      onClick={onLoadHaydnScore}
                      className="flex items-center gap-1.5 rounded-xl border border-amber-400/50 bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/30 cursor-pointer"
                    >
                      <FileMusic className="h-3.5 w-3.5" />
                      <span>載入海頓「鳥」樂譜</span>
                    </button>
                    <button
                      onClick={onRequestScoreUpload}
                      className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
                    >
                      上傳樂譜
                    </button>
                  </>
                )}
              </div>
            </div>

            {parsedScore && (
              <div className="mb-3">
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, analysis.metrics.duration)}
                  step={0.1}
                  value={currentTime}
                  onChange={(e) => seekTo(Number(e.target.value), false)}
                  className="w-full"
                />
              </div>
            )}

            {calibrateToast && (
              <div className="mb-3 rounded-xl border border-cyan-400/40 bg-cyan-500/15 px-3 py-2 text-xs font-semibold text-cyan-200">
                🎯 {calibrateToast}
              </div>
            )}

            {/* Big Publication-Grade Five-Line Sheet Music */}
            {parsedScore ? (
              <ScoreSheet
                scoreXml={parsedScore.rawXml}
                totalMeasures={parsedScore.totalMeasures}
                partNames={parsedScore.partNames}
                selectedPartIndex={selectedPartIndex}
                onSelectPart={onSelectPart}
                measureAlignments={measureAlignments}
                missions={analysis.missions}
                completedMissionIds={completedMissionIds}
                currentTime={currentTime}
                isPlaying={isPlaying}
                selectedMissionId={selectedMissionId}
                onMeasureClick={handleMeasureClick}
              />
            ) : (
              <div className="space-y-3">
                <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#0b0f18] p-3">
                  <div ref={waveContainerRef} className="w-full" />
                </div>
                <p className="text-center text-xs text-slate-400">
                  點右側段落開始練習；上傳 MusicXML 可同步五線譜。
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Right: Top 3 Short Practice Passages (4–8 measures each) */}
        <div className="space-y-3 lg:col-span-5">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-sm font-bold text-slate-100">
              今日重點段落（{analysis.missions.length}）
            </h3>
            <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-mono-num text-xs font-semibold text-emerald-300">
              已改好 {doneCount} / {analysis.missions.length}
            </span>
          </div>

          <div className="space-y-3">
            {analysis.missions.map((mission, idx) => {
              const badge = CAT_BADGE[mission.category];
              const isDone = completedMissionIds.includes(mission.id);
              const isSelected = selectedMissionId === mission.id;
              const rangeLabel =
                mission.startMeasure !== null && mission.endMeasure !== null
                  ? `第 ${mission.startMeasure}–${mission.endMeasure} 小節`
                  : `${formatTime(mission.start)}–${formatTime(mission.end)}`;

              return (
                <div
                  key={mission.id}
                  onClick={() => setSelectedMissionId(mission.id)}
                  className={`rounded-2xl border p-4 transition cursor-pointer ${
                    isDone
                      ? 'border-emerald-500/45 bg-emerald-500/8'
                      : isSelected
                      ? 'border-amber-400/60 bg-[#161d2e] shadow-lg shadow-amber-950/20'
                      : 'border-slate-800 bg-[#111622] hover:border-slate-700'
                  }`}
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded-lg bg-amber-500/20 px-2.5 py-1 text-xs font-bold text-amber-300">
                        {rangeLabel}
                      </span>
                      <span className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${badge.style}`}>
                        {badge.label}
                      </span>
                    </div>
                    {isDone ? (
                      <span className="flex items-center gap-1 text-xs font-bold text-emerald-400">
                        <CheckCircle2 className="h-4 w-4" /> 已改好
                      </span>
                    ) : (
                      <span className="font-mono-num text-[11px] text-slate-400">段落 #{idx + 1}</span>
                    )}
                  </div>

                  <h4 className="text-base font-bold text-white">{mission.title}</h4>
                  <p className="mt-1 text-xs leading-relaxed text-slate-300">{mission.reason}</p>

                  <div className="mt-2.5 rounded-xl border border-slate-800 bg-[#0c111b] px-3 py-2.5 text-xs leading-relaxed text-amber-200/95">
                    💡 {mission.practiceTip}
                  </div>

                  <div className="mt-3.5 flex items-center gap-2">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedMissionId(mission.id);
                        seekTo(mission.start, true);
                      }}
                      className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800/80 px-3.5 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
                    >
                      <Volume2 className="h-4 w-4" />
                      試聽
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onStartPassage(mission);
                      }}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2.5 text-xs font-bold text-slate-950 shadow-md shadow-amber-500/20 hover:bg-amber-400 cursor-pointer"
                    >
                      <Play className="h-4 w-4 fill-current" />
                      <span>{isDone ? '再練一次這段' : '練習這段'}</span>
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Full-Piece Interactive Visual Comparator (Ensemble: Dynamics × Macro-Beat | Solo: Pitch × Macro-Beat) */}
      <VisualPitchRhythmPanel
        analysis={analysis}
        measureAlignments={measureAlignments}
        missions={analysis.missions}
        selectedMissionId={selectedMissionId}
        windowStart={0}
        windowEnd={analysis.metrics.duration}
        currentTime={currentTime}
        isPlaying={isPlaying}
        title={analysis.mode === 'ensemble' ? '整首強弱表情 × 大拍節奏' : '整首頻率音準 × 大拍節奏'}
        subtitle={
          analysis.mode === 'ensemble'
            ? '看樂句強弱起伏與大拍趕拖，點問題處直接跳播'
            : '滑過看數值，點偏差處直接跳播'
        }
        onSeek={seekTo}
      />
    </div>
  );
};
