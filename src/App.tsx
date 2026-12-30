import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  AudioLines,
  FileMusic,
  FolderOpen,
  History,
  Loader2,
  Mic,
  Play,
  Printer,
  Settings,
  Square,
  Trash2,
  Upload,
  User,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import {
  AnalysisMode,
  MeasureAlignment,
  ParsedScore,
  PracticeMission,
  ReferenceA4,
  SavedTake,
  Temperament,
} from './types/analysis';
import { analyzeAudioBuffer } from './audio/analyzer';
import { ConservatoryAudioRig } from './audio/droneMetronome';
import { abortRecorder, createCrossBrowserRecorder } from './audio/mediaRecorder';
import { parseMusicXml, readMusicXmlFile } from './score/musicXmlParser';
import { recalibrateAlignmentsAtMeasure } from './score/dtwAlignment';
import { formatTime } from './audio/intonation';
import {
  deleteTake,
  getTakeById,
  getTakeSummaries,
  saveTake,
  type TakeSummary,
  updateTake,
} from './storage/takeStore';
import { OverviewScreen } from './components/OverviewScreen';
import { PassagePracticeScreen } from './components/PassagePracticeScreen';
import { ScoreSheet } from './components/ScoreSheet';
import { StickyTransportBar } from './components/StickyTransportBar';

const SAMPLE_TAKE_ID = 'builtin-sample-haydn-v9';
const SAMPLE_AUDIO_PATH = 'samples/Haydn_Op33_No3_Mvt4_Sample.mp3';
const SAMPLE_SCORE_FILE = 'Haydn_Op33_No3_Mvt4_TheBird.musicxml';
const SAMPLE_TITLE = '範例：海頓《鳥》第四樂章';

