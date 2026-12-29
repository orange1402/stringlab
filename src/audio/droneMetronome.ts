import * as Tone from 'tone';
import { ReferenceA4 } from '../types/analysis';
import { midiToEqualFreq, noteNameToPitchClass } from './intonation';

export type Subdivision = 1 | 2 | 4;
export type MetronomeSpacing = 'every-beat' | 'downbeat-only' | 'every-2-bars';

/**
 * High-precision Tone.js Metronome (with conservatory bar-1 / 2-bar gap modes)
 * + Warm String Harmonic Drone & A4=442Hz Reference Tuner Tone.
 */
export class ConservatoryAudioRig {
  private droneActive = false;
  private droneOscRoot: Tone.Oscillator | null = null;
  private droneOscOctave: Tone.Oscillator | null = null;
  private droneOscFifth: Tone.Oscillator | null = null;
  private droneFilter: Tone.Filter | null = null;
  private droneGain: Tone.Gain | null = null;
  private fifthGain: Tone.Gain | null = null;

  private metroActive = false;
  private metroLoop: Tone.Loop | null = null;
  private accentSynth: Tone.MembraneSynth | null = null;
  private beatSynth: Tone.Synth | null = null;
  private metroGain: Tone.Gain | null = null;

  private beatCounter = 0;
  private beatsPerBar = 2;
  private spacing: MetronomeSpacing = 'every-beat';
  private bpm = 120;
  private onBeatCallback?: (beatIndex: number, isAudible: boolean, barIndex: number) => void;

  public async ensureStarted() {
    await Tone.start();
  }

  public async startDrone(params: {
    root: string;
    octave: 2 | 3 | 4;
    referenceA4: ReferenceA4;
    includeFifth: boolean;
    volume: number;
  }) {
    await this.ensureStarted();
    this.stopDrone();

    const pc = noteNameToPitchClass(params.root);
    const rootMidi = (params.octave + 1) * 12 + pc;
    const rootFreq = midiToEqualFreq(rootMidi, params.referenceA4);
    const fifthFreq = rootFreq * 1.5;

    this.droneFilter = new Tone.Filter({
      type: 'lowpass',
      frequency: params.octave >= 4 ? 1400 : 820,
      rolloff: -24,
      Q: 1.1,
    });
    this.droneGain = new Tone.Gain(0).toDestination();
    this.droneFilter.connect(this.droneGain);

    this.droneOscRoot = new Tone.Oscillator({
      type: params.octave >= 4 ? 'triangle' : 'sawtooth',
      frequency: rootFreq,
      volume: -6,
    }).connect(this.droneFilter);

    this.droneOscOctave = new Tone.Oscillator({
      type: 'triangle',
      frequency: rootFreq * (params.octave >= 4 ? 0.5 : 2),
      volume: -15,
    }).connect(this.droneFilter);

    this.fifthGain = new Tone.Gain(params.includeFifth ? 0.55 : 0).connect(this.droneFilter);
    this.droneOscFifth = new Tone.Oscillator({
      type: 'sawtooth',
      frequency: fifthFreq,
      volume: -10,
    }).connect(this.fifthGain);

    this.droneOscRoot.start();
    this.droneOscOctave.start();
    this.droneOscFifth.start();

    this.droneGain.gain.rampTo(Math.max(0.02, Math.min(0.65, params.volume * 0.42)), 0.14);
    this.droneActive = true;
  }

  public updateDrone(params: {
    root: string;
    octave: 2 | 3 | 4;
    referenceA4: ReferenceA4;
    includeFifth: boolean;
    volume: number;
  }) {
    if (!this.droneActive || !this.droneOscRoot || !this.droneOscOctave || !this.droneOscFifth) return;
    const pc = noteNameToPitchClass(params.root);
    const rootMidi = (params.octave + 1) * 12 + pc;
    const rootFreq = midiToEqualFreq(rootMidi, params.referenceA4);
    const fifthFreq = rootFreq * 1.5;

    this.droneOscRoot.frequency.rampTo(rootFreq, 0.08);
    this.droneOscOctave.frequency.rampTo(rootFreq * (params.octave >= 4 ? 0.5 : 2), 0.08);
    this.droneOscFifth.frequency.rampTo(fifthFreq, 0.08);
    this.fifthGain?.gain.rampTo(params.includeFifth ? 0.55 : 0, 0.08);
    this.droneGain?.gain.rampTo(Math.max(0.02, Math.min(0.65, params.volume * 0.42)), 0.08);
  }

