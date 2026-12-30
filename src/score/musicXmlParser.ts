import JSZip from 'jszip';
import { ParsedScore, ScoreMeasure, ScoreNote, ScoreSection } from '../types/analysis';
import { estimateKeyFromChroma, NOTE_NAMES } from '../audio/intonation';

const STEP_TO_SEMITONE: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

function normalizeChroma(vec: number[]): number[] {
  let norm = 0;
  for (let i = 0; i < 12; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm < 1e-6) return new Array(12).fill(1 / Math.sqrt(12));
  return vec.map((v) => v / norm);
}

/**
 * Loads either plain .xml / .musicxml or compressed .mxl into an XML string.
 */
export async function readMusicXmlFile(file: File): Promise<string> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.mxl')) {
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    // Check META-INF/container.xml for rootfile
    const containerFile = zip.file('META-INF/container.xml');
    if (containerFile) {
      const containerXml = await containerFile.async('text');
      const doc = new DOMParser().parseFromString(containerXml, 'application/xml');
      const rootfile = doc.querySelector('rootfile');
      const fullPath = rootfile?.getAttribute('full-path');
      if (fullPath && zip.file(fullPath)) {
        return await zip.file(fullPath)!.async('text');
      }
    }
    // Fallback: pick first .xml/.musicxml not inside META-INF
    const entry = Object.values(zip.files).find(
      (f) => !f.dir && !f.name.startsWith('META-INF') && /\.(xml|musicxml)$/i.test(f.name)
    );
    if (!entry) throw new Error('壓縮樂譜 .mxl 內找不到 MusicXML 檔案');
    return await entry.async('text');
  }
  return await file.text();
}

/**
 * Parses a MusicXML string into structured measures, notes, dynamics, ritardando markers,
 * and beat-level expected Chroma vectors for DTW alignment.
 */
