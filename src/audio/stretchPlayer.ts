import SignalsmithStretch, { type SignalsmithStretchNode } from 'signalsmith-stretch';

export type StretchEngineType = 'signalsmith-wasm' | 'native-fallback' | 'idle';

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export class StretchLoopPlayer {
  private ctx: AudioContext | null = null;
  private stretchNode: SignalsmithStretchNode | null = null;
  private gainNode: GainNode | null = null;
  private fallbackSource: AudioBufferSourceNode | null = null;
  private fallbackStartCtxTime = 0;
  private fallbackStartOffset = 0;
  private fallbackTimer: number | null = null;

  private audioBuffer: AudioBuffer | null = null;
  private loadedIntoStretch = false;
  private engine: StretchEngineType = 'idle';
  private isPlaying = false;
  private rate = 0.75;
  private volume = 0.85;
  private loopStart = 0;
  private loopEnd = 0;
  private lastInputTime = 0;
  private onTimeUpdate?: (time: number) => void;
  private onLoopWrap?: () => void;
  private onEngineChange?: (engine: StretchEngineType) => void;

  public getEngine(): StretchEngineType {
    return this.engine;
  }

  public setBuffer(buffer: AudioBuffer | null) {
    this.stop();
    this.audioBuffer = buffer;
    this.loadedIntoStretch = false;
    if (buffer) {
      this.loopStart = 0;
      this.loopEnd = buffer.duration;
    }
  }

  public setCallbacks(
    onTimeUpdate: (t: number) => void,
    onLoopWrap?: () => void,
    onEngineChange?: (eng: StretchEngineType) => void
  ) {
    this.onTimeUpdate = onTimeUpdate;
    this.onLoopWrap = onLoopWrap;
    this.onEngineChange = onEngineChange;
  }

  public setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
    }
  }

  private async ensureInitialized(): Promise<StretchEngineType> {
    if (!this.audioBuffer) return 'idle';

    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext({ sampleRate: this.audioBuffer.sampleRate });
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
      this.stretchNode = null;
      this.loadedIntoStretch = false;
    }

    // Must resume inside user gesture before loading AudioWorklet so Chrome starts the audio thread
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    if (this.loadedIntoStretch && this.engine !== 'idle') {
      return this.engine;
    }

    try {
      if (this.stretchNode) {
        try {
          await withTimeout(this.stretchNode.dropBuffers(), 1500, 'dropBuffers');
        } catch {
          this.stretchNode.disconnect();
          this.stretchNode = null;
        }
      }

      if (!this.stretchNode) {
        const channels = Math.min(2, this.audioBuffer.numberOfChannels);
        const node = await withTimeout(
          SignalsmithStretch(this.ctx, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [channels],
          }),
          3500,
          'SignalsmithStretch init'
        );
        node.configure({ preset: 'default' });
        node.connect(this.gainNode!);
        node.setUpdateInterval(0.04, () => {
          if (!this.isPlaying || !this.stretchNode) return;
          const t = this.stretchNode.inputTime;
          if (
            this.loopEnd > this.loopStart + 0.5 &&
            this.lastInputTime > this.loopEnd - 0.35 &&
            t < this.loopStart + 0.45
          ) {
            this.onLoopWrap?.();
          }
          this.lastInputTime = t;
          this.onTimeUpdate?.(t);
        });
        this.stretchNode = node;
      }

      const chanArrays: Float32Array[] = [];
      const count = Math.min(2, this.audioBuffer.numberOfChannels);
      for (let c = 0; c < count; c++) {
        chanArrays.push(new Float32Array(this.audioBuffer.getChannelData(c)));
      }
      await withTimeout(this.stretchNode.addBuffers(chanArrays), 4000, 'addBuffers');

      this.loadedIntoStretch = true;
      this.engine = 'signalsmith-wasm';
      this.onEngineChange?.(this.engine);
      return this.engine;
    } catch (err) {
      console.warn('SignalsmithStretch WASM unavailable, switching to Web Audio fallback:', err);
      if (this.stretchNode) {
        try {
          this.stretchNode.disconnect();
        } catch {
          // ignore
        }
        this.stretchNode = null;
      }
      this.loadedIntoStretch = true;
      this.engine = 'native-fallback';
      this.onEngineChange?.(this.engine);
      return this.engine;
    }
  }

  public async play(loopStart: number, loopEnd: number, rate: number, startAt?: number) {
    if (!this.audioBuffer) return;

    const eng = await this.ensureInitialized();
    if (!this.ctx || !this.gainNode) return;

    this.loopStart = Math.max(0, Math.min(loopStart, this.audioBuffer.duration - 0.2));
    this.loopEnd = Math.max(this.loopStart + 0.3, Math.min(loopEnd, this.audioBuffer.duration));
    this.rate = Math.max(0.45, Math.min(1.25, rate));
    const initPos =
      startAt !== undefined && startAt >= this.loopStart && startAt < this.loopEnd
        ? startAt
        : this.loopStart;
    this.lastInputTime = initPos;

    if (eng === 'signalsmith-wasm' && this.stretchNode) {
      this.stretchNode.schedule({
        output: this.ctx.currentTime + 0.03,
        active: true,
        input: initPos,
        rate: this.rate,
        semitones: 0,
        tonalityHz: 8000,
        loopStart: this.loopStart,
        loopEnd: this.loopEnd,
      });
      this.isPlaying = true;
      return;
    }

    // Native AudioBufferSourceNode fallback
    this.stopFallback();
    const src = this.ctx.createBufferSource();
    src.buffer = this.audioBuffer;
    src.playbackRate.value = this.rate;
    src.loop = true;
    src.loopStart = this.loopStart;
    src.loopEnd = this.loopEnd;
    src.connect(this.gainNode);
    src.start(0, initPos);
    this.fallbackSource = src;
    this.fallbackStartCtxTime = this.ctx.currentTime;
    this.fallbackStartOffset = initPos;
    this.isPlaying = true;

    this.fallbackTimer = window.setInterval(() => {
      if (!this.ctx || !this.isPlaying) return;
      const elapsed = (this.ctx.currentTime - this.fallbackStartCtxTime) * this.rate;
      const span = Math.max(0.3, this.loopEnd - this.loopStart);
      const pos =
        this.loopStart +
        ((((this.fallbackStartOffset - this.loopStart + elapsed) % span) + span) % span);
      if (this.lastInputTime > this.loopEnd - 0.35 && pos < this.loopStart + 0.45) {
        this.onLoopWrap?.();
      }
      this.lastInputTime = pos;
      this.onTimeUpdate?.(pos);
    }, 45);
  }

  public updateRate(newRate: number) {
    this.rate = Math.max(0.45, Math.min(1.25, newRate));
    if (!this.isPlaying || !this.ctx) return;

    if (this.engine === 'signalsmith-wasm' && this.stretchNode) {
      this.stretchNode.schedule({
        output: this.ctx.currentTime + 0.02,
        active: true,
        rate: this.rate,
        semitones: 0,
        loopStart: this.loopStart,
        loopEnd: this.loopEnd,
      });
    } else if (this.fallbackSource) {
      this.fallbackSource.playbackRate.setValueAtTime(this.rate, this.ctx.currentTime);
    }
  }

  public updateLoop(loopStart: number, loopEnd: number) {
    if (!this.audioBuffer) return;
    this.loopStart = Math.max(0, Math.min(loopStart, this.audioBuffer.duration - 0.2));
    this.loopEnd = Math.max(this.loopStart + 0.3, Math.min(loopEnd, this.audioBuffer.duration));
    if (!this.isPlaying || !this.ctx) return;

    if (this.engine === 'signalsmith-wasm' && this.stretchNode) {
      this.stretchNode.schedule({
        output: this.ctx.currentTime + 0.02,
        active: true,
        rate: this.rate,
        semitones: 0,
        loopStart: this.loopStart,
        loopEnd: this.loopEnd,
      });
    } else if (this.fallbackSource) {
      this.fallbackSource.loopStart = this.loopStart;
      this.fallbackSource.loopEnd = this.loopEnd;
    }
  }

  private stopFallback() {
    if (this.fallbackTimer !== null) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.fallbackSource) {
      try {
        this.fallbackSource.stop();
        this.fallbackSource.disconnect();
      } catch {
        // ignore
      }
      this.fallbackSource = null;
    }
  }

  public stop() {
    this.isPlaying = false;
    if (this.stretchNode && this.ctx) {
      try {
        this.stretchNode.schedule({ output: this.ctx.currentTime + 0.01, active: false });
      } catch {
        // ignore
      }
    }
    this.stopFallback();
  }

  public dispose() {
    this.stop();
    if (this.stretchNode) {
      try {
        this.stretchNode.disconnect();
      } catch {
        // ignore
      }
      this.stretchNode = null;
    }
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.loadedIntoStretch = false;
  }
}