  public stopDrone() {
    this.droneActive = false;
    try {
      this.droneOscRoot?.stop().dispose();
      this.droneOscOctave?.stop().dispose();
      this.droneOscFifth?.stop().dispose();
      this.fifthGain?.dispose();
      this.droneFilter?.dispose();
      this.droneGain?.dispose();
    } catch {
      // ignore
    }
    this.droneOscRoot = null;
    this.droneOscOctave = null;
    this.droneOscFifth = null;
    this.fifthGain = null;
    this.droneFilter = null;
    this.droneGain = null;
  }

  public async startMetronome(params: {
    bpm: number;
    beatsPerBar: number;
    spacing: MetronomeSpacing;
    volume: number;
    onBeat?: (beatIndex: number, isAudible: boolean, barIndex: number) => void;
  }) {
    await this.ensureStarted();
    this.stopMetronome();

    this.bpm = Math.max(40, Math.min(220, params.bpm));
    this.beatsPerBar = Math.max(2, params.beatsPerBar);
    this.spacing = params.spacing;
    this.onBeatCallback = params.onBeat;
    this.beatCounter = 0;

    this.metroGain = new Tone.Gain(Math.max(0.05, Math.min(1, params.volume))).toDestination();

    this.accentSynth = new Tone.MembraneSynth({
      pitchDecay: 0.008,
      octaves: 2,
      envelope: { attack: 0.001, decay: 0.05, sustain: 0, release: 0.03 },
    }).connect(this.metroGain);

    this.beatSynth = new Tone.Synth({
      oscillator: { type: 'triangle' },
      envelope: { attack: 0.001, decay: 0.03, sustain: 0, release: 0.02 },
    }).connect(this.metroGain);

    const transport = Tone.getTransport();
    transport.bpm.value = this.bpm;

    this.metroLoop = new Tone.Loop((time) => {
      const beatIdx = this.beatCounter % this.beatsPerBar;
      const barIdx = Math.floor(this.beatCounter / this.beatsPerBar);
      const isDownbeat = beatIdx === 0;

      let audible = false;
      if (this.spacing === 'every-beat') {
        audible = true;
      } else if (this.spacing === 'downbeat-only') {
        audible = isDownbeat;
      } else if (this.spacing === 'every-2-bars') {
        audible = isDownbeat && barIdx % 2 === 0;
      }

      if (audible) {
        if (isDownbeat) {
          this.accentSynth?.triggerAttackRelease('G5', '32n', time, 0.95);
        } else {
          this.beatSynth?.triggerAttackRelease('C6', '64n', time, 0.65);
        }
      }

      Tone.getDraw().schedule(() => {
        this.onBeatCallback?.(beatIdx, audible, barIdx % 2);
      }, time);

      this.beatCounter++;
    }, '4n').start(0);

    if (transport.state !== 'started') {
      transport.start();
    }
    this.metroActive = true;
  }

  public updateMetronome(params: {
    bpm?: number;
    beatsPerBar?: number;
    spacing?: MetronomeSpacing;
    volume?: number;
  }) {
    if (params.bpm !== undefined) {
      this.bpm = Math.max(40, Math.min(220, params.bpm));
      Tone.getTransport().bpm.rampTo(this.bpm, 0.05);
    }
    if (params.beatsPerBar !== undefined) {
      this.beatsPerBar = Math.max(2, params.beatsPerBar);
    }
    if (params.spacing !== undefined) {
      this.spacing = params.spacing;
    }
    if (params.volume !== undefined && this.metroGain) {
      this.metroGain.gain.rampTo(Math.max(0.05, Math.min(1, params.volume)), 0.05);
    }
  }

  public stopMetronome() {
    this.metroActive = false;
    try {
      this.metroLoop?.stop().dispose();
      Tone.getTransport().stop();
      Tone.getTransport().cancel();
      this.accentSynth?.dispose();
      this.beatSynth?.dispose();
      this.metroGain?.dispose();
    } catch {
      // ignore
    }
    this.metroLoop = null;
    this.accentSynth = null;
    this.beatSynth = null;
    this.metroGain = null;
  }

  public dispose() {
    this.stopDrone();
    this.stopMetronome();
  }
}
