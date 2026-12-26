// Tables de gamut et de dither calculées hors du fil principal, voir prepareTables().
import { pipeline } from './color-renderer.js';

self.onmessage = ({ data: { matrices, min, max } }) => {
  const gamut = pipeline.gamutLut(matrices, min, max), noise = pipeline.blueNoise(64);
  self.postMessage({ gamut, noise }, [gamut.buffer, noise.buffer]);
};
