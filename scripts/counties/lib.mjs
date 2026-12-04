import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));

export const repositoryRoot = path.resolve(scriptDirectory, '..', '..');
export const generatedRoot = path.join(repositoryRoot, 'generated', 'county-boundaries');
export const webMercatorMaximumLatitude = 85.05112878;

export const countySourceByVintage = {
  '2026': {
    sourceUrl: 'https://www2.census.gov/geo/tiger/TIGER2026/COUNTY/tl_2026_us_county.zip',
    archiveName: 'tl_2026_us_county.zip',
    sourceVintage: '2026-01-01',
    expectedCountyCount: 3144,
    // Artifact revision 2 adds state-border lines to every tile. Published data
    // is immutable, so it goes to its own prefix rather than overwriting the
    // revision 1 objects under us-county/2026-01-01.
    artifactRevision: 2,
    publishedPrefix: 'us-county/2026-01-01-r2',
  },
};

// The list intentionally contains only the 50 state FIPS codes plus the
// District of Columbia. It excludes territory codes such as 60, 66, 69, 72,
// and 78 rather than relying on names or a range comparison.
export const includedStateFips = new Set([
  '01', '02', '04', '05', '06', '08', '09', '10', '11', '12', '13', '15', '16',
  '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29',
  '30', '31', '32', '33', '34', '35', '36', '37', '38', '39', '40', '41', '42',
  '44', '45', '46', '47', '48', '49', '50', '51', '53', '54', '55', '56',
]);

// TopoJSON quantile() sorts vertex weights in descending order. Therefore a
// smaller quantile retains fewer vertices and produces a coarser geometry.
// These tiers are deliberately versioned in the generated manifest so their
// values can be tuned only by producing a new dataset.
export const qualityBuckets = [
  { name: 'quality-5', minimumZoom: 5, maximumZoom: 6, indexZoom: 4, weightQuantile: 0.003 },
  { name: 'quality-7', minimumZoom: 7, maximumZoom: 8, indexZoom: 5, weightQuantile: 0.01 },
  { name: 'quality-9', minimumZoom: 9, maximumZoom: 10, indexZoom: 6, weightQuantile: 0.03 },
  { name: 'quality-11', minimumZoom: 11, maximumZoom: 12, indexZoom: 7, weightQuantile: 0.07 },
  { name: 'quality-13', minimumZoom: 13, maximumZoom: 14, indexZoom: 8, weightQuantile: 0.15 },
  { name: 'quality-15', minimumZoom: 15, maximumZoom: 18, indexZoom: 9, weightQuantile: 0.4 },
];

export function parseArguments(argv) {
  const argumentsByName = new Map();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('-') || argument === '-') {
      throw new Error(`Unexpected argument: ${argument}`);
    }

    const name = argument.slice(argument.startsWith('--') ? 2 : 1);
    if (!name) {
      throw new Error(`Unexpected argument: ${argument}`);
    }
    const next = argv[index + 1];
    if (next == null || next.startsWith('-')) {
      argumentsByName.set(name, true);
      continue;
    }

    argumentsByName.set(name, next);
    index += 1;
  }

  return argumentsByName;
}

export function requiredArgument(argumentsByName, name) {
  const value = argumentsByName.get(name);
  if (value == null || value === true || value === '') {
    throw new Error(`Missing required --${name} argument.`);
  }
  return value;
}

export function resolveSource(vintage) {
  const source = countySourceByVintage[vintage];
  if (!source) {
    throw new Error(
      `Unsupported vintage "${vintage}". Add the source deliberately to scripts/counties/lib.mjs.`
    );
  }
  return source;
}

export function pathsForVintage(vintage) {
  const root = path.join(generatedRoot, vintage);
  return {
    root,
    sourceDirectory: path.join(root, 'source'),
    archivePath: path.join(root, 'source', resolveSource(vintage).archiveName),
    extractedDirectory: path.join(root, 'source', 'extracted'),
    artifactDirectory: path.join(root, 'artifacts'),
    tileDirectory: path.join(root, 'artifacts', 'tiles'),
    manifestPath: path.join(root, 'artifacts', 'manifest.json'),
    catalogPath: path.join(root, 'artifacts', 'catalog.json.gz'),
  };
}

export async function ensureDirectory(directory) {
  await fs.mkdir(directory, { recursive: true });
}

export async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function sha256File(filePath) {
  return sha256(await fs.readFile(filePath));
}

export async function writeJson(filePath, value) {
  await ensureDirectory(path.dirname(filePath));
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

export async function findFiles(directory, predicate) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const matches = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      matches.push(...(await findFiles(entryPath, predicate)));
    } else if (predicate(entryPath, entry)) {
      matches.push(entryPath);
    }
  }

  return matches;
}

export function normaliseLongitude(longitude) {
  let value = Number(longitude);
  while (value < -180) {
    value += 360;
  }
  while (value > 180) {
    value -= 360;
  }
  return value;
}

export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

export function longitudeToTileX(longitude, zoom) {
  const tileCount = 2 ** zoom;
  const boundedLongitude = clamp(longitude, -180, 180 - Number.EPSILON);
  return clamp(Math.floor(((boundedLongitude + 180) / 360) * tileCount), 0, tileCount - 1);
}

export function latitudeToTileY(latitude, zoom) {
  const tileCount = 2 ** zoom;
  const boundedLatitude = clamp(latitude, -webMercatorMaximumLatitude, webMercatorMaximumLatitude);
  const latitudeRadians = (boundedLatitude * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latitudeRadians) + 1 / Math.cos(latitudeRadians)) / Math.PI) / 2) *
    tileCount;
  return clamp(Math.floor(y), 0, tileCount - 1);
}