export function parseMusicXml(rawXml: string): ParsedScore {
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawXml, 'application/xml');
  const parseErr = doc.querySelector('parsererror');
  if (parseErr) {
    throw new Error('MusicXML 格式無效，請確認檔案未損毀。');
  }

  const title =
    doc.querySelector('work > work-title')?.textContent?.trim() ||
    doc.querySelector('movement-title')?.textContent?.trim() ||
    '未命名樂譜';
  const composer =
    doc.querySelector('identification > creator[type="composer"]')?.textContent?.trim() || '';

  const partListEls = Array.from(doc.querySelectorAll('part-list > score-part'));
  const partNames = partListEls.map(
    (el, idx) => el.querySelector('part-name')?.textContent?.trim() || `聲部 ${idx + 1}`
  );

  const partEls = Array.from(doc.querySelectorAll('score-partwise > part'));
  if (partEls.length === 0) {
    throw new Error('僅支援標準 Partwise MusicXML 格式（MuseScore / Sibelius / Finale 預設匯出格式）。');
  }

  // First pass: collect measure metadata from Part 1 (time signature, tempo, rit., dynamics)
  const firstPartMeasures = Array.from(partEls[0].querySelectorAll(':scope > measure'));
  let currentDivisions = 1;
  let currentBeatsPerMeasure = 4;
  let currentTempo = 120;
  let runningBeat = 0;
  let keyFifths: number | undefined;
  let keyMode: 'major' | 'minor' | undefined;
  let currentKeyFifths: number | undefined;
  let currentKeyMode: 'major' | 'minor' | undefined;

  interface MeasureMeta {
    measureNumber: number;
    index: number;
    startBeat: number;
    endBeat: number;
    beatsPerMeasure: number;
    tempoBpm: number;
    hasRit: boolean;
    hasAccel: boolean;
    keyFifths?: number;
    keyMode?: 'major' | 'minor';
    dynamicMark: string | null;
    expressionText: string | null;
    chromaAccum: number[];
    midis: Set<number>;
    onsetBeatsSet: Set<number>;
    totalNotes: number;
    staccatoNotes: number;
  }

  const measureMap = new Map<number, MeasureMeta>();
  const measureList: MeasureMeta[] = [];
  const rehearsalStarts: { measureNumber: number; label: string }[] = [];

  firstPartMeasures.forEach((mEl, idx) => {
    const numAttr = mEl.getAttribute('number');
    const parsedNum = numAttr ? parseInt(numAttr, 10) : idx + 1;
    const measureNumber = Number.isFinite(parsedNum) ? parsedNum : idx + 1;

    const rehText = mEl.querySelector('direction-type > rehearsal')?.textContent?.trim();
    if (rehText) {
      rehearsalStarts.push({ measureNumber, label: rehText });
    }

    // Track initial AND mid-piece key signature changes (<attributes><key><fifths>)
    const fifthsEl = mEl.querySelector('attributes > key > fifths');
    if (fifthsEl?.textContent) {
      const kf = parseInt(fifthsEl.textContent, 10);
      if (Number.isFinite(kf) && kf >= -7 && kf <= 7) {
        currentKeyFifths = kf;
        if (keyFifths === undefined) keyFifths = kf;
      }
    }
    const modeEl = mEl.querySelector('attributes > key > mode')?.textContent?.trim().toLowerCase();
    if (modeEl === 'major' || modeEl === 'minor') {
      currentKeyMode = modeEl;
      if (keyMode === undefined) keyMode = modeEl;
    }

    const divEl = mEl.querySelector('attributes > divisions');
    if (divEl?.textContent) {
      const d = parseInt(divEl.textContent, 10);
      if (d > 0) currentDivisions = d;
    }

    const beatsEl = mEl.querySelector('attributes > time > beats');
    const beatTypeEl = mEl.querySelector('attributes > time > beat-type');
    if (beatsEl?.textContent && beatTypeEl?.textContent) {
      const b = parseInt(beatsEl.textContent, 10);
      const bt = parseInt(beatTypeEl.textContent, 10);
      if (b > 0 && bt > 0) {
        currentBeatsPerMeasure = (b * 4) / bt;
      }
    }

    // Check tempo marking in <sound tempo="..."> or <metronome>
    const soundTempo = mEl.querySelector('direction > sound[tempo], sound[tempo]')?.getAttribute('tempo');
    if (soundTempo) {
      const t = parseFloat(soundTempo);
      if (t >= 35 && t <= 240) currentTempo = t;
    } else {
      const perMin = mEl.querySelector('direction-type > metronome > per-minute')?.textContent;
      if (perMin) {
        const t = parseFloat(perMin);
        if (t >= 35 && t <= 240) currentTempo = t;
      }
    }

    // Check ritardando / rallentando / fermata AND accelerando / stringendo / più mosso
    const wordsText = Array.from(mEl.querySelectorAll('direction-type > words'))
      .map((w) => w.textContent?.toLowerCase() ?? '')
      .join(' ');
    const hasRit =
      /\b(rit|rall|allarg|meno mosso|rubato|poco rit|calando|morendo|smorz|lentando)/.test(wordsText) ||
      mEl.querySelector('notations > fermata') !== null;
    const hasAccel =
      /\b(accel|stringendo|piu mosso|più mosso|animato|stretto|incalzando|affrettando|molto allegro|presto)/.test(
        wordsText
      ) && idx > 0;

    // Check dynamics (<dynamics> + <wedge type="crescendo|diminuendo">) and Expression / Tempo Terms
    const dynChild = mEl.querySelector('direction-type > dynamics')?.firstElementChild;
    const wedgeType = mEl.querySelector('direction-type > wedge')?.getAttribute('type')?.toLowerCase();
    const dynamicMark = dynChild
      ? dynChild.tagName.toLowerCase()
      : wedgeType === 'crescendo'
      ? 'cresc.'
      : wedgeType === 'diminuendo'
      ? 'dim.'
      : null;

    const rawExprWords = Array.from(mEl.querySelectorAll('direction-type > words'))
      .map((w) => w.textContent?.trim() ?? '')
      .filter((t) => t.length > 0 && t.length <= 28);
    const exprMatch = rawExprWords.find((t) =>
      /\b(presto|allegro|andante|adagio|moderato|vivace|largo|rit|rall|accel|stringendo|a tempo|poco|dolce|espress|cresc|dim|scherz|cantabile|marcato|legato|subito|piu mosso|più mosso|meno mosso)\b/i.test(
        t
      )
    );
    const expressionText = exprMatch ?? (mEl.querySelector('notations > fermata') ? 'fermata' : null);

    const meta: MeasureMeta = {
      measureNumber,
      index: idx,
      startBeat: runningBeat,
      endBeat: runningBeat + currentBeatsPerMeasure,
      beatsPerMeasure: currentBeatsPerMeasure,
      tempoBpm: currentTempo,
      hasRit,
      hasAccel,
      keyFifths: currentKeyFifths,
      keyMode: currentKeyMode,
      dynamicMark,
      expressionText,
      chromaAccum: new Array(12).fill(0),
      midis: new Set<number>(),
      onsetBeatsSet: new Set<number>(),
      totalNotes: 0,
      staccatoNotes: 0,
    };
    measureMap.set(idx, meta);
    measureList.push(meta);
    runningBeat += currentBeatsPerMeasure;
  });

  const totalBeats = Math.max(1, runningBeat);
  // Beat-level chroma grid (0.5-beat resolution for crisp alignment)
  const beatStep = 0.5;
  const numGridSteps = Math.ceil(totalBeats / beatStep);
  const gridChromas: number[][] = Array.from({ length: numGridSteps }, () => new Array(12).fill(0));
  const gridMeasureNums: number[] = new Array(numGridSteps).fill(1);

  for (const m of measureList) {
    const gStart = Math.floor(m.startBeat / beatStep);
    const gEnd = Math.min(numGridSteps, Math.ceil(m.endBeat / beatStep));
    for (let g = gStart; g < gEnd; g++) {
      gridMeasureNums[g] = m.measureNumber;
    }
  }

  // Second pass: extract all notes across all parts
  const allNotes: ScoreNote[] = [];

  partEls.forEach((partEl, partIndex) => {
    const partMeasures = Array.from(partEl.querySelectorAll(':scope > measure'));
    let partDivisions = 1;

    partMeasures.forEach((mEl, mIdx) => {
      const meta = measureMap.get(mIdx);
      if (!meta) return;

      // Track initial AND mid-piece key signature changes (<attributes><key><fifths>)
    const fifthsEl = mEl.querySelector('attributes > key > fifths');
    if (fifthsEl?.textContent) {
      const kf = parseInt(fifthsEl.textContent, 10);
      if (Number.isFinite(kf) && kf >= -7 && kf <= 7) {
        currentKeyFifths = kf;
        if (keyFifths === undefined) keyFifths = kf;
      }
    }
    const modeEl = mEl.querySelector('attributes > key > mode')?.textContent?.trim().toLowerCase();
    if (modeEl === 'major' || modeEl === 'minor') {
      currentKeyMode = modeEl;
      if (keyMode === undefined) keyMode = modeEl;
    }

    const divEl = mEl.querySelector('attributes > divisions');
      if (divEl?.textContent) {
        const d = parseInt(divEl.textContent, 10);
        if (d > 0) partDivisions = d;
      }

      let cursorBeats = 0;
      let lastNoteStartBeats = 0;

      for (const child of Array.from(mEl.children)) {
        const tag = child.tagName.toLowerCase();
        if (tag === 'backup') {
          const dur = parseFloat(child.querySelector('duration')?.textContent ?? '0');
          cursorBeats = Math.max(0, cursorBeats - dur / partDivisions);
          continue;
        }
        if (tag === 'forward') {
          const dur = parseFloat(child.querySelector('duration')?.textContent ?? '0');
          cursorBeats += dur / partDivisions;
          continue;
        }
        if (tag !== 'note') continue;

        const isGrace = child.querySelector('grace') !== null;
        if (isGrace) continue;

        const isChord = child.querySelector('chord') !== null;
        const isRest = child.querySelector('rest') !== null;
        const durVal = parseFloat(child.querySelector('duration')?.textContent ?? '0');
        const durBeats = Math.max(0.0625, durVal / partDivisions);

        const noteStart = isChord ? lastNoteStartBeats : cursorBeats;
        if (!isChord) {
          lastNoteStartBeats = cursorBeats;
          cursorBeats += durBeats;
        }

        if (isRest) continue;

        const pitchEl = child.querySelector('pitch');
        if (!pitchEl) continue;

        const step = pitchEl.querySelector('step')?.textContent?.trim().toUpperCase() ?? 'C';
        const alter = parseFloat(pitchEl.querySelector('alter')?.textContent ?? '0');
        const octave = parseInt(pitchEl.querySelector('octave')?.textContent ?? '4', 10);
        const semitone = (STEP_TO_SEMITONE[step] ?? 0) + Math.round(alter);
        const midi = (octave + 1) * 12 + semitone;
        const pc = ((midi % 12) + 12) % 12;

        const isStaccato =
          child.querySelector('notations > articulations > staccato') !== null ||
          child.querySelector('notations > articulations > staccatissimo') !== null ||
          child.querySelector('notations > articulations > spiccato') !== null;

        allNotes.push({
          measureNumber: meta.measureNumber,
          beatOffset: Number(noteStart.toFixed(3)),
          durationBeats: Number(durBeats.toFixed(3)),
          midi,
          partIndex,
          isStaccato,
        });

        meta.totalNotes++;
        if (isStaccato) meta.staccatoNotes++;
        meta.midis.add(midi);
        meta.onsetBeatsSet.add(Math.round(noteStart * 16) / 16);

        // Weight fundamental + gentle 5th harmonic into expected chroma
        const weight = Math.min(2.0, durBeats) * (partIndex === 0 ? 1.25 : 1.0);
        meta.chromaAccum[pc] += weight;
        meta.chromaAccum[(pc + 7) % 12] += weight * 0.22;

        const absStart = meta.startBeat + noteStart;
        const absEnd = absStart + durBeats;
        const gStart = Math.max(0, Math.floor(absStart / beatStep));
        const gEnd = Math.min(numGridSteps, Math.max(gStart + 1, Math.ceil(absEnd / beatStep)));
        for (let g = gStart; g < gEnd; g++) {
          gridChromas[g][pc] += weight;
          gridChromas[g][(pc + 7) % 12] += weight * 0.2;
        }
      }
    });
  });

  // Estimate per-measure local tonal center (honors both mid-piece key signatures AND chromatic modulations!)
  const measures: ScoreMeasure[] = measureList.map((m, idx) => {
    // Accumulate a 5-bar local score chroma window (idx-1..idx+3, weighting current measure 1.4x),
    // staying strictly within the same printed key-signature segment so mid-piece key changes never bleed across barlines!
    const localChroma = new Array<number>(12).fill(0);
    const wStart = Math.max(0, idx - 1);
    const wEnd = Math.min(measureList.length - 1, idx + 3);
    for (let k = wStart; k <= wEnd; k++) {
      if (measureList[k].keyFifths !== m.keyFifths) continue;
      const w = k === idx ? 1.4 : 1.0;
      for (let c = 0; c < 12; c++) localChroma[c] += measureList[k].chromaAccum[c] * w;
    }

    // Detect if the window stays in the printed key signature or modulates cleanly
    const sigKey =
      m.keyFifths !== undefined
        ? estimateKeyFromChroma(localChroma, m.keyFifths, m.keyMode)
        : null;
    const freeKey = estimateKeyFromChroma(localChroma);

    // Check accidental density outside printed key signature to detect true modulations (e.g. A minor / G major / C minor)
    let localKeyRoot = sigKey?.root ?? freeKey.root;
    let localKeyLabel = sigKey?.keyLabel ?? freeKey.keyLabel;
    if (m.keyFifths !== undefined) {
      const majPc = ((m.keyFifths * 7) % 12 + 12) % 12;
      const diatonic = new Set([0, 2, 4, 5, 7, 9, 11].map((s) => (majPc + s) % 12));
      let totalE = 0;
      let outOfKeyE = 0;
      for (let c = 0; c < 12; c++) {
        totalE += localChroma[c];
        if (!diatonic.has(c)) outOfKeyE += localChroma[c];
      }
      // Require stronger chromatic evidence (>= 22%) when an explicit <mode> is printed on the score,
      // and >= 14% for unlabeled classical scores with internal modulations (e.g. Haydn G major / C minor)
      const modThresh = m.keyMode !== undefined ? 0.22 : 0.14;
      if (totalE > 0 && outOfKeyE / totalE >= modThresh) {
        localKeyRoot = freeKey.root;
        localKeyLabel = freeKey.keyLabel;
      } else if (m.keyMode === undefined) {
        // Check relative minor when printed fifths=0 and A-minor dominates
        const minPc = (majPc + 9) % 12;
        if (freeKey.root === NOTE_NAMES[minPc] && freeKey.keyLabel.includes('小調')) {
          localKeyRoot = freeKey.root;
          localKeyLabel = freeKey.keyLabel;
        }
      }
    }

    const isRestBar = m.totalNotes === 0;
    const isFinalBar = idx === measureList.length - 1;

    return {
      measureNumber: m.measureNumber,
      index: m.index,
      startBeat: m.startBeat,
      endBeat: m.endBeat,
      beatsPerMeasure: m.beatsPerMeasure,
      tempoBpm: m.tempoBpm,
      hasRit: m.hasRit || isRestBar || isFinalBar,
      hasAccel: m.hasAccel,
      isRestBar,
      localKeyRoot,
      localKeyLabel,
      dynamicMark: m.dynamicMark,
      expressionText: m.expressionText,
      expectedChroma: normalizeChroma(m.chromaAccum),
      expectedMidis: Array.from(m.midis).sort((a, b) => a - b),
      onsetBeats: Array.from(m.onsetBeatsSet).sort((a, b) => a - b),
      staccatoRatio: m.totalNotes > 0 ? m.staccatoNotes / m.totalNotes : 0,
    };
  });

  const beatChromas = gridChromas.map((vec, g) => ({
    beat: g * beatStep,
    measureNumber: gridMeasureNums[g],
    chroma: normalizeChroma(vec),
  }));

  // Build clear rehearsal sections for 1-click practice selection
  const sections: ScoreSection[] = [];
  const lastMeasureNum = measures[measures.length - 1]?.measureNumber ?? 1;
  if (rehearsalStarts.length >= 2) {
    rehearsalStarts.forEach((r, idx) => {
      const nextStart = rehearsalStarts[idx + 1]?.measureNumber;
      const endM = nextStart ? Math.max(r.measureNumber, nextStart - 1) : lastMeasureNum;
      sections.push({
        id: `sec-${idx}`,
        label: r.label,
        startMeasure: r.measureNumber,
        endMeasure: endM,
      });
    });
  } else if (measures.length > 0) {
    const chunk = measures.length <= 24 ? 8 : 16;
    for (let i = 0; i < measures.length; i += chunk) {
      const s = measures[i].measureNumber;
      const e = measures[Math.min(measures.length - 1, i + chunk - 1)].measureNumber;
      sections.push({
        id: `sec-${i}`,
        label: `段落 ${Math.floor(i / chunk) + 1}`,
        startMeasure: s,
        endMeasure: e,
      });
    }
  }

  return {
    title,
    composer,
    rawXml,
    partNames: partNames.length > 0 ? partNames : partEls.map((_, i) => `聲部 ${i + 1}`),
    totalMeasures: measures.length,
    totalBeats,
    defaultTempoBpm: measures[0]?.tempoBpm ?? 120,
    keyFifths,
    keyMode,
    measures,
    sections,
    notes: allNotes,
    beatChromas,
  };
}

