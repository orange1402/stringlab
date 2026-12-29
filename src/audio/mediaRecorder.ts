/**
 * Cross-browser MediaRecorder helper (Chrome, Edge, Firefox, macOS/iPadOS/iOS Safari).
 * Prevents empty/wrong MIME types (e.g. forcing audio/webm on Safari which outputs audio/mp4)
 * and guarantees MediaStream microphone tracks are released cleanly on abort/unmount.
 */

const PREFERRED_AUDIO_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
];

export function pickSupportedAudioMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  for (const mime of PREFERRED_AUDIO_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // ignore unsupported query
    }
  }
  return undefined;
}

export function createCrossBrowserRecorder(stream: MediaStream): {
  recorder: MediaRecorder;
  mimeType: string;
} {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('此瀏覽器不支援網頁錄音功能，請改用 Chrome / Safari 最新版或直接上傳音檔。');
  }
  const preferred = pickSupportedAudioMimeType();
  let recorder: MediaRecorder;
  if (preferred) {
    try {
      recorder = new MediaRecorder(stream, { mimeType: preferred });
    } catch {
      recorder = new MediaRecorder(stream);
    }
  } else {
    recorder = new MediaRecorder(stream);
  }
  const mimeType = recorder.mimeType || preferred || '';
  return { recorder, mimeType };
}

/**
 * Immediately aborts an active recording and releases all microphone hardware tracks
 * without triggering the normal onstop analysis callback.
 */
export function abortRecorder(
  recorder: MediaRecorder | null,
  stream: MediaStream | null
): void {
  if (recorder) {
    try {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    } catch {
      // ignore
    }
  }
  if (stream) {
    try {
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      // ignore
    }
  }
}