function collectCoordinates(coordinates, accumulator) {
  if (!Array.isArray(coordinates)) {
    return;
  }

  if (
    coordinates.length >= 2 &&
    typeof coordinates[0] === 'number' &&
    typeof coordinates[1] === 'number'
  ) {
    accumulator.longitudes.push(normaliseLongitude(coordinates[0]));
    accumulator.minimumLatitude = Math.min(accumulator.minimumLatitude, coordinates[1]);
    accumulator.maximumLatitude = Math.max(accumulator.maximumLatitude, coordinates[1]);
    return;
  }

  for (const coordinate of coordinates) {
    collectCoordinates(coordinate, accumulator);
  }
}

// Returns the smallest longitude coverage on a globe. A feature that crosses
// the anti-meridian is represented as two ordinary -180..180 segments.
function longitudeCoverageSegments(longitudes) {
  if (longitudes.length === 0) {
    return [];
  }

  const circularLongitudes = longitudes
    .map((longitude) => (longitude < 0 ? longitude + 360 : longitude))
    .sort((left, right) => left - right);

  let largestGap = -1;
  let largestGapIndex = 0;
  for (let index = 0; index < circularLongitudes.length; index += 1) {
    const current = circularLongitudes[index];
    const next =
      index === circularLongitudes.length - 1
        ? circularLongitudes[0] + 360
        : circularLongitudes[index + 1];
    const gap = next - current;
    if (gap > largestGap) {
      largestGap = gap;
      largestGapIndex = index;
    }
  }

  const start = circularLongitudes[(largestGapIndex + 1) % circularLongitudes.length];
  let end = circularLongitudes[largestGapIndex];
  if (end < start) {
    end += 360;
  }

  const rangesInZeroTo360 = end <= 360 ? [[start, end]] : [[start, 360], [0, end - 360]];
  const segments = [];

  for (const [rangeStart, rangeEnd] of rangesInZeroTo360) {
    if (rangeStart <= 180 && rangeEnd >= 180) {
      segments.push([rangeStart, 180]);
      if (rangeEnd > 180) {
        segments.push([-180, rangeEnd - 360]);
      }
    } else if (rangeStart > 180) {
      segments.push([rangeStart - 360, rangeEnd - 360]);
    } else {
      segments.push([rangeStart, rangeEnd]);
    }
  }

  return segments.filter(([west, east]) => east >= west);
}

export function featureCoverage(feature) {
  const accumulator = {
    longitudes: [],
    minimumLatitude: Number.POSITIVE_INFINITY,
    maximumLatitude: Number.NEGATIVE_INFINITY,
  };
  collectCoordinates(feature.geometry && feature.geometry.coordinates, accumulator);

  if (
    accumulator.longitudes.length === 0 ||
    !Number.isFinite(accumulator.minimumLatitude) ||
    !Number.isFinite(accumulator.maximumLatitude)
  ) {
    throw new Error(`Feature ${feature.properties && feature.properties.placeId} has no usable coordinates.`);
  }

  return {
    longitudeSegments: longitudeCoverageSegments(accumulator.longitudes),
    south: clamp(accumulator.minimumLatitude, -webMercatorMaximumLatitude, webMercatorMaximumLatitude),
    north: clamp(accumulator.maximumLatitude, -webMercatorMaximumLatitude, webMercatorMaximumLatitude),
  };
}

export function tileKeysForFeature(feature, indexZoom) {
  const coverage = featureCoverage(feature);
  const keys = new Set();

  const northTileY = latitudeToTileY(coverage.north, indexZoom);
  const southTileY = latitudeToTileY(coverage.south, indexZoom);

  for (const [west, east] of coverage.longitudeSegments) {
    const westTileX = longitudeToTileX(west, indexZoom);
    const eastTileX = longitudeToTileX(east, indexZoom);

    for (let tileX = westTileX; tileX <= eastTileX; tileX += 1) {
      for (let tileY = northTileY; tileY <= southTileY; tileY += 1) {
        keys.add(`x${tileX}/y${tileY}`);
      }
    }
  }

  return [...keys].sort();
}

export function tileObjectRelativePath(qualityBucket, tileKey) {
  return `${qualityBucket.name}/z${qualityBucket.indexZoom}/${tileKey}.geojson.gz`;
}

export function toCountyFeature(feature) {
  const properties = feature.properties || {};
  const stateFips = String(properties.STATEFP ?? properties.STATE ?? '').padStart(2, '0');
  const placeId = String(properties.GEOID ?? '');
  const name = String(properties.NAMELSAD ?? properties.NAME ?? '').trim();

  if (!includedStateFips.has(stateFips)) {
    return null;
  }
  if (!/^\d{5}$/.test(placeId)) {
    throw new Error(`County feature has an invalid GEOID: ${placeId || '(empty)'}.`);
  }
  if (!name) {
    throw new Error(`County feature ${placeId} has no name.`);
  }
  if (!feature.geometry || !['Polygon', 'MultiPolygon'].includes(feature.geometry.type)) {
    throw new Error(`County feature ${placeId} has unsupported geometry ${feature.geometry?.type}.`);
  }

  return {
    type: 'Feature',
    properties: { placeId, name, stateFips },
    geometry: feature.geometry,
  };
}
