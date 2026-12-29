import React, { useEffect, useMemo, useRef, useState } from 'react';
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';
import { Loader2, ZoomIn, ZoomOut } from 'lucide-react';
import { IssueCategory, MeasureAlignment, PracticeMission } from '../types/analysis';
import { filterMusicXmlPart } from '../score/xmlTransform';

interface MeasureBox {
  measureNumber: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface ScoreSheetProps {
  scoreXml: string;
  partNames?: string[];
  selectedPartIndex?: number | 'all';
  onSelectPart?: (idx: number | 'all') => void;
  measureAlignments: MeasureAlignment[];
  missions: PracticeMission[];
  completedMissionIds: string[];
  currentTime: number;
  isPlaying: boolean;
  selectedMissionId?: string | null;
  fromMeasure?: number;
  toMeasure?: number;
  defaultZoom?: number;
  onMeasureClick?: (measureNumber: number, timeSec: number) => void;
}

const MISSION_BOX_COLORS: Record<IssueCategory, { fill: string; border: string; badge: string }> = {
  tempo: {
    fill: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(217, 119, 6, 0.72)',
    badge: '#b45309',
  },
  intonation: {
    fill: 'rgba(139, 92, 246, 0.14)',
    border: 'rgba(124, 58, 237, 0.72)',
    badge: '#6d28d9',
  },
  articulation: {
    fill: 'rgba(16, 185, 129, 0.14)',
    border: 'rgba(5, 150, 105, 0.72)',
    badge: '#047857',
  },
  dynamics: {
    fill: 'rgba(6, 182, 212, 0.14)',
    border: 'rgba(8, 145, 178, 0.72)',
    badge: '#0e7490',
  },
};

export const ScoreSheet: React.FC<ScoreSheetProps> = ({
  scoreXml,
  partNames = [],
  selectedPartIndex = 0,
  onSelectPart,
  measureAlignments,
  missions,
  completedMissionIds,
  currentTime,
  isPlaying,
  selectedMissionId,
  fromMeasure,
  toMeasure,
  defaultZoom,
  onMeasureClick,
}) => {
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);

  const [measureBoxes, setMeasureBoxes] = useState<MeasureBox[]>([]);
  const [isRendering, setIsRendering] = useState(true);
  const [renderError, setRenderError] = useState<string | null>(null);

  // Larger, clearer zoom for single-part sheet music; comfortable zoom for full 4-staff score
  const initialZoom = defaultZoom ?? (selectedPartIndex === 'all' ? 0.78 : 1.04);
  const [zoom, setZoom] = useState<number>(initialZoom);

  useEffect(() => {
    setZoom(defaultZoom ?? (selectedPartIndex === 'all' ? 0.78 : 1.04));
  }, [selectedPartIndex, defaultZoom]);

  // Filter XML to the selected part (e.g., Violin I solo part or full quartet score)
  const displayXml = useMemo(() => {
    if (partNames.length <= 1) return scoreXml;
    return filterMusicXmlPart(scoreXml, selectedPartIndex);
  }, [scoreXml, partNames.length, selectedPartIndex]);

  const computeMeasureBoxes = (osmd: OpenSheetMusicDisplay) => {
    try {
      const sheet = osmd.GraphicSheet;
      if (!sheet || !sheet.MeasureList) return;
      const unitPx = 10 * osmd.zoom;
      const boxes: MeasureBox[] = [];

      for (const staffMeasures of sheet.MeasureList) {
        if (!staffMeasures || staffMeasures.length === 0) continue;
        let minL = Infinity;
        let minT = Infinity;
        let maxR = -Infinity;
        let maxB = -Infinity;
        let measureNumber = 0;

        for (const gm of staffMeasures) {
          if (!gm || !gm.PositionAndShape) continue;
          measureNumber = gm.MeasureNumber;
          const pos = gm.PositionAndShape.AbsolutePosition;
          const borderL = gm.PositionAndShape.BorderLeft ?? 0;
          const borderR = gm.PositionAndShape.BorderRight ?? 0;
          const borderT = gm.PositionAndShape.BorderTop ?? 0;
          const borderB = gm.PositionAndShape.BorderBottom ?? 0;

          const l = (pos.x + borderL) * unitPx;
          const r = (pos.x + borderR) * unitPx;
          const t = (pos.y + borderT) * unitPx;
          const b = (pos.y + borderB) * unitPx;

          if (l < minL) minL = l;
          if (t < minT) minT = t;
          if (r > maxR) maxR = r;
          if (b > maxB) maxB = b;
        }

        if (measureNumber > 0 && Number.isFinite(minL) && maxR > minL && maxB > minT) {
          boxes.push({
            measureNumber,
            left: minL,
            top: Math.max(0, minT - 4),
            width: maxR - minL,
            height: maxB - minT + 8,
          });
        }
      }
      setMeasureBoxes(boxes);
    } catch (err) {
      console.warn('OSMD box calculation skipped:', err);
    }
  };

