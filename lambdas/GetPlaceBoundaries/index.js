// GET /place-boundaries/{placeCategory}?west=&south=&east=&north=&zoom=
//
// Serves the boundary release built by scripts/boundaries/ (see
// docs/place-boundaries-design.md). The release's manifest supplies the
// categories, tiers and limits; this Lambda has no copy of its own.
const { GetObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { gunzipSync } = require('node:zlib');

const MANIFEST_FORMAT = 'coordinatecommons-place-boundaries';
const MAXIMUM_LATITUDE = 85.0511287798066;
const DEFAULT_ALLOWED_ORIGINS = [
  'https://coordinatecommons.com',
  'https://www.coordinatecommons.com',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];
// Uncompressed JSON size of the tiles kept between requests in a warm Lambda.
const TILE_CACHE_BYTES = 50_000_000;
// Counted for each cached tile, so cached missing tiles are not free.
const TILE_CACHE_ENTRY_BYTES = 100;

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function headerValue(headers, name) {
  const expected = name.toLowerCase();
  for (const [headerName, value] of Object.entries(headers || {})) {
    if (headerName.toLowerCase() === expected) {
      return value;
    }
  }
  return undefined;
}

function corsHeaders(origin) {
  return origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' };
}

function errorResponse(statusCode, message, origin) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
    body: JSON.stringify({ Error: message }),
  };
}

function parseConfig(environment) {
  const bucket = environment.BOUNDARY_BUCKET;
  const release = environment.BOUNDARY_RELEASE;
  if (!bucket || !release) {
    throw new Error('BOUNDARY_BUCKET and BOUNDARY_RELEASE must be configured.');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(release)) {
    throw new Error('BOUNDARY_RELEASE must be a plain release name.');
  }
  const allowedOrigins = new Set(
    (environment.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(','))
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
  );
  return { bucket, release, allowedOrigins };
}

function parseNumber(parameters, name) {
  const value = parameters[name];
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(number)) {
    throw new HttpError(400, `${name} must be a finite number.`);
  }
  return number;
}

function parseViewport(queryStringParameters) {
  const parameters = queryStringParameters || {};
  const west = parseNumber(parameters, 'west');
  const south = parseNumber(parameters, 'south');
  const east = parseNumber(parameters, 'east');
  const north = parseNumber(parameters, 'north');
  const zoom = parseNumber(parameters, 'zoom');
  if (!Number.isInteger(zoom)) {
    throw new HttpError(400, 'zoom must be an integer.');
  }
  if ([west, east].some((longitude) => longitude < -180 || longitude > 180)) {
    throw new HttpError(400, 'Longitudes must be between -180 and 180.');
  }
  if ([south, north].some((latitude) => latitude < -MAXIMUM_LATITUDE || latitude > MAXIMUM_LATITUDE)) {
    throw new HttpError(400, `Latitudes must be between -${MAXIMUM_LATITUDE} and ${MAXIMUM_LATITUDE}.`);
  }
  if (south >= north) {
    throw new HttpError(400, 'south must be less than north.');
  }
  if (west === east) {
    throw new HttpError(400, 'west and east must differ.');
  }
  return { west, south, east, north, zoom };
}

function selectTier(placeCategory, category, zoom) {
  const tier = category.tiers.find(({ minimumZoom, maximumZoom }) => zoom >= minimumZoom && zoom <= maximumZoom);
  if (!tier) {
    const first = category.tiers[0].minimumZoom;
    const last = category.tiers[category.tiers.length - 1].maximumZoom;
    throw new HttpError(422, `${placeCategory} boundaries are available from zoom ${first} through ${last}.`);
  }
  return tier;
}

// Web Mercator positions as fractions of the world: x from the antimeridian
// eastwards, y from the top of the map southwards.
function mercatorX(longitude) {
  return (longitude + 180) / 360;
}

function mercatorY(latitude) {
  const radians = (latitude * Math.PI) / 180;
  return (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2;
}

function tileLongitude(column, tileCount) {
  return (column / tileCount) * 360 - 180;
}

function tileLatitude(row, tileCount) {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / tileCount))) * 180) / Math.PI;
}

/**
 * The tiles at `indexZoom` under the viewport padded by `bufferRatio` on every
 * side (measured in map pixels, as the build sizes responses), and the area
 * those whole tiles cover. A viewport whose east is west of its west crosses
 * the antimeridian.
 */
