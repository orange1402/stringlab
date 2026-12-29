/**
 * Built-in 16-measure Classical String Quartet Excerpt (C Major, Allegro, 4/4) in valid MusicXML 3.1.
 * Synchronized note-for-note with generateConservatoryDemoWav() so students can immediately test:
 * - m.1–4: Crisp C-Major Allegro spiccato theme (120 BPM)
 * - m.5–8: Expressive A-minor legato chord passage (upper voice intentionally slightly sharp in demo audio)
 * - m.9–12: Fast 16th-note running passage (intentionally rushes & uneven in demo audio)
 * - m.13–16: Bright C-Major recapitulation & final cadence
 */

const MIDI_TO_XML: Record<number, { step: string; alter?: number; octave: number }> = {
  48: { step: 'C', octave: 3 },
  50: { step: 'D', octave: 3 },
  52: { step: 'E', octave: 3 },
  53: { step: 'F', octave: 3 },
  55: { step: 'G', octave: 3 },
  57: { step: 'A', octave: 3 },
  59: { step: 'B', octave: 3 },
  60: { step: 'C', octave: 4 },
  62: { step: 'D', octave: 4 },
  64: { step: 'E', octave: 4 },
  65: { step: 'F', octave: 4 },
  67: { step: 'G', octave: 4 },
  68: { step: 'G', alter: 1, octave: 4 },
  69: { step: 'A', octave: 4 },
  71: { step: 'B', octave: 4 },
  72: { step: 'C', octave: 5 },
  74: { step: 'D', octave: 5 },
  76: { step: 'E', octave: 5 },
  77: { step: 'F', octave: 5 },
  79: { step: 'G', octave: 5 },
  81: { step: 'A', octave: 5 },
  83: { step: 'B', octave: 5 },
  84: { step: 'C', octave: 6 },
};

function xmlNote(midi: number, duration: number, type: string, staccato = false): string {
  const p = MIDI_TO_XML[midi] ?? { step: 'C', octave: 4 };
  const alterTag = p.alter ? `<alter>${p.alter}</alter>` : '';
  const artTag = staccato
    ? `<notations><articulations><staccato/></articulations></notations>`
    : '';
  return `<note><pitch><step>${p.step}</step>${alterTag}<octave>${p.octave}</octave></pitch><duration>${duration}</duration><type>${type}</type>${artTag}</note>`;
}

export function generateConservatoryDemoMusicXml(): string {
  // Divisions = 4 (16th note = 1, 8th = 2, quarter = 4, half = 8, whole = 16)
  const v1Measures: string[] = [
    // m.1-4: Bright C Major spiccato theme (quarter notes)
    [76, 72, 76, 72].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [79, 77, 76, 74].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [76, 72, 79, 81].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [79, 77, 76, 74].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),

    // m.5-8: Expressive A minor legato (whole notes)
    xmlNote(76, 16, 'whole'),
    xmlNote(77, 16, 'whole'),
    xmlNote(74, 16, 'whole'),
    xmlNote(76, 16, 'whole'),

    // m.9-12: Fast running 8th/16th passage
    [72, 74, 76, 77, 79, 81, 83, 84].map((m) => xmlNote(m, 2, 'eighth', true)).join(''),
    [83, 81, 79, 77, 76, 74, 72, 74].map((m) => xmlNote(m, 2, 'eighth', true)).join(''),
    [76, 79, 84, 83, 81, 79, 77, 76].map((m) => xmlNote(m, 2, 'eighth', true)).join(''),
    [74, 76, 77, 79, 81, 79, 77, 74].map((m) => xmlNote(m, 2, 'eighth', true)).join(''),

    // m.13-16: Bright Recapitulation & Cadence
    [76, 72, 76, 79].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [84, 83, 81, 79].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [76, 74, 76, 74].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    xmlNote(72, 16, 'whole'),
  ];

  const v2Measures: string[] = [
    [67, 64, 67, 64].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [71, 69, 67, 65].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [67, 64, 71, 72].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [71, 69, 67, 65].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),

    xmlNote(69, 16, 'whole'),
    xmlNote(69, 16, 'whole'),
    xmlNote(69, 16, 'whole'),
    xmlNote(68, 16, 'whole'),

    [64, 64, 67, 67].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [65, 65, 64, 64].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [67, 67, 69, 69].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [65, 65, 67, 67].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),

    [64, 60, 64, 67].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [72, 71, 69, 67].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [64, 62, 64, 62].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    xmlNote(64, 16, 'whole'),
  ];

  const celloMeasures: string[] = [
    [48, 48, 52, 52].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [55, 55, 50, 55].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [48, 48, 55, 53].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [55, 50, 52, 55].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),

    xmlNote(57, 16, 'whole'),
    xmlNote(53, 16, 'whole'),
    xmlNote(50, 16, 'whole'),
    xmlNote(52, 16, 'whole'),

    xmlNote(48, 8, 'half') + xmlNote(52, 8, 'half'),
    xmlNote(53, 8, 'half') + xmlNote(55, 8, 'half'),
    xmlNote(48, 8, 'half') + xmlNote(53, 8, 'half'),
    xmlNote(50, 8, 'half') + xmlNote(55, 8, 'half'),

    [48, 48, 52, 55].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [48, 52, 53, 55].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    [48, 50, 52, 55].map((m) => xmlNote(m, 4, 'quarter', true)).join(''),
    xmlNote(48, 16, 'whole'),
  ];

  const buildPart = (id: string, clefSign: string, clefLine: number, measures: string[], isFirst: boolean) => {
    const body = measures
      .map((content, idx) => {
        const num = idx + 1;
        const attrs =
          idx === 0
            ? `<attributes><divisions>4</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>${clefSign}</sign><line>${clefLine}</line></clef></attributes>`
            : '';
        let dir = '';
        if (isFirst && idx === 0) {
          dir = `<direction placement="above"><direction-type><words font-weight="bold">Allegro</words></direction-type><sound tempo="120"/></direction><direction placement="below"><direction-type><dynamics><mf/></dynamics></direction-type></direction>`;
        } else if (isFirst && idx === 4) {
          dir = `<direction placement="below"><direction-type><dynamics><p/></dynamics></direction-type></direction>`;
        } else if (isFirst && idx === 8) {
          dir = `<direction placement="below"><direction-type><dynamics><f/></dynamics></direction-type></direction>`;
        } else if (isFirst && idx === 12) {
          dir = `<direction placement="below"><direction-type><dynamics><f/></dynamics></direction-type></direction>`;
        }
        return `<measure number="${num}">${attrs}${dir}${content}</measure>`;
      })
      .join('');
    return `<part id="${id}">${body}</part>`;
  };

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <work><work-title>C 大調古典弦樂重奏示範曲（Allegro）</work-title></work>
  <identification><creator type="composer">StringLab 示範練習曲</creator></identification>
  <part-list>
    <score-part id="P1"><part-name>Violin I</part-name></score-part>
    <score-part id="P2"><part-name>Violin II</part-name></score-part>
    <score-part id="P3"><part-name>Cello</part-name></score-part>
  </part-list>
  ${buildPart('P1', 'G', 2, v1Measures, true)}
  ${buildPart('P2', 'G', 2, v2Measures, false)}
  ${buildPart('P3', 'F', 4, celloMeasures, false)}
</score-partwise>`;
}