  useEffect(() => {
    const container = hostRef.current;
    if (!container || !displayXml) return;

    let cancelled = false;
    setIsRendering(true);
    setRenderError(null);
    setMeasureBoxes([]);
    container.innerHTML = '';

    const osmd = new OpenSheetMusicDisplay(container, {
      autoResize: false,
      backend: 'svg',
      drawTitle: !fromMeasure,
      drawSubtitle: false,
      drawComposer: !fromMeasure,
      drawPartNames: selectedPartIndex === 'all',
      drawMeasureNumbers: true,
      measureNumberInterval: 1,
      drawFromMeasureNumber: fromMeasure ?? 1,
      drawUpToMeasureNumber: toMeasure ?? Number.MAX_SAFE_INTEGER,
    });

    // Henle-like spacious engraving rules for conservatory readability
    osmd.EngravingRules.CompactMode = false;
    osmd.EngravingRules.PageLeftMargin = 2.0;
    osmd.EngravingRules.PageRightMargin = 2.0;
    osmd.EngravingRules.PageTopMargin = 2.2;
    osmd.EngravingRules.SystemLeftMargin = 0;
    osmd.EngravingRules.MinimumDistanceBetweenSystems = 7.5;
    osmd.EngravingRules.StaffDistance = 6.5;
    osmd.EngravingRules.BetweenStaffDistance = 5.5;
    osmd.EngravingRules.MeasureNumberLabelOffset = 2.2;
    osmd.EngravingRules.RenderRehearsalMarks = true;
    osmd.EngravingRules.AutoBeamNotes = true;
    osmd.EngravingRules.VoiceSpacingMultiplierVexflow = 0.9;

    osmdRef.current = osmd;

    osmd
      .load(displayXml)
      .then(() => {
        if (cancelled) return;
        osmd.zoom = zoom;
        osmd.render();
        computeMeasureBoxes(osmd);
        setIsRendering(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('OSMD render failed:', err);
        setRenderError('無法渲染此樂譜檔，請確認檔案為標準 MusicXML (.xml / .musicxml / .mxl)。');
        setIsRendering(false);
      });

    const handleResize = () => {
      if (cancelled || !osmdRef.current) return;
      try {
        osmdRef.current.render();
        computeMeasureBoxes(osmdRef.current);
      } catch {
        // ignore resize before ready
      }
    };

    let resizeTimer: number | null = null;
    const onWinResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(handleResize, 220);
    };
    window.addEventListener('resize', onWinResize);

    return () => {
      cancelled = true;
      window.removeEventListener('resize', onWinResize);
      if (resizeTimer) clearTimeout(resizeTimer);
      osmdRef.current = null;
    };
  }, [displayXml, fromMeasure, toMeasure, zoom, selectedPartIndex]);

  const activeAlign =
    measureAlignments.find((a) => currentTime >= a.startTime && currentTime <= a.endTime) ??
    (currentTime > 0 && measureAlignments.length > 0
      ? measureAlignments.reduce((best, a) =>
          Math.abs((a.startTime + a.endTime) / 2 - currentTime) <
          Math.abs((best.startTime + best.endTime) / 2 - currentTime)
            ? a
            : best
        )
      : null);

  const activeProgressInMeasure =
    activeAlign && activeAlign.endTime > activeAlign.startTime
      ? Math.max(
          0,
          Math.min(1, (currentTime - activeAlign.startTime) / (activeAlign.endTime - activeAlign.startTime))
        )
      : 0;

  const getMissionForMeasure = (mNum: number): { mission: PracticeMission; index: number } | null => {
    for (let i = 0; i < missions.length; i++) {
      const ms = missions[i];
      if (
        ms.startMeasure !== null &&
        ms.endMeasure !== null &&
        mNum >= ms.startMeasure &&
        mNum <= ms.endMeasure
      ) {
        return { mission: ms, index: i };
      }
    }
    return null;
  };

  // Auto-scroll active playing measure smoothly inside the music-stand paper viewport
  useEffect(() => {
    if (!isPlaying || !activeAlign || !scrollWrapRef.current) return;
    const box = measureBoxes.find((b) => b.measureNumber === activeAlign.measureNumber);
    if (!box) return;
    const wrap = scrollWrapRef.current;
    const margin = 95;
    if (box.top < wrap.scrollTop + margin || box.top + box.height > wrap.scrollTop + wrap.clientHeight - margin) {
      wrap.scrollTo({ top: Math.max(0, box.top - 85), behavior: 'smooth' });
    }
  }, [activeAlign?.measureNumber, isPlaying, measureBoxes]);