function coveringTiles(viewport, indexZoom, bufferRatio, maximumTileObjects) {
  const tileCount = 2 ** indexZoom;
  const west = mercatorX(viewport.west);
  const east = mercatorX(viewport.east) + (viewport.east < viewport.west ? 1 : 0);
  const top = mercatorY(viewport.north);
  const bottom = mercatorY(viewport.south);
  const xPadding = (east - west) * bufferRatio;
  const yPadding = (bottom - top) * bufferRatio;

  // Columns are counted without wrapping, so they may run past either edge.
  let firstColumn = Math.floor((west - xPadding) * tileCount);
  let lastColumn = Math.ceil((east + xPadding) * tileCount) - 1;
  if (lastColumn - firstColumn + 1 >= tileCount) {
    firstColumn = 0;
    lastColumn = tileCount - 1;
  }
  const firstRow = Math.max(0, Math.floor((top - yPadding) * tileCount));
  const lastRow = Math.min(tileCount - 1, Math.ceil((bottom + yPadding) * tileCount) - 1);

  const tileObjects = (lastColumn - firstColumn + 1) * (lastRow - firstRow + 1);
  if (tileObjects > maximumTileObjects) {
    throw new HttpError(422, 'The requested map area is too large. Zoom in and try again.');
  }

  const columnRanges = [];
  if (firstColumn < 0) {
    columnRanges.push([firstColumn + tileCount, tileCount - 1], [0, lastColumn]);
  } else if (lastColumn >= tileCount) {
    columnRanges.push([firstColumn, tileCount - 1], [0, lastColumn - tileCount]);
  } else {
    columnRanges.push([firstColumn, lastColumn]);
  }

  const tiles = [];
  for (const [start, end] of columnRanges) {
    for (let x = start; x <= end; x += 1) {
      for (let y = firstRow; y <= lastRow; y += 1) {
        tiles.push(`${x}/${y}`);
      }
    }
  }
  return {
    tiles,
    coverage: {
      south: lastRow === tileCount - 1 ? -MAXIMUM_LATITUDE : tileLatitude(lastRow + 1, tileCount),
      north: firstRow === 0 ? MAXIMUM_LATITUDE : tileLatitude(firstRow, tileCount),
      longitudeSegments: columnRanges.map(([start, end]) => ({
        west: tileLongitude(start, tileCount),
        east: tileLongitude(end + 1, tileCount),
      })),
    },
  };
}

function appendAll(target, items) {
  for (const item of items) {
    target.push(item);
  }
}

/**
 * Joins the tiles' pieces: one MultiPolygon fill per place, and one
 * MultiLineString per border (the same places on both sides). Tiles never
 * repeat geometry, so nothing is de-duplicated. Cached tiles are not modified.
 */
function joinTiles(tiles) {
  const fills = new Map();
  const borders = new Map();
  for (const tile of tiles) {
    for (const { properties, geometry } of tile.fills) {
      if (!fills.has(properties.placeId)) {
        fills.set(properties.placeId, []);
      }
      appendAll(fills.get(properties.placeId), geometry.coordinates);
    }
    for (const { properties, geometry } of tile.borders) {
      const key = `${properties.placeIds.join(',')}|${properties.parentBorder}`;
      if (!borders.has(key)) {
        borders.set(key, { properties, coordinates: [] });
      }
      appendAll(borders.get(key).coordinates, geometry.coordinates);
    }
  }
  const byKey = ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0);
  return {
    fills: [...fills].sort(byKey).map(([placeId, coordinates]) => ({
      type: 'Feature',
      properties: { placeId },
      geometry: { type: 'MultiPolygon', coordinates },
    })),
    borders: [...borders].sort(byKey).map(([, { properties, coordinates }]) => ({
      type: 'Feature',
      properties: { placeIds: properties.placeIds, parentBorder: properties.parentBorder },
      geometry: { type: 'MultiLineString', coordinates },
    })),
  };
}

function isMissingS3Object(error) {
  return error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404;
}

