// Fil d'execution OCR PGS : isole l'extraction ffmpeg et les sessions ONNX hors
// du fil principal et libere la memoire native a la sortie du worker.
import { parentPort, workerData } from 'node:worker_threads';
import { runOcrSubtitleTrack, releaseSessions } from './pgs-ocr.js';

try {
  const value = await runOcrSubtitleTrack(workerData.source, workerData.ordinal, {
    temporaryDirectory: workerData.temporaryDirectory,
    duration: workerData.duration,
    ffmpeg: workerData.ffmpeg,
    timeout: workerData.timeout,
    onProgress: (done, total) => parentPort.postMessage({ type: 'progress', done, total }),
  });
  parentPort.postMessage({ type: 'result', value });
} catch (error) {
  parentPort.postMessage({
    type: 'error',
    message: error?.message || String(error),
    status: error?.status,
  });
} finally {
  await releaseSessions();
}