  return (
    <div className="space-y-2.5">
      {/* Clean Sheet Reading Bar: Part Switcher (分譜 / 總譜) + Zoom */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-[#0d1320] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {partNames.length > 1 && onSelectPart && (
            <>
              <span className="mr-1 text-[11px] font-medium text-slate-400">分譜：</span>
              {partNames.map((pname, idx) => (
                <button
                  key={`${pname}-${idx}`}
                  onClick={() => onSelectPart(idx)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer ${
                    selectedPartIndex === idx
                      ? 'bg-amber-500 text-slate-950 shadow-sm'
                      : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {pname}
                </button>
              ))}
              <button
                onClick={() => onSelectPart('all')}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer ${
                  selectedPartIndex === 'all'
                    ? 'bg-amber-500 text-slate-950 shadow-sm'
                    : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                }`}
              >
                四部總譜
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.12).toFixed(2))))}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700 cursor-pointer"
            title="縮小樂譜"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="font-mono-num w-11 text-center text-[11px] text-slate-300">
            {Math.round(zoom * 100)}%
          </span>
          <button
            onClick={() => setZoom((z) => Math.min(1.5, Number((z + 0.12).toFixed(2))))}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700 cursor-pointer"
            title="放大樂譜"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Warm Ivory Publication Paper Viewport */}
      <div
        ref={scrollWrapRef}
        className={`relative w-full overflow-auto rounded-2xl border border-slate-700/70 bg-[#fcfaf6] shadow-inner ${
          fromMeasure ? 'max-h-[420px]' : 'max-h-[620px]'
        }`}
      >
        {isRendering && (
          <div className="flex items-center justify-center gap-2 py-20 text-sm font-medium text-slate-600">
            <Loader2 className="h-5 w-5 animate-spin text-amber-600" />
            <span>正在排版繪製五線譜...</span>
          </div>
        )}

        {renderError && (
          <div className="p-6 text-center text-sm text-rose-600">{renderError}</div>
        )}

        <div className="relative min-w-[560px] px-4 py-4">
          <div ref={hostRef} className="w-full" />

          {/* Interactive measure overlays & smooth live playhead cursor */}
          {!isRendering && measureBoxes.length > 0 && (
            <div className="pointer-events-none absolute inset-0 px-4 py-4">
              <div className="relative h-full w-full">
                {measureBoxes.map((box) => {
                  const matched = getMissionForMeasure(box.measureNumber);
                  const isActive = activeAlign?.measureNumber === box.measureNumber;
                  const isSelected = matched && matched.mission.id === selectedMissionId;
                  const isCompleted = matched && completedMissionIds.includes(matched.mission.id);
                  const align = measureAlignments.find((a) => a.measureNumber === box.measureNumber);

                  const palette = matched ? MISSION_BOX_COLORS[matched.mission.category] : null;
                  const isStartOfMission =
                    matched && matched.mission.startMeasure === box.measureNumber;

                  return (
                    <div
                      key={box.measureNumber}
                      onClick={() => {
                        if (align && onMeasureClick) {
                          onMeasureClick(box.measureNumber, align.startTime);
                        }
                      }}
                      title={`第 ${box.measureNumber} 小節${align ? '（點擊跳播）' : ''}`}
                      style={{
                        left: `${box.left}px`,
                        top: `${box.top}px`,
                        width: `${box.width}px`,
                        height: `${box.height}px`,
                        backgroundColor: isCompleted
                          ? 'rgba(16, 185, 129, 0.11)'
                          : palette
                          ? palette.fill
                          : isActive
                          ? 'rgba(245, 158, 11, 0.08)'
                          : 'transparent',
                        borderColor: isSelected
                          ? palette?.border ?? '#d97706'
                          : isCompleted
                          ? 'rgba(16, 185, 129, 0.5)'
                          : palette
                          ? palette.border
                          : 'transparent',
                      }}
                      className={`pointer-events-auto absolute rounded-md border transition-colors ${
                        align ? 'cursor-pointer hover:bg-amber-400/12' : ''
                      } ${isSelected ? 'border-2 shadow-sm' : 'border'}`}
                    >
                      {isStartOfMission && !fromMeasure && (
                        <span
                          style={{
                            backgroundColor: isCompleted ? '#059669' : palette?.badge ?? '#b45309',
                          }}
                          className="absolute -top-5 left-0 z-10 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] font-bold text-white shadow"
                        >
                          {isCompleted
                            ? `✓ 任務 ${matched.index + 1} 已過關`
                            : `★ 必練 ${matched.index + 1}`}
                        </span>
                      )}

                      {isActive && (isPlaying || currentTime > 0.05) && (
                        <div
                          style={{ left: `${activeProgressInMeasure * 100}%` }}
                          className="pointer-events-none absolute top-0 bottom-0 w-[3px] -translate-x-1/2 rounded-full bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.95)] transition-[left] duration-75"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