function createHandler({ s3Client = new S3Client({}), environment = process.env } = {}) {
  const config = parseConfig(environment);
  const prefix = `releases/${config.release}`;
  // The release is immutable, so the manifest never changes for this Lambda.
  let manifest = null;
  // Least recently used first. Missing tiles are cached as empty.
  const tileCache = new Map();
  let tileCacheBytes = 0;

  async function readObject(key) {
    const response = await s3Client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
    return Buffer.from(await response.Body.transformToByteArray());
  }

  async function getManifest() {
    if (!manifest) {
      const value = JSON.parse((await readObject(`${prefix}/manifest.json`)).toString('utf8'));
      if (value.schemaVersion !== 1 || value.format !== MANIFEST_FORMAT || value.release !== config.release) {
        throw new Error(`${prefix}/manifest.json is not a supported place-boundaries manifest.`);
      }
      manifest = value;
    }
    return manifest;
  }

  function cacheTile(key, tile, bytes) {
    tileCache.set(key, { tile, bytes });
    tileCacheBytes += bytes;
    for (const [oldestKey, oldest] of tileCache) {
      if (tileCacheBytes <= TILE_CACHE_BYTES) {
        break;
      }
      tileCache.delete(oldestKey);
      tileCacheBytes -= oldest.bytes;
    }
  }

  async function getTile(key) {
    const cached = tileCache.get(key);
    if (cached) {
      tileCache.delete(key);
      tileCache.set(key, cached);
      return cached.tile;
    }
    let tile = { fills: [], borders: [] };
    let bytes = TILE_CACHE_ENTRY_BYTES;
    try {
      const json = gunzipSync(await readObject(key));
      tile = JSON.parse(json.toString('utf8'));
      bytes += json.length;
    } catch (error) {
      if (!isMissingS3Object(error)) {
        throw error;
      }
    }
    if (!Array.isArray(tile.fills) || !Array.isArray(tile.borders)) {
      throw new Error(`${key} is not a place-boundaries tile.`);
    }
    cacheTile(key, tile, bytes);
    return tile;
  }

  return async function handler(event) {
    const origin = headerValue(event.headers, 'origin');
    const allowedOrigin = origin && config.allowedOrigins.has(origin) ? origin : null;
    if (!allowedOrigin) {
      return errorResponse(403, 'Request origin is not allowed.');
    }
    const method = event.httpMethod || event.requestContext?.http?.method;
    if (method !== 'GET') {
      return errorResponse(405, 'Method not allowed.', allowedOrigin);
    }

    try {
      const { categories, limits } = await getManifest();
      const placeCategory = event.pathParameters?.placeCategory;
      if (typeof placeCategory !== 'string' || !Object.hasOwn(categories, placeCategory)) {
        throw new HttpError(404, 'Unknown place category.');
      }
      const viewport = parseViewport(event.queryStringParameters);
      const tier = selectTier(placeCategory, categories[placeCategory], viewport.zoom);
      const { tiles, coverage } = coveringTiles(viewport, tier.indexZoom, limits.bufferRatio, limits.maximumTileObjects);

      const tileDirectory = `${prefix}/${placeCategory}/tiles/${tier.name}`;
      const { fills, borders } = joinTiles(await Promise.all(tiles.map((tile) => getTile(`${tileDirectory}/${tile}.json.gz`))));
      const body = JSON.stringify({
        type: 'FeatureCollection',
        features: fills,
        borders: { type: 'FeatureCollection', features: borders },
        metadata: {
          release: config.release,
          minimumZoom: tier.minimumZoom,
          maximumZoom: tier.maximumZoom,
          coverage,
        },
      });
      if (Buffer.byteLength(body, 'utf8') > limits.maximumResponseBytes) {
        throw new HttpError(422, 'The requested map area returns too much data. Zoom in and try again.');
      }

      // Plain JSON; API Gateway compresses it for clients that accept gzip.
      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/geo+json',
          'Cache-Control': 'public, max-age=300',
          ...corsHeaders(allowedOrigin),
        },
        body,
      };
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(error.statusCode, error.message, allowedOrigin);
      }
      console.error('Unable to load place boundaries', error);
      return errorResponse(502, 'Boundary data is temporarily unavailable. Please try again.', allowedOrigin);
    }
  };
}

let defaultHandler;

async function handler(event) {
  if (!defaultHandler) {
    defaultHandler = createHandler();
  }
  return defaultHandler(event);
}

module.exports = { handler, createHandler };
