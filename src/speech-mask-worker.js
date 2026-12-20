// Fil d'execution du masque de parole : isole ffmpeg et Silero VAD hors du fil
// principal et libere la session ONNX a la sortie du worker.
import { parentPort, workerData } from 'node:worker_threads';
import { computeSpeechMask } from './speech-mask.js';

const controller = new AbortController();
const onMessage = message => {
  if (message?.type === 'abort') controller.abort();
};
parentPort.on('message', onMessage);

try {
  const value = await computeSpeechMask(workerData.source, {
    index: workerData.index,
    ffmpeg: workerData.ffmpeg,
    cache: workerData.cache,
    timeout: workerData.timeout,
    signal: controller.signal,
  });
  parentPort.postMessage({ type: 'result', value });
} catch (error) {
  parentPort.postMessage({
    type: 'error',
    message: error?.message || String(error),
    name: error?.name,
    code: error?.code,
    status: error?.status,
  });
} finally {
  parentPort.off('message', onMessage);
  parentPort.close();
}
