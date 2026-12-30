export type AnalysisMode = 'ensemble' | 'solo';
export type Temperament = 'equal' | 'just';
export type ReferenceA4 = 440 | 442 | 443;

export type IssueCategory = 'tempo' | 'articulation' | 'intonation' | 'dynamics';
export type IssueSeverity = 'high' | 'medium' | 'low';

export interface TimePoint {
  time: number;
  value: number;
}

export interface PitchFrame {
  time: number;
  freq: number | null;
  clarity: number;
  noteName: string | null;
  cents: number | null;
  midi: number | null;
}

export interface OnsetEvent {
  time: number;
  strength: number;
  attackSharpness: number;
  ioi: number | null;
}

export interface ChromaFrame {
  time: number;
  chroma: number[]; // length 12
  rmsDb: number;
}

export interface ScoreNote {
  measureNumber: number;
  beatOffset: number; // 0-based beat inside measure
  durationBeats: number;
  midi: number;
  partIndex: number;
  isStaccato: boolean;
}

export interface ScoreMeasure {
  measureNumber: number; // 1-based display number
  index: number; // 0-based sequential index
  startBeat: number;
  endBeat: number;
  beatsPerMeasure: number;
  tempoBpm: number;
  hasRit: boolean;
  hasAccel: boolean;
  isRestBar: boolean;
  localKeyRoot: string;
  localKeyLabel: string;
  dynamicMark: string | null;
  expressionText?: string | null;
  expectedChroma: number[]; // length 12 normalized
  expectedMidis: number[];
  onsetBeats: number[]; // unique written note onset beat offsets inside this measure
  staccatoRatio: number; // 0..1
}

export interface ScoreSection {
  id: string;
  label: string;
  startMeasure: number;
  endMeasure: number;
}

export interface ParsedScore {
  title: string;
  composer: string;
  rawXml: string;
  partNames: string[];
  totalMeasures: number;
  totalBeats: number;
  defaultTempoBpm: number;
  keyFifths?: number;
  keyMode?: 'major' | 'minor';
  measures: ScoreMeasure[];
  sections: ScoreSection[];
  notes: ScoreNote[];
  beatChromas: { beat: number; measureNumber: number; chroma: number[] }[];
}

export interface MeasureAlignment {
  measureNumber: number;
  index: number;
  startTime: number;
  endTime: number;
  actualBpm: number;
  expectedBpm: number;
  tempoDriftPct: number;
  pitchMatchScore: number; // 0..100
  hasRit: boolean;
  hasAccel?: boolean;
  beatsPerMeasure?: number;
  localKeyRoot?: string;
  localKeyLabel?: string;
  dynamicMark?: string | null;
  expressionText?: string | null;
  onsetBeats?: number[];
}

export interface DrillSettings {
  recommendedRate: number;
  targetBpm: number;
  droneKey: string;
  focusMetric: IssueCategory;
}

export interface PracticeMission {
  id: string;
  start: number;
  end: number;
  startMeasure: number | null;
  endMeasure: number | null;
  category: IssueCategory;
  severity: IssueSeverity;
  title: string; // Student-friendly plain title
  reason: string; // Clear, jargon-free explanation
  practiceTip: string;
  drillSteps: string[];
  drillSettings: DrillSettings;
  baselineScore: number; // 0..100 score of this passage before practice
}

export interface DimensionScores {
  tempo: number;
  dynamics: number;
  articulation: number;
  intonation: number;
}

export interface AnalysisMetrics {
  duration: number;
  activeDuration: number;
  medianBpm: number;
  bpmSd: number;
  maxDriftPct: number;
  dynamicRangeDb: number;
  avgRmsDb: number;
  bowSteadinessScore: number;
  ioiEvennessCv: number;
  attackClarityScore: number;
  intonationScore: number;
  avgAbsCents: number | null;
  inTunePct: number | null;
  estimatedKey: string;
  estimatedRoot: string;
  overallScore: number;
  scores: DimensionScores;
}

export interface TrackedMacroBeat {
  time: number; // acoustic beat timestamp (seconds)
  measureNumber: number | null;
  isDownbeat: boolean;
  localBpm: number; // smooth phrase-level macro-beat BPM
  expectedBpm: number; // expected macro-beat BPM (honoring mid-piece tempo changes)
  driftPct: number; // % faster (+) or slower (-) than expected macro-beat BPM
  errMs: number; // (actual IBI - expected beat period) in ms: negative = rushing, positive = dragging
  hasExpr: boolean; // rit. / fermata / accel.
}

export interface MacroBeatTrack {
  unit: 'quarter' | 'measure';
  medianBpm: number;
  steadyPct: number; // % of non-expressive macro-beats within steady tolerance
  avgErrMs: number;
  beats: TrackedMacroBeat[];
  bpmSeries: TimePoint[];
  driftPctSeries: TimePoint[];
}

export interface AnalysisResult {
  mode: AnalysisMode;
  referenceA4: ReferenceA4;
  temperament: Temperament;
  metrics: AnalysisMetrics;
  bpmSeries: TimePoint[];
  driftPctSeries: TimePoint[];
  rmsDbSeries: TimePoint[];
  attackSeries: TimePoint[];
  harmonicStabilitySeries: TimePoint[];
  pitchSeries: PitchFrame[];
  chromaFrames: ChromaFrame[];
  onsets: OnsetEvent[];
  measureAlignments: MeasureAlignment[];
  macroBeats?: {
    quarter: MacroBeatTrack;
    measure: MacroBeatTrack;
  };
  missions: PracticeMission[];
}

export interface MeasureTag {
  id: string;
  measureNumber: number | null;
  time: number;
  label: string;
  color: 'amber' | 'rose' | 'violet' | 'cyan';
}

export interface RehearsalProgressItem {
  id: string;
  sectionLabel: string;
  mode: AnalysisMode;
  beforeScore: number;
  afterScore: number;
  passed: boolean;
  tagsCount: number;
  completedAt: number;
}

export interface VerificationResult {
  missionId: string;
  recordedAt: number;
  beforeScore: number;
  afterScore: number;
  deltaScore: number;
  passed: boolean;
  summary: string;
  afterAudioUrl: string;
}

export interface SavedTake {
  id: string;
  name: string;
  createdAt: number;
  source: 'upload' | 'recording' | 'demo';
  mode: AnalysisMode;
  segmentLabel: string;
  audioBlob: Blob;
  scoreXml?: string;
  scoreName?: string;
  analysis: AnalysisResult;
  completedMissionIds: string[];
}
