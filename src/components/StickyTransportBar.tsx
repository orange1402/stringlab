import React, { useEffect, useState } from 'react';
import { Pause, Play, RotateCcw } from 'lucide-react';
import { formatTime } from '../audio/intonation';

export interface TransportSnapshot {
  visible: boolean;
  label: string;
  isPlaying: boolean;
  currentTime: number;
  startTime: number;
  endTime: number;
  currentMeasure: number | null;
  canSeek: boolean;
  onTogglePlay: () => void;
  onRestart: () => void;
  onSeek?: (sec: number) => void;
}

const EMPTY_SNAPSHOT: TransportSnapshot = {
  visible: false,
  label: '',
  isPlaying: false,
  currentTime: 0,
  startTime: 0,
  endTime: 1,
  currentMeasure: null,
  canSeek: false,
  onTogglePlay: () => {},
  onRestart: () => {},
};

let currentSnapshot: TransportSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

export function publishTransport(next: TransportSnapshot): void {
  currentSnapshot = next;
  listeners.forEach((fn) => fn());
}

export function clearTransport(): void {
  if (!currentSnapshot.visible) return;
  currentSnapshot = EMPTY_SNAPSHOT;
  listeners.forEach((fn) => fn());
}

/**
 * Always-visible pinned playback control strip mounted inside the sticky top <header>.
 * Uses a lightweight pub/sub store so playback time updates NEVER re-render App.tsx or ScoreSheet.
 */
export const StickyTransportBar: React.FC = () => {
  const [snap, setSnap] = useState<TransportSnapshot>(currentSnapshot);

  useEffect(() => {
    const update = () => setSnap(currentSnapshot);
    listeners.add(update);
    update();
    return () => {
      listeners.delete(update);
    };
  }, []);

  // Convenient Spacebar Play/Pause shortcut when not interacting with a form control
  useEffect(() => {
    if (!snap.visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button') return;
      e.preventDefault();
      currentSnapshot.onTogglePlay();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [snap.visible]);

  if (!snap.visible) return null;

  const minT = Math.max(0, snap.startTime);
  const maxT = Math.max(minT + 0.5, snap.endTime);
  const clampedT = Math.max(minT, Math.min(maxT, snap.currentTime));

  return (
    <div className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#0b101b]/95 px-4 py-2 backdrop-blur-md shadow-md shadow-black/30 no-print">
      <div className="mx-auto flex max-w-[1380px] items-center gap-2.5 sm:gap-3">
        {/* Big High-Contrast Pinned Play / Pause Button */}
        <button
          onClick={() => currentSnapshot.onTogglePlay()}
          className={`flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-bold shadow-md transition cursor-pointer ${
            snap.isPlaying
              ? 'bg-rose-500 text-white shadow-rose-500/25 hover:bg-rose-400'
              : 'bg-amber-500 text-slate-950 shadow-amber-500/25 hover:bg-amber-400'
          }`}
          title="播放／暫停（快捷鍵：空白鍵）"
        >
          {snap.isPlaying ? (
            <>
              <Pause className="h-4 w-4 fill-current" />
              <span>暫停</span>
            </>
          ) : (
            <>
              <Play className="h-4 w-4 fill-current" />
              <span>播放</span>
            </>
          )}
        </button>

        {/* Restart from Start / Passage Start */}
        <button
          onClick={() => currentSnapshot.onRestart()}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-800/90 text-slate-300 hover:bg-slate-700 hover:text-white cursor-pointer"
          title="回到起點"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>

        {/* Time & Measure Readout */}
        <div className="flex shrink-0 items-center gap-1.5 font-mono-num text-xs">
          <span className="font-bold text-amber-300">{formatTime(clampedT)}</span>
          <span className="text-slate-500">/</span>
          <span className="text-slate-400">{formatTime(maxT)}</span>
          {snap.currentMeasure !== null && (
            <span className="hidden rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200 sm:inline">
              第 {snap.currentMeasure} 小節
            </span>
          )}
        </div>

        {/* Slim Interactive Scrubber */}
        {snap.canSeek && snap.onSeek ? (
          <input
            type="range"
            min={minT}
            max={maxT}
            step={0.1}
            value={clampedT}
            onChange={(e) => currentSnapshot.onSeek?.(Number(e.target.value))}
            aria-label="播放進度"
            className="h-1.5 min-w-[80px] flex-1 cursor-pointer"
          />
        ) : (
          <div className="flex-1" />
        )}

        {/* Current Context Label (Desktop) */}
        <span className="hidden max-w-[240px] truncate text-[11px] font-medium text-slate-400 md:inline">
          {snap.label}
        </span>
      </div>
    </div>
  );
};
