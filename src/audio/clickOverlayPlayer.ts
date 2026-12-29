/**
 * Loop player for re-listening to a short student passage with an optional
 * steady reference click track overlaid directly on top of the student's recording.
 * Makes rushing or dragging immediately audible to conservatory students!
 */
export class PassageOverlayPlayer {
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private audioGain: GainNode | null = null;
  private clickGain: GainNode | null = null;
  private buffer: AudioBuffer | null = null;

  private isPlaying = false;
  private loopStart = 0;
  private loopEnd = 0;
  private steadyBpm = 120;
  private overlayClick = false;
  private startCtxTime = 0;
  private startOffset = 0;
  private clickTimer: number | null = null;
  private uiTimer: number | null = null;
  private nextClickCtxTime = 0;
  private loopIter = 0;
  private beatInLoop = 0;
  private onsetLead = 0;
  private onTimeUpdate?: (time: number) => void;

  public setBuffer(buf: AudioBuffer | null) {
    this.stop();
    this.buffer = buf;
  }

  public setOnTimeUpdate(cb: (t: number) => void) {
    this.onTimeUpdate = cb;
  }

  public setOverlayClick(enabled: boolean) {
    this.overlayClick = enabled;
    if (this.clickGain && this.ctx) {
      this.clickGain.gain.setTargetAtTime(enabled ? 0.52 : 0, this.ctx.currentTime, 0.015);
    }
  }

  public setBpm(bpm: number) {
    this.steadyBpm = Math.max(45, Math.min(220, bpm));
  }

  private scheduleClick(whenCtxTime: number, isAccent: boolean) {
    if (!this.ctx || !this.clickGain) return;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isAccent ? 1320 : 940, whenCtxTime);
    env.gain.setValueAtTime(0.001, whenCtxTime);
    env.gain.exponentialRampToValueAtTime(isAccent ? 0.9 : 0.55, whenCtxTime + 0.003);
    env.gain.exponentialRampToValueAtTime(0.001, whenCtxTime + 0.032);
    osc.connect(env);
    env.connect(this.clickGain);
    osc.start(whenCtxTime);
    osc.stop(whenCtxTime + 0.038);
  }

  public async play(params: {
    start: number;
    end: number;
    bpm: number;
    overlayClick: boolean;
    firstOnsetOffsetSec?: number;
  }) {
    if (!this.buffer) return;
    this.stop();

    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext();
      this.audioGain = this.ctx.createGain();
      this.audioGain.gain.value = 0.95;
      this.audioGain.connect(this.ctx.destination);

      this.clickGain = this.ctx.createGain();
      this.clickGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    this.loopStart = Math.max(0, Math.min(params.start, this.buffer.duration - 0.3));
    this.loopEnd = Math.max(this.loopStart + 0.4, Math.min(params.end, this.buffer.duration));
    this.steadyBpm = Math.max(45, Math.min(220, params.bpm));
    this.overlayClick = params.overlayClick;
    this.clickGain!.gain.setValueAtTime(this.overlayClick ? 0.52 : 0, this.ctx.currentTime);

    const src = this.ctx.createBufferSource();
    src.buffer = this.buffer;
    src.loop = true;
    src.loopStart = this.loopStart;
    src.loopEnd = this.loopEnd;
    src.connect(this.audioGain!);

    const startAt = this.ctx.currentTime + 0.03;
    src.start(startAt, this.loopStart);
    this.source = src;
    this.startCtxTime = startAt;
    this.startOffset = this.loopStart;
    this.isPlaying = true;

    // Align first steady click right on the passage's first musical onset and re-lock on every loop wrap
    const span = Math.max(0.4, this.loopEnd - this.loopStart);
    this.onsetLead = Math.max(0, Math.min(0.6, params.firstOnsetOffsetSec ?? 0));
    this.loopIter = 0;
    this.beatInLoop = 0;
    this.nextClickCtxTime = startAt + this.onsetLead;

    // Lookahead scheduler for jitter-free, phase-locked steady click overlay across every loop cycle
    this.clickTimer = window.setInterval(() => {
      if (!this.ctx || !this.isPlaying) return;
      const period = 60 / this.steadyBpm;
      const horizon = this.ctx.currentTime + 0.14;
      let guard = 0;
      while (this.nextClickCtxTime < horizon && guard < 16) {
        guard++;
        this.scheduleClick(this.nextClickCtxTime, this.beatInLoop % 2 === 0);

        const nextBeat = this.beatInLoop + 1;
        const nextRel = this.onsetLead + nextBeat * period;
        if (nextRel >= span - 0.03) {
          this.loopIter++;
          this.beatInLoop = 0;
          this.nextClickCtxTime = this.startCtxTime + this.loopIter * span + this.onsetLead;
        } else {
          this.beatInLoop = nextBeat;
          this.nextClickCtxTime = this.startCtxTime + this.loopIter * span + nextRel;
        }
      }
    }, 35);

    // 100ms (~10fps) UI cursor/progress refresh to keep React lightweight
    this.uiTimer = window.setInterval(() => {
      if (!this.ctx || !this.isPlaying) return;
      const elapsed = Math.max(0, this.ctx.currentTime - this.startCtxTime);
      const pos = this.loopStart + (elapsed % span);
      this.onTimeUpdate?.(pos);
    }, 100);
  }

  public stop() {
    this.isPlaying = false;
    if (this.clickTimer !== null) {
      clearInterval(this.clickTimer);
      this.clickTimer = null;
    }
    if (this.uiTimer !== null) {
      clearInterval(this.uiTimer);
      this.uiTimer = null;
    }
    if (this.source) {
      try {
        this.source.stop();
        this.source.disconnect();
      } catch {
        // ignore
      }
      this.source = null;
    }
  }

  public dispose() {
    this.stop();
    if (this.ctx && this.ctx.state !== 'closed') {
      this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }
}