export function App() {
  const [mode, setMode] = useState<AnalysisMode>('ensemble');
  const [referenceA4, setReferenceA4] = useState<ReferenceA4>(442);
  const [temperament, setTemperament] = useState<Temperament>('just');

  // Lightweight summaries only (never keep past recording Blobs in RAM!)
  const [takeSummaries, setTakeSummaries] = useState<TakeSummary[]>([]);
  const [activeTake, setActiveTake] = useState<SavedTake | null>(null);
  const [activeAudioUrl, setActiveAudioUrl] = useState<string | null>(null);
  const [activeAudioBuffer, setActiveAudioBuffer] = useState<AudioBuffer | null>(null);

  const [parsedScore, setParsedScore] = useState<ParsedScore | null>(null);
  const [scoreName, setScoreName] = useState<string | null>(null);
  const [haydnVariant, setHaydnVariant] = useState<'repeats' | 'standard'>('repeats');
  const [selectedPartIndex, setSelectedPartIndex] = useState<number | 'all'>(0);
  const [measureAlignments, setMeasureAlignments] = useState<MeasureAlignment[]>([]);

  // 2-Screen Flow: null = Screen 1 (整首體檢), PracticeMission = Screen 2 (練習段落 + PK)
  const [activeMission, setActiveMission] = useState<PracticeMission | null>(null);

  // Single-source-of-truth Blob URL ref & async sequence guard (prevents premature revoke & races)
  const activeUrlRef = useRef<string | null>(null);
  const loadSeqRef = useRef<number>(0);

  // Header 1-click A4 reference tuning tone
  const tunerRigRef = useRef<ConservatoryAudioRig | null>(null);
  const [a4ToneOn, setA4ToneOn] = useState(false);

  // Silent breath-cue full-piece recorder
  const [isRecordingMain, setIsRecordingMain] = useState(false);
  const [mainRecSec, setMainRecSec] = useState(0);
  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const mainRecStreamRef = useRef<MediaStream | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recTimerRef = useRef<number | null>(null);

  // Subtle top drawers
  const [showSettings, setShowSettings] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [progressPct, setProgressPct] = useState(0);
  const [progressStage, setProgressStage] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const scoreInputRef = useRef<HTMLInputElement | null>(null);

  const replaceAudioUrl = (blob: Blob | null): string | null => {
    const prev = activeUrlRef.current;
    const next = blob ? URL.createObjectURL(blob) : null;
    activeUrlRef.current = next;
    setActiveAudioUrl(next);
    if (prev) {
      // Delay revoking previous URL slightly so unmounting audio elements don't throw mid-teardown
      window.setTimeout(() => URL.revokeObjectURL(prev), 1500);
    }
    return next;
  };

  // Startup: load lightweight summaries & auto-open resident sample (Haydn recording + score) once
  useEffect(() => {
    let cancelled = false;
    const rig = new ConservatoryAudioRig();
    tunerRigRef.current = rig;

    getTakeSummaries()
      .then((list) => {
        if (!cancelled) setTakeSummaries(list);
      })
      .catch((err) => console.error('IndexedDB load error:', err));

    void loadBuiltInSample(() => cancelled);

    return () => {
      cancelled = true;
      rig.dispose();
      if (recTimerRef.current) clearInterval(recTimerRef.current);
      abortRecorder(mediaRecRef.current, mainRecStreamRef.current);
      mediaRecRef.current = null;
      mainRecStreamRef.current = null;
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (a4ToneOn) {
      tunerRigRef.current?.updateDrone({
        root: 'A',
        octave: 4,
        referenceA4,
        includeFifth: false,
        volume: 0.65,
      });
    }
  }, [a4ToneOn, referenceA4]);

  const toggleHeaderA4 = async () => {
    if (!tunerRigRef.current) return;
    if (a4ToneOn) {
      tunerRigRef.current.stopDrone();
      setA4ToneOn(false);
    } else {
      await tunerRigRef.current.startDrone({
        root: 'A',
        octave: 4,
        referenceA4,
        includeFifth: false,
        volume: 0.65,
      });
      setA4ToneOn(true);
    }
  };

  const decodeBlob = async (blob: Blob): Promise<AudioBuffer> => {
    const ctx = new AudioContext();
    try {
      return await ctx.decodeAudioData((await blob.arrayBuffer()).slice(0));
    } finally {
      await ctx.close();
    }
  };

  const refreshSummaries = async () => {
    try {
      const list = await getTakeSummaries();
      setTakeSummaries(list);
    } catch {
      // ignore
    }
  };

  const activateTakeById = async (id: string) => {
    const seq = ++loadSeqRef.current;
    setErrorMsg(null);
    setIsAnalyzing(true);
    setProgressPct(35);
    setProgressStage('正在載入已保存的練習錄音...');

    try {
      const take = await getTakeById(id);
      if (!take || seq !== loadSeqRef.current) return;

      const buf = await decodeBlob(take.audioBlob);
      if (seq !== loadSeqRef.current) return;

      setActiveTake(take);
      setActiveMission(null);
      setMode(take.mode);
      setReferenceA4(take.analysis.referenceA4);
      setTemperament(take.analysis.temperament);
      setMeasureAlignments(take.analysis.measureAlignments ?? []);
      setActiveAudioBuffer(buf);
      replaceAudioUrl(take.audioBlob);

      if (take.scoreXml) {
        try {
          setParsedScore(parseMusicXml(take.scoreXml));
          setScoreName(take.scoreName ?? '已載入樂譜');
        } catch {
          setParsedScore(null);
        }
      } else {
        setParsedScore(null);
        setScoreName(null);
      }
    } catch (err) {
      console.error(err);
      setErrorMsg('讀取歷史錄音失敗，請重新上傳音檔。');
    } finally {
      if (seq === loadSeqRef.current) {
        setIsAnalyzing(false);
      }
    }
  };

  const loadBuiltInSample = async (isCancelled?: () => boolean) => {
    const seq = ++loadSeqRef.current;
    const aborted = () => Boolean(isCancelled?.()) || seq !== loadSeqRef.current;

    setErrorMsg(null);
    setIsAnalyzing(true);
    setProgressPct(12);
    setProgressStage('載入常駐範例（海頓《鳥》錄音＋樂譜）...');

    try {
      // Fast path: reuse cached analysis from IndexedDB if already analyzed once
      const cached = await getTakeById(SAMPLE_TAKE_ID).catch(() => undefined);
      if (aborted()) return;
      if (cached && cached.audioBlob && cached.scoreXml) {
        setProgressPct(55);
        const buf = await decodeBlob(cached.audioBlob);
        if (aborted()) return;
        const parsed = parseMusicXml(cached.scoreXml);
        setActiveTake(cached);
        setActiveMission(null);
        setMode(cached.mode);
        setReferenceA4(cached.analysis.referenceA4);
        setTemperament(cached.analysis.temperament);
        setParsedScore(parsed);
        setScoreName(cached.scoreName ?? SAMPLE_SCORE_FILE);
        setMeasureAlignments(cached.analysis.measureAlignments ?? []);
        setActiveAudioBuffer(buf);
        replaceAudioUrl(cached.audioBlob);
        return;
      }

      // First visit: fetch bundled sample MP3 + MusicXML in parallel
      const [audioResp, scoreResp] = await Promise.all([
        fetch(`${import.meta.env.BASE_URL}${SAMPLE_AUDIO_PATH}`),
        fetch(`${import.meta.env.BASE_URL}scores/${SAMPLE_SCORE_FILE}`),
      ]);
      if (!audioResp.ok || !scoreResp.ok) {
        throw new Error('範例檔案讀取失敗');
      }
      const [blob, xml] = await Promise.all([audioResp.blob(), scoreResp.text()]);
      if (aborted()) return;

      const parsed = parseMusicXml(xml);
      const buf = await decodeBlob(blob);
      if (aborted()) return;

      const analysis = await analyzeAudioBuffer(buf, {
        mode: 'ensemble',
        referenceA4: 442,
        temperament: 'just',
        parsedScore: parsed,
        onProgress: (pct, stage) => {
          if (!aborted()) {
            setProgressPct(pct);
            setProgressStage(stage);
          }
        },
      });
      if (aborted()) return;

      const sampleTake: SavedTake = {
        id: SAMPLE_TAKE_ID,
        name: SAMPLE_TITLE,
        createdAt: Date.now(),
        source: 'demo',
        mode: 'ensemble',
        segmentLabel: '整首錄音',
        audioBlob: blob,
        scoreXml: xml,
        scoreName: SAMPLE_SCORE_FILE,
        analysis,
        completedMissionIds: [],
      };

      await saveTake(sampleTake).catch(() => {});
      await refreshSummaries();
      if (aborted()) return;

      setMode('ensemble');
      setReferenceA4(442);
      setTemperament('just');
      setParsedScore(parsed);
      setScoreName(SAMPLE_SCORE_FILE);
      setActiveTake(sampleTake);
      setActiveAudioBuffer(buf);
      setMeasureAlignments(analysis.measureAlignments);
      setActiveMission(null);
      replaceAudioUrl(blob);
    } catch (err) {
      console.error('Sample load error:', err);
      if (!aborted()) {
        setErrorMsg('常駐範例載入失敗，請直接上傳錄音或重新整理。');
      }
    } finally {
      if (!aborted()) {
        setIsAnalyzing(false);
      }
    }
  };

  const runAnalysisAndSave = async (params: {
    blob: Blob;
    name: string;
    source: SavedTake['source'];
    targetMode?: AnalysisMode;
    scoreObj?: ParsedScore | null;
    scoreLabel?: string | null;
  }) => {
    const seq = ++loadSeqRef.current;
    setErrorMsg(null);
    setIsAnalyzing(true);
    setProgressPct(4);
    setProgressStage('讀取錄音並自動從音樂起點分析...');

    try {
      const buf = await decodeBlob(params.blob);
      if (seq !== loadSeqRef.current) return;

      const useMode = params.targetMode ?? mode;
      const useScore = params.scoreObj !== undefined ? params.scoreObj : parsedScore;
      const useScoreName = params.scoreLabel !== undefined ? params.scoreLabel : scoreName;

      const analysis = await analyzeAudioBuffer(buf, {
        mode: useMode,
        referenceA4,
        temperament,
        parsedScore: useScore,
        onProgress: (pct, stage) => {
          if (seq === loadSeqRef.current) {
            setProgressPct(pct);
            setProgressStage(stage);
          }
        },
      });
      if (seq !== loadSeqRef.current) return;

      const newTake: SavedTake = {
        id: `take-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: params.name,
        createdAt: Date.now(),
        source: params.source,
        mode: useMode,
        segmentLabel: '整首錄音',
        audioBlob: params.blob,
        scoreXml: useScore?.rawXml,
        scoreName: useScoreName ?? undefined,
        analysis,
        completedMissionIds: [],
      };

      await saveTake(newTake);
      await refreshSummaries();

      setActiveTake(newTake);
      setActiveAudioBuffer(buf);
      setMeasureAlignments(analysis.measureAlignments);
      setActiveMission(null);
      replaceAudioUrl(params.blob);
    } catch (err) {
      console.error(err);
      setErrorMsg('音檔解碼失敗，請確認格式為 WAV / MP3 / M4A / OGG / WebM。');
    } finally {
      if (seq === loadSeqRef.current) {
        setIsAnalyzing(false);
      }
    }
  };

  const handleStartMainRecord = async () => {
    setErrorMsg(null);
    if (a4ToneOn) {
      tunerRigRef.current?.stopDrone();
      setA4ToneOn(false);
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      mainRecStreamRef.current = stream;
      const { recorder: mr, mimeType } = createCrossBrowserRecorder(stream);
      recChunksRef.current = [];
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) recChunksRef.current.push(e.data);
      };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (mainRecStreamRef.current === stream) mainRecStreamRef.current = null;
        if (mediaRecRef.current === mr) mediaRecRef.current = null;
        const blob = new Blob(
          recChunksRef.current,
          mimeType ? { type: mimeType } : undefined
        );
        if (blob.size < 1200) {
          setErrorMsg('錄音時間太短，請拉完後再按停止。');
          return;
        }
        const nowStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
        const label = parsedScore
          ? `${parsedScore.title}（${nowStr} 錄音）`
          : `${mode === 'ensemble' ? '團體排練' : '個人練習'} 錄音（${nowStr}）`;
        await runAnalysisAndSave({ blob, name: label, source: 'recording' });
      };

      mediaRecRef.current = mr;
      mr.start(250);
      setIsRecordingMain(true);
      setMainRecSec(0);
      recTimerRef.current = window.setInterval(() => setMainRecSec((s) => s + 1), 1000);
    } catch (err) {
      abortRecorder(mediaRecRef.current, mainRecStreamRef.current);
      mediaRecRef.current = null;
      mainRecStreamRef.current = null;
      setErrorMsg(
        err instanceof Error && err.message.includes('瀏覽器')
          ? err.message
          : '無法開啟麥克風，請允許瀏覽器使用麥克風權限。'
      );
    }
  };

  const handleStopMainRecord = () => {
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    mediaRecRef.current?.stop();
    setIsRecordingMain(false);
  };

  const handleUploadAudio = async (file: File) => {
    // If replacing the built-in sample, clear the sample Haydn score so non-Haydn recordings aren't mis-aligned
    const replacingSample = activeTake?.source === 'demo';
    if (replacingSample) {
      setParsedScore(null);
      setScoreName(null);
    }
    await runAnalysisAndSave({
      blob: file,
      name: file.name.replace(/\.[^.]+$/, ''),
      source: 'upload',
      scoreObj: replacingSample ? null : undefined,
      scoreLabel: replacingSample ? null : undefined,
    });
  };

  const applyScoreToActiveTake = async (xml: string, filename: string, parsed: ParsedScore) => {
    setParsedScore(parsed);
    setScoreName(filename);

    if (activeTake && activeAudioBuffer && !isAnalyzing) {
      const seq = ++loadSeqRef.current;
      setIsAnalyzing(true);
      setProgressPct(15);
      setProgressStage('正在將錄音對齊至五線譜小節...');
      try {
        const analysis = await analyzeAudioBuffer(activeAudioBuffer, {
          mode,
          referenceA4,
          temperament,
          parsedScore: parsed,
          onProgress: (pct, stage) => {
            if (seq === loadSeqRef.current) {
              setProgressPct(pct);
              setProgressStage(stage);
            }
          },
        });
        if (seq !== loadSeqRef.current) return;
        const updated: SavedTake = {
          ...activeTake,
          scoreXml: xml,
          scoreName: filename,
          analysis,
        };
        await updateTake(updated);
        await refreshSummaries();
        setActiveTake(updated);
        setMeasureAlignments(analysis.measureAlignments);
      } finally {
        if (seq === loadSeqRef.current) setIsAnalyzing(false);
      }
    }
  };

  const handleUploadScore = async (file: File) => {
    setErrorMsg(null);
    try {
      const xml = await readMusicXmlFile(file);
      const parsed = parseMusicXml(xml);
      await applyScoreToActiveTake(xml, file.name, parsed);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : '無法解析此樂譜檔，請上傳 MusicXML (.xml / .mxl)。'
      );
    }
  };

  const handleLoadHaydnScore = async (variant: 'repeats' | 'standard' = haydnVariant) => {
    setErrorMsg(null);
    setHaydnVariant(variant);
    const filename =
      variant === 'standard'
        ? 'Haydn_Op33_No3_Mvt4_Standard.musicxml'
        : 'Haydn_Op33_No3_Mvt4_TheBird.musicxml';
    try {
      const resp = await fetch(`${import.meta.env.BASE_URL}scores/${filename}?v=${Date.now()}`);
      if (!resp.ok) throw new Error('無法讀取海頓樂譜檔');
      const xml = await resp.text();
      const parsed = parseMusicXml(xml);
      await applyScoreToActiveTake(xml, filename, parsed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '載入海頓樂譜失敗');
    }
  };

  const handleCalibrateMeasure = async (measureNumber: number, audioTime: number) => {
    if (!activeTake || measureAlignments.length === 0) return;
    const recalibrated = recalibrateAlignmentsAtMeasure(
      measureAlignments,
      measureNumber,
      audioTime,
      activeTake.analysis.metrics.duration
    );
    setMeasureAlignments(recalibrated);

    const updated: SavedTake = {
      ...activeTake,
      analysis: {
        ...activeTake.analysis,
        measureAlignments: recalibrated,
      },
    };
    await updateTake(updated);
    setActiveTake(updated);
  };

  /**
   * Switching mode / A4 / temperament NEVER kicks the student out of Screen 2 (PassagePracticeScreen)!
   * Inside a passage, it updates the live tuner/drone/UI instantaneously.
   * On Screen 1 (overview), it gently re-analyzes only when no analysis is already running.
   */
  const handleSettingsChange = async (
    nextMode: AnalysisMode,
    nextA4: ReferenceA4,
    nextTemp: Temperament
  ) => {
    setMode(nextMode);
    setReferenceA4(nextA4);
    setTemperament(nextTemp);

    if (!activeTake || !activeAudioBuffer || activeMission !== null || isAnalyzing) {
      return;
    }

    const seq = ++loadSeqRef.current;
    setIsAnalyzing(true);
    setProgressPct(15);
    setProgressStage('套用設定重新分析中...');
    try {
      const analysis = await analyzeAudioBuffer(activeAudioBuffer, {
        mode: nextMode,
        referenceA4: nextA4,
        temperament: nextTemp,
        parsedScore,
        onProgress: (pct, stage) => {
          if (seq === loadSeqRef.current) {
            setProgressPct(pct);
            setProgressStage(stage);
          }
        },
      });
      if (seq !== loadSeqRef.current) return;
      const updated: SavedTake = {
        ...activeTake,
        mode: nextMode,
        analysis,
      };
      await updateTake(updated);
      await refreshSummaries();
      setActiveTake(updated);
      setMeasureAlignments(analysis.measureAlignments);
    } finally {
      if (seq === loadSeqRef.current) setIsAnalyzing(false);
    }
  };

  const handleMarkCompleted = async (missionId: string) => {
    if (!activeTake || activeTake.completedMissionIds.includes(missionId)) return;
    const updated: SavedTake = {
      ...activeTake,
      completedMissionIds: [...activeTake.completedMissionIds, missionId],
    };
    await updateTake(updated);
    setActiveTake(updated);
  };

  const handleDeleteTake = async (id: string) => {
    await deleteTake(id);
    await refreshSummaries();
    if (activeTake?.id === id) {
      setActiveTake(null);
      setActiveAudioBuffer(null);
      setMeasureAlignments([]);
      setActiveMission(null);
      replaceAudioUrl(null);
    }
  };

  const handleReturnHome = () => {
    loadSeqRef.current++;
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    if (isRecordingMain) {
      abortRecorder(mediaRecRef.current, mainRecStreamRef.current);
      mediaRecRef.current = null;
      mainRecStreamRef.current = null;
      setIsRecordingMain(false);
    }
    setActiveTake(null);
    setActiveAudioBuffer(null);
    setMeasureAlignments([]);
    setActiveMission(null);
    replaceAudioUrl(null);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    for (const file of files) {
      if (/\.(xml|musicxml|mxl)$/i.test(file.name)) {
        handleUploadScore(file);
      } else if (file.type.startsWith('audio/') || /\.(wav|mp3|m4a|ogg|webm|flac)$/i.test(file.name)) {
        handleUploadAudio(file);
      }
    }
  };

  const latestSummary = takeSummaries.find((t) => t.source !== 'demo') ?? takeSummaries[0] ?? null;

  return (
    <div
      className="min-h-screen bg-[#0b0e14] text-slate-100"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-sm pointer-events-none">
          <div className="rounded-3xl border-2 border-dashed border-amber-400 bg-amber-500/10 px-12 py-10 text-center">
            <Upload className="mx-auto h-12 w-12 text-amber-400" />
            <p className="mt-3 text-lg font-bold text-amber-200">
              放開載入錄音或樂譜
            </p>
          </div>
        </div>
      )}

      <input
        ref={audioInputRef}
        type="file"
        accept="audio/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleUploadAudio(f);
          e.target.value = '';
        }}
      />
      <input
        ref={scoreInputRef}
        type="file"
        accept=".xml,.musicxml,.mxl"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleUploadScore(f);
          e.target.value = '';
        }}
      />

      {/* Top Navigation Bar (scrolls naturally so only the slim Play/Pause bar stays pinned!) */}
      <header className="border-b border-slate-800/90 bg-[#0d111a] no-print">
        <div className="mx-auto flex max-w-[1380px] flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-6">
          {/* Non-destructive brand header (never wipes active song on accidental tap!) */}
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-amber-400 to-amber-600 text-slate-950 shadow-md shadow-amber-500/20">
              <AudioLines className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold leading-tight text-white">StringLab 練琴室</h1>
                <span className="rounded-md border border-cyan-400/40 bg-cyan-500/15 px-1.5 py-0.5 font-mono-num text-[10px] font-bold text-cyan-300">
                  Visualizer
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                {mode === 'ensemble' ? '強弱表情 × 大拍節奏' : '頻率音準 × 大拍節奏'}
              </p>
            </div>
            <a
              href={import.meta.env.PROD ? '../' : 'https://orange1402.github.io/stringlab/'}
              className="ml-1 flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:border-slate-500 hover:bg-slate-800 hover:text-white"
              title="切換回原本的標準版網頁"
            >
              <ArrowLeft className="h-3 w-3" />
              <span>標準版</span>
            </a>
          </div>

          {/* Center: Mode Toggle + 1-Click A4=442Hz Reference Tuning */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-xl border border-slate-800 bg-[#090c13] p-1 text-xs">
              <button
                onClick={() => handleSettingsChange('ensemble', referenceA4, temperament)}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition cursor-pointer ${
                  mode === 'ensemble'
                    ? 'bg-amber-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Users className="h-3.5 w-3.5" />
                <span>團體排練</span>
              </button>
              <button
                onClick={() => handleSettingsChange('solo', referenceA4, temperament)}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition cursor-pointer ${
                  mode === 'solo'
                    ? 'bg-amber-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <User className="h-3.5 w-3.5" />
                <span>個人練習</span>
              </button>
            </div>

            <button
              onClick={toggleHeaderA4}
              className={`flex items-center gap-1.5 rounded-xl border px-3 py-2 font-mono-num text-xs font-bold transition cursor-pointer ${
                a4ToneOn
                  ? 'border-cyan-400 bg-cyan-400 text-slate-950 shadow-md shadow-cyan-500/25'
                  : 'border-slate-700 bg-slate-800/80 text-cyan-300 hover:bg-slate-700'
              }`}
              title="播放標準 A 音供調音"
            >
              <Volume2 className={`h-3.5 w-3.5 ${a4ToneOn ? 'animate-pulse' : ''}`} />
              <span>A {referenceA4}</span>
            </button>
          </div>

          {/* Right: Record + Upload Audio + Upload Score + Switch Song + History + Settings */}
          <div className="flex flex-wrap items-center gap-2">
            {!isRecordingMain ? (
              <button
                onClick={handleStartMainRecord}
                disabled={isAnalyzing}
                className="flex items-center gap-1.5 rounded-xl bg-rose-500 px-3.5 py-2 text-xs font-bold text-white shadow-md shadow-rose-500/20 hover:bg-rose-400 disabled:opacity-40 cursor-pointer"
              >
                <Mic className="h-3.5 w-3.5" />
                <span>錄製整首</span>
              </button>
            ) : (
              <button
                onClick={handleStopMainRecord}
                className="flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-2 text-xs font-bold text-white animate-pulse cursor-pointer"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                <span className="font-mono-num">停止並分析 ({formatTime(mainRecSec)})</span>
              </button>
            )}

            <button
              onClick={() => audioInputRef.current?.click()}
              disabled={isAnalyzing}
              className="flex items-center gap-1.5 rounded-xl bg-slate-100 px-3 py-2 text-xs font-bold text-slate-950 hover:bg-white disabled:opacity-40 cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>上傳錄音</span>
            </button>

            <button
              onClick={() => scoreInputRef.current?.click()}
              disabled={isAnalyzing}
              className="flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
            >
              <FileMusic className="h-3.5 w-3.5 text-amber-400" />
              <span>{parsedScore ? '換樂譜' : '上傳樂譜'}</span>
            </button>

            {activeTake && (
              <button
                onClick={handleReturnHome}
                className="flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                title="回首頁切換曲目"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                <span>換曲目</span>
              </button>
            )}

            <button
              onClick={() => {
                setShowHistory((v) => !v);
                setShowSettings(false);
              }}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800 cursor-pointer"
              title="練習紀錄"
            >
              <History className="h-4 w-4" />
            </button>

            <button
              onClick={() => {
                setShowSettings((v) => !v);
                setShowHistory(false);
              }}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800 cursor-pointer"
              title="調音與樂譜設定"
            >
              <Settings className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Settings Popover */}
        {showSettings && (
          <div className="border-t border-slate-800 bg-[#101522] px-4 py-3">
            <div className="mx-auto flex max-w-[1380px] flex-wrap items-center justify-between gap-4 text-xs">
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-400">A4 基準音：</span>
                  {([440, 442, 443] as ReferenceA4[]).map((hz) => (
                    <button
                      key={hz}
                      onClick={() => handleSettingsChange(mode, hz, temperament)}
                      className={`rounded-lg px-2.5 py-1 font-mono-num cursor-pointer ${
                        referenceA4 === hz
                          ? 'border border-amber-400/50 bg-amber-500/25 text-amber-200'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {hz} Hz
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-400">律制：</span>
                  <button
                    onClick={() => handleSettingsChange(mode, referenceA4, 'just')}
                    className={`rounded-lg px-2.5 py-1 cursor-pointer ${
                      temperament === 'just'
                        ? 'border border-violet-400/50 bg-violet-500/25 text-violet-200'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    純律
                  </button>
                  <button
                    onClick={() => handleSettingsChange(mode, referenceA4, 'equal')}
                    className={`rounded-lg px-2.5 py-1 cursor-pointer ${
                      temperament === 'equal'
                        ? 'border border-violet-400/50 bg-violet-500/25 text-violet-200'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    十二平均律
                  </button>
                </div>
                {scoreName?.includes('Haydn_Op33_No3') && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-slate-400">海頓樂譜版本：</span>
                    <button
                      onClick={() => handleLoadHaydnScore('repeats')}
                      className={`rounded-lg px-2.5 py-1 cursor-pointer ${
                        haydnVariant === 'repeats'
                          ? 'bg-amber-500/25 text-amber-200'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      展開反覆 (206)
                    </button>
                    <button
                      onClick={() => handleLoadHaydnScore('standard')}
                      className={`rounded-lg px-2.5 py-1 cursor-pointer ${
                        haydnVariant === 'standard'
                          ? 'bg-amber-500/25 text-amber-200'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      標準單遍 (171)
                    </button>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                {activeTake && (
                  <button
                    onClick={() => window.print()}
                    className="flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-slate-200 hover:bg-slate-700 cursor-pointer"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    列印練習單
                  </button>
                )}
                <button
                  onClick={() => setShowSettings(false)}
                  className="rounded-lg p-1 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Lightweight History Drawer */}
        {showHistory && (
          <div className="border-t border-slate-800 bg-[#101522] px-4 py-3">
            <div className="mx-auto max-w-[1380px]">
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-200">
                  錄音練習紀錄（共 {takeSummaries.length} 筆）
                </span>
                <button
                  onClick={() => setShowHistory(false)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {takeSummaries.length === 0 ? (
                <p className="text-xs text-slate-500">尚無紀錄，錄製或上傳錄音後會自動保存。</p>
              ) : (
                <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                  {takeSummaries.slice(0, 6).map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-[#0b0f18] px-3 py-2 text-xs"
                    >
                      <button
                        onClick={async () => {
                          setShowHistory(false);
                          await activateTakeById(t.id);
                        }}
                        className="flex-1 truncate text-left hover:text-amber-300 cursor-pointer"
                      >
                        <div className="truncate font-semibold text-slate-100">{t.name}</div>
                        <div className="font-mono-num text-[11px] text-slate-400">
                          {t.overallScore} 分 · {t.mode === 'ensemble' ? '團體' : '個人'}
                        </div>
                      </button>
                      <button
                        onClick={() => handleDeleteTake(t.id)}
                        className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </header>

      {/* Only the Slim Play/Pause & Scrubber Bar Stays Pinned at Top */}
      <StickyTransportBar />

      {/* Main Content */}
      <main className="mx-auto max-w-[1380px] px-4 py-5 md:px-6">
        {isRecordingMain && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/50 bg-rose-500/15 px-5 py-4">
            <div className="flex items-center gap-3">
              <span className="h-3 w-3 rounded-full bg-rose-500 animate-ping" />
              <div>
                <div className="text-sm font-bold text-rose-100">
                  收音中 — 看呼吸直接起音
                </div>
                <div className="text-xs text-rose-200/80">
                  開頭雜音會自動跳過，從第一個音開始分析。
                </div>
              </div>
            </div>
            <button
              onClick={handleStopMainRecord}
              className="flex items-center gap-2 rounded-xl bg-rose-500 px-5 py-2.5 text-sm font-bold text-white hover:bg-rose-400 cursor-pointer"
            >
              <Square className="h-4 w-4 fill-current" />
              <span className="font-mono-num">停止並分析（{formatTime(mainRecSec)}）</span>
            </button>
          </div>
        )}

        {isAnalyzing && (
          <div className="mb-5 rounded-2xl border border-amber-500/40 bg-[#131926] p-4">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="flex items-center gap-2 font-semibold text-amber-300">
                <Loader2 className="h-4 w-4 animate-spin" />
                {progressStage}
              </span>
              <span className="font-mono-num text-amber-200">{progressPct}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-amber-400 transition-all duration-150"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="mb-5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}

        {/* Home Screen (Never auto-loads heavy audio on cold start!) */}
        {!activeTake ? (
          <div className="space-y-5">
            {latestSummary && (
              <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-500/35 bg-emerald-500/10 px-5 py-3.5">
                <div>
                  <div className="text-xs font-semibold text-emerald-300">上次的練習紀錄</div>
                  <div className="text-sm font-bold text-white">
                    {latestSummary.name}（{latestSummary.overallScore} 分）
                  </div>
                </div>
                <button
                  onClick={() => activateTakeById(latestSummary.id)}
                  disabled={isAnalyzing}
                  className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-40 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  <span>繼續上次練習</span>
                </button>
              </div>
            )}

            <div className="mx-auto max-w-3xl rounded-3xl border border-slate-800 bg-gradient-to-b from-[#131926] to-[#0e131e] p-8 text-center shadow-2xl">
              <h2 className="text-2xl font-bold text-white">
                錄下整首，找出最該先修的 4–8 小節
              </h2>
              <p className="mx-auto mt-2 max-w-xl text-sm leading-relaxed text-slate-400">
                錄製或上傳整首演奏，自動標出音準與節奏偏差段落，精修後同頁錄音 PK。
              </p>

              <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
                {!isRecordingMain ? (
                  <button
                    onClick={handleStartMainRecord}
                    disabled={isAnalyzing}
                    className="flex items-center gap-2 rounded-2xl bg-rose-500 px-6 py-3.5 text-sm font-bold text-white shadow-lg shadow-rose-500/25 hover:bg-rose-400 disabled:opacity-40 cursor-pointer"
                  >
                    <Mic className="h-5 w-5" />
                    <span>{parsedScore ? '看譜錄製整首' : '現場錄製整首'}</span>
                  </button>
                ) : (
                  <button
                    onClick={handleStopMainRecord}
                    className="flex items-center gap-2 rounded-2xl bg-rose-600 px-6 py-3.5 text-sm font-bold text-white animate-pulse cursor-pointer"
                  >
                    <Square className="h-4 w-4 fill-current" />
                    <span className="font-mono-num">停止並分析（{formatTime(mainRecSec)}）</span>
                  </button>
                )}

                <button
                  onClick={() => audioInputRef.current?.click()}
                  disabled={isAnalyzing}
                  className="flex items-center gap-2 rounded-2xl bg-amber-500 px-6 py-3.5 text-sm font-bold text-slate-950 shadow-lg shadow-amber-500/20 hover:bg-amber-400 disabled:opacity-40 cursor-pointer"
                >
                  <Upload className="h-5 w-5" />
                  <span>上傳錄音檔</span>
                </button>
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-xs">
                <button
                  onClick={() => loadBuiltInSample()}
                  className="flex items-center gap-1.5 rounded-xl border border-amber-400/40 bg-amber-500/15 px-4 py-2 font-semibold text-amber-200 hover:bg-amber-500/25 cursor-pointer"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  <span>開啟常駐範例（海頓《鳥》錄音＋樂譜）</span>
                </button>
                <button
                  onClick={() => scoreInputRef.current?.click()}
                  className="flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800/80 px-4 py-2 font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
                >
                  <FileMusic className="h-4 w-4 text-slate-400" />
                  <span>{parsedScore ? `已載入：${scoreName}` : '上傳樂譜 (.xml/.mxl)'}</span>
                </button>
              </div>

              <div className="mt-8 grid grid-cols-1 gap-3 text-left sm:grid-cols-3">
                {[
                  {
                    step: '1. 找出重點 4–8 小節',
                    desc: '自動跳過開頭雜音，標出 3 個最需修正的音準／節奏段落。',
                  },
                  {
                    step: '2. 視覺圖 × 精修工具',
                    desc: '對照頻率與拍點圖，搭配疊拍重聽、留白節拍器與定格對音。',
                  },
                  {
                    step: '3. 同頁錄音 PK',
                    desc: '重錄後並排試聽，用音準、節奏與波形圖看懂前後進步。',
                  },
                ].map((item) => (
                  <div key={item.step} className="rounded-2xl border border-slate-800 bg-[#0b0f18] p-4">
                    <div className="text-xs font-bold text-amber-300">{item.step}</div>
                    <p className="mt-1 text-xs leading-relaxed text-slate-400">{item.desc}</p>
                  </div>
                ))}
              </div>
            </div>

            {parsedScore && (
              <div className="rounded-2xl border border-slate-800 bg-[#111622] p-4">
                <div className="mb-2 text-xs font-semibold text-amber-300">
                  📄 已載入樂譜：{parsedScore.title}（{parsedScore.totalMeasures} 小節）
                </div>
                <ScoreSheet
                  scoreXml={parsedScore.rawXml}
                  totalMeasures={parsedScore.totalMeasures}
                  partNames={parsedScore.partNames}
                  selectedPartIndex={selectedPartIndex}
                  onSelectPart={setSelectedPartIndex}
                  measureAlignments={[]}
                  missions={[]}
                  completedMissionIds={[]}
                  currentTime={0}
                  isPlaying={false}
                />
              </div>
            )}
          </div>
        ) : activeMission ? (
          <PassagePracticeScreen
            key={activeMission.id}
            mode={mode}
            mission={activeMission}
            audioBuffer={activeAudioBuffer}
            originalAudioUrl={activeAudioUrl ?? ''}
            beforeAnalysis={activeTake.analysis}
            onsets={activeTake.analysis.onsets}
            parsedScore={parsedScore}
            selectedPartIndex={selectedPartIndex}
            measureAlignments={measureAlignments}
            referenceA4={referenceA4}
            temperament={temperament}
            isCompleted={activeTake.completedMissionIds.includes(activeMission.id)}
            onSelectPart={setSelectedPartIndex}
            onBack={() => setActiveMission(null)}
            onMarkCompleted={handleMarkCompleted}
          />
        ) : (
          <div className="space-y-4">
            {activeTake.source === 'demo' && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs">
                <span className="font-semibold text-amber-200">
                  常駐範例：海頓《鳥》第四樂章（錄音＋五線譜）
                </span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => audioInputRef.current?.click()}
                    className="rounded-lg bg-amber-500 px-2.5 py-1 font-bold text-slate-950 hover:bg-amber-400 cursor-pointer"
                  >
                    上傳錄音替換
                  </button>
                  <button
                    onClick={() => scoreInputRef.current?.click()}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 font-semibold text-slate-200 hover:bg-slate-700 cursor-pointer"
                  >
                    換樂譜
                  </button>
                </div>
              </div>
            )}
            <OverviewScreen
              audioUrl={activeAudioUrl ?? ''}
              takeName={activeTake.name}
              analysis={activeTake.analysis}
              parsedScore={parsedScore}
              measureAlignments={measureAlignments}
              selectedPartIndex={selectedPartIndex}
              completedMissionIds={activeTake.completedMissionIds}
              onSelectPart={setSelectedPartIndex}
              onCalibrateMeasure={handleCalibrateMeasure}
              onStartPassage={(m) => setActiveMission(m)}
              onRequestScoreUpload={() => scoreInputRef.current?.click()}
              onLoadHaydnScore={() => handleLoadHaydnScore(haydnVariant)}
            />
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
