/**
 * Filters a MusicXML document to a single chosen part (for crisp, spacious single-part sheet music)
 * or returns the full score when selectedPartIndex === 'all'.
 */
export function filterMusicXmlPart(rawXml: string, selectedPartIndex: number | 'all'): string {
  if (selectedPartIndex === 'all') return rawXml;

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawXml, 'application/xml');
  if (doc.querySelector('parsererror')) return rawXml;

  const scoreParts = Array.from(doc.querySelectorAll('part-list > score-part'));
  const parts = Array.from(doc.querySelectorAll('score-partwise > part'));
  if (parts.length <= 1) return rawXml;

  const safeIdx = Math.max(0, Math.min(parts.length - 1, selectedPartIndex));
  const keepId = parts[safeIdx]?.getAttribute('id');

  // Preserve rehearsal marks from Part 1 if user views Violin II / Viola / Cello!
  if (safeIdx !== 0 && parts[0]) {
    const p1Measures = Array.from(parts[0].querySelectorAll(':scope > measure'));
    const targetMeasures = Array.from(parts[safeIdx].querySelectorAll(':scope > measure'));
    p1Measures.forEach((p1m, i) => {
      const reh = p1m.querySelector('direction > direction-type > rehearsal')?.parentElement?.parentElement;
      if (reh && targetMeasures[i] && !targetMeasures[i].querySelector('rehearsal')) {
        targetMeasures[i].insertBefore(reh.cloneNode(true), targetMeasures[i].firstChild);
      }
    });
  }

  scoreParts.forEach((sp, idx) => {
    const spId = sp.getAttribute('id');
    if (keepId ? spId !== keepId : idx !== safeIdx) {
      sp.remove();
    }
  });

  parts.forEach((p, idx) => {
    if (idx !== safeIdx) {
      p.remove();
    }
  });

  return new XMLSerializer().serializeToString(doc);
}