/**
 * Slices a ParsedScore to just the chosen rehearsal measure range [startMeasure..endMeasure]
 * so DTW aligns ONLY the selected practice section with 100% precision!
 */
export function sliceParsedScore(
  score: ParsedScore,
  startMeasure: number,
  endMeasure: number
): ParsedScore {
  const measures = score.measures
    .filter((m) => m.measureNumber >= startMeasure && m.measureNumber <= endMeasure)
    .map((m, idx) => ({ ...m, index: idx }));
  if (measures.length === 0) return score;

  const beatOffset = measures[0].startBeat;
  const rebasedMeasures = measures.map((m) => ({
    ...m,
    startBeat: m.startBeat - beatOffset,
    endBeat: m.endBeat - beatOffset,
  }));
  const totalBeats = rebasedMeasures[rebasedMeasures.length - 1].endBeat;
  const beatChromas = score.beatChromas
    .filter((b) => b.measureNumber >= startMeasure && b.measureNumber <= endMeasure)
    .map((b) => ({ ...b, beat: b.beat - beatOffset }));

  return {
    ...score,
    totalMeasures: rebasedMeasures.length,
    totalBeats: Math.max(1, totalBeats),
    measures: rebasedMeasures,
    notes: score.notes.filter((n) => n.measureNumber >= startMeasure && n.measureNumber <= endMeasure),
    beatChromas,
  };
}
