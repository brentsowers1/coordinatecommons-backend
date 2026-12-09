import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const generatedRoot = path.join(repositoryRoot, 'generated', 'boundaries');
export const sourceDirectory = path.join(generatedRoot, 'sources');

export const maximumLatitude = 85.0511287798066;

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function fileExists(filePath) {
  return fs.access(filePath).then(
    () => true,
    () => false
  );
}

export function roundCoordinate(value, decimals) {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

/**
 * Decimal places that keep coordinates within a tenth of a pixel at `zoom`.
 * Fewer digits make the responses smaller.
 */
export function decimalsForZoom(zoom) {
  return Math.max(1, Math.ceil(Math.log10((256 * 2 ** zoom) / 360)) + 1);
}

export function tileBounds(x, y, z) {
  const tileCount = 2 ** z;
  const latitude = (row) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / tileCount))) * 180) / Math.PI;
  return {
    west: (x / tileCount) * 360 - 180,
    east: ((x + 1) / tileCount) * 360 - 180,
    north: y === 0 ? maximumLatitude : latitude(y),
    south: y === tileCount - 1 ? -maximumLatitude : latitude(y + 1),
  };
}

/** Web Mercator position in pixels of the whole world at zoom 0 (256 px wide). */
export function mercatorPixel([longitude, latitude]) {
  const clamped = Math.max(-maximumLatitude, Math.min(maximumLatitude, latitude));
  const radians = (clamped * Math.PI) / 180;
  return [
    ((longitude + 180) / 360) * 256,
    ((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2) * 256,
  ];
}
