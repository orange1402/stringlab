import { PitchDetector } from 'pitchy';
import { ReferenceA4, Temperament } from '../types/analysis';
import { freqToPitchInfo } from './intonation';

export interface LiveMicFrame {
  timestamp: number;
  freq: number | null;
  clarity: number;
  noteName: string | null;
  cents: number | null;
  rmsDb: number;
  bowSteadiness: number; // 0..100
  onsetOffsetMs: number | null; // non-null only on fresh attack frame when metronome is running
}

export class LiveMicMonitor {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private detector: PitchDetector<Float32Array> | null = null;
  private buffer: Float32Array<ArrayBuffer> = new Float32Array(2048);
  private rafId: number | null = null;

  private referenceA4: ReferenceA4 = 442;
  private temperament: Temperament = 'equal';
  private keyRoot = 'C';
  private running = false;

  private recentDb: number[] = [];
  private prevDb = -60;
  private lastOnsetMs = 0;
  private lastEmitMs = 0;
  private readonly emitIntervalMs = 70; // ~14fps UI refresh to avoid 60fps React re-render storm

  private onFrame?: (frame: LiveMicFrame) => void;
  private getBeatOffset?: (perfMs: number) => number | null;

  public configure(params: {
    referenceA4: ReferenceA4;
    temperament: Temperament;
    keyRoot: string;
  }) {
    this.referenceA4 = params.referenceA4;
    this.temperament = params.temperament;
    this.keyRoot = params.keyRoot;
  }

  public async start(
    onFrame: (frame: LiveMicFrame) => void,
    getBeatOffset?: (perfMs: number) => number | null
  ): Promise<void> {
    this.stop();
    this.onFrame = onFrame;
    this.getBeatOffset = getBeatOffset;

    // Disable speech DSP so acoustic string harmonics & dynamics are preserved accurately
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });

    this.ctx = new AudioContext();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0;
    this.source.connect(this.analyser);

    this.buffer = new Float32Array(this.analyser.fftSize);
    this.detector = PitchDetector.forFloat32Array(this.analyser.fftSize);
    this.recentDb = [];
    this.prevDb = -60;
    this.lastEmitMs = 0;
    this.running = true;

    const tick = () => {
      if (!this.running || !this.analyser || !this.detector || !this.ctx) return;

      const nowMs = performance.now();
      if (nowMs - this.lastEmitMs < this.emitIntervalMs) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      this.lastEmitMs = nowMs;

      this.analyser.getFloatTimeDomainData(this.buffer);

      // Compute RMS dB
      let sumSq = 0;
      for (let i = 0; i < this.buffer.length; i++) {
        sumSq += this.buffer[i] * this.buffer[i];
      }
      const rms = Math.sqrt(sumSq / this.buffer.length);
      const rmsDb = Math.max(-60, Math.min(0, 20 * Math.log10(rms + 1e-6)));

      // Bow steadiness over rolling ~1s of sustained sound (~14 samples/sec)
      if (rmsDb > -42) {
        this.recentDb.push(rmsDb);
        if (this.recentDb.length > 16) this.recentDb.shift();
      } else if (this.recentDb.length > 0) {
        this.recentDb.shift();
      }

      let bowSteadiness = 0;
      if (this.recentDb.length >= 4) {
        const avg = this.recentDb.reduce((a, b) => a + b, 0) / this.recentDb.length;
        const variance =
          this.recentDb.reduce((acc, v) => acc + (v - avg) * (v - avg), 0) / this.recentDb.length;
        const sd = Math.sqrt(variance);
        bowSteadiness = Math.max(0, Math.min(100, Math.round(100 - sd * 14)));
      }

      // Live onset detection for micro-timing
      let onsetOffsetMs: number | null = null;
      if (rmsDb > -36 && rmsDb - this.prevDb > 5.0 && nowMs - this.lastOnsetMs > 120) {
        this.lastOnsetMs = nowMs;
        onsetOffsetMs = this.getBeatOffset?.(nowMs) ?? null;
      }
      this.prevDb = rmsDb;

      // Real-time pitch detection
      let freq: number | null = null;
      let clarity = 0;
      let noteName: string | null = null;
      let cents: number | null = null;

      if (rmsDb > -44) {
        const [f, c] = this.detector.findPitch(this.buffer, this.ctx.sampleRate);
        clarity = c;
        if (f >= 65 && f <= 2800 && c >= 0.86) {
          freq = f;
          const info = freqToPitchInfo(f, this.referenceA4, this.temperament, this.keyRoot);
          noteName = info.noteName;
          cents = info.cents;
        }
      }

      this.onFrame?.({
        timestamp: nowMs,
        freq,
        clarity,
        noteName,
        cents,
        rmsDb,
        bowSteadiness,
        onsetOffsetMs,
      });

      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  public stop() {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // ignore
      }
      this.source = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }
}
