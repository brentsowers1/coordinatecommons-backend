const { GetObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { gunzipSync } = require('node:zlib');

const MAX_WEB_MERCATOR_LATITUDE = 85.05112878;
const DEFAULT_ALLOWED_ORIGINS = [
  'https://coordinatecommons.com',
  'https://www.coordinatecommons.com',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function parseInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number)) {
    throw new HttpError(400, `${name} must be an integer.`);
  }
  return number;
}

function parseFiniteNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new HttpError(400, `${name} must be a finite number.`);
  }
  return number;
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function longitudeToTileX(longitude, zoom) {
  const tileCount = 2 ** zoom;
  const boundedLongitude = clamp(longitude, -180, 180 - Number.EPSILON);
  return clamp(Math.floor(((boundedLongitude + 180) / 360) * tileCount), 0, tileCount - 1);
}

function latitudeToTileY(latitude, zoom) {
  const tileCount = 2 ** zoom;
  const boundedLatitude = clamp(latitude, -MAX_WEB_MERCATOR_LATITUDE, MAX_WEB_MERCATOR_LATITUDE);
  const latitudeRadians = (boundedLatitude * Math.PI) / 180;
  const y =
    ((1 - Math.log(Math.tan(latitudeRadians) + 1 / Math.cos(latitudeRadians)) / Math.PI) / 2) *
    tileCount;
  return clamp(Math.floor(y), 0, tileCount - 1);
}

function splitLongitudeRange(west, east) {
  let normalizedWest = west;
  let normalizedEast = east;

  while (normalizedWest < -180) {
    normalizedWest += 360;
    normalizedEast += 360;
  }
  while (normalizedWest >= 180) {
    normalizedWest -= 360;
    normalizedEast -= 360;
  }

  if (normalizedEast <= 180) {
    return [[normalizedWest, normalizedEast]];
  }

  return [
    [normalizedWest, 180],
    [-180, normalizedEast - 360],
  ];
}

function headerValue(headers, name) {
  if (!headers) {
    return undefined;
  }

  const expected = name.toLowerCase();
  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() === expected) {
      return value;
    }
  }
  return undefined;
}

function errorResponse(statusCode, message, origin) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  };
  if (origin) {
    Object.assign(headers, corsHeaders(origin));
  }

  return {
    statusCode,
    headers,
    body: JSON.stringify({ Error: message }),
  };
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function parseConfig(environment) {
  const bucket = environment.BOUNDARY_BUCKET;
  const prefix = environment.BOUNDARY_PREFIX;
  if (!bucket || !prefix) {
    throw new Error('BOUNDARY_BUCKET and BOUNDARY_PREFIX must be configured.');
  }

  const allowedOrigins = new Set(
    (environment.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS.join(','))
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
  );

  const maximumTileObjects = Number(environment.MAX_TILE_OBJECTS || 32);
  const maximumResponseBytes = Number(environment.MAX_RESPONSE_BYTES || 1_500_000);
  const manifestCacheTtlMs = Number(environment.MANIFEST_CACHE_TTL_MS || 300_000);
  const tileCacheEntries = Number(environment.TILE_CACHE_ENTRIES || 64);
  const maximumLongitudeSpan = Number(environment.MAX_LONGITUDE_SPAN || 90);
  const maximumLatitudeSpan = Number(environment.MAX_LATITUDE_SPAN || 60);

  for (const [name, value] of Object.entries({
    maximumTileObjects,
    maximumResponseBytes,
    manifestCacheTtlMs,
    tileCacheEntries,
    maximumLongitudeSpan,
    maximumLatitudeSpan,
  })) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Invalid ${name} configuration.`);
    }
  }

  return {
    bucket,
    prefix: prefix.replace(/^\/+|\/+$/g, ''),
    allowedOrigins,
    maximumTileObjects: Math.floor(maximumTileObjects),
    maximumResponseBytes: Math.floor(maximumResponseBytes),
    manifestCacheTtlMs: Math.floor(manifestCacheTtlMs),
    tileCacheEntries: Math.floor(tileCacheEntries),
    maximumLongitudeSpan,
    maximumLatitudeSpan,
  };
}

function parseRequest(queryStringParameters, config) {
  const parameters = queryStringParameters || {};
  const west = parseFiniteNumber(parameters.west, 'west');
  const south = parseFiniteNumber(parameters.south, 'south');
  const east = parseFiniteNumber(parameters.east, 'east');
  const north = parseFiniteNumber(parameters.north, 'north');
  const zoom = parseInteger(parameters.zoom, 'zoom');

  if (west < -180 || west > 180 || east < -180 || east > 180) {
    throw new HttpError(400, 'Longitude values must be between -180 and 180.');
  }
  if (
    south < -MAX_WEB_MERCATOR_LATITUDE ||
    south > MAX_WEB_MERCATOR_LATITUDE ||
    north < -MAX_WEB_MERCATOR_LATITUDE ||
    north > MAX_WEB_MERCATOR_LATITUDE
  ) {
    throw new HttpError(400, 'Latitude values are outside the supported map range.');
  }
  if (south >= north) {
    throw new HttpError(400, 'south must be less than north.');
  }

  const longitudeSpan = east >= west ? east - west : east + 360 - west;
  const latitudeSpan = north - south;
  if (longitudeSpan <= 0 || longitudeSpan > config.maximumLongitudeSpan) {
    throw new HttpError(422, 'The requested map width is too large. Zoom in and try again.');
  }
  if (latitudeSpan > config.maximumLatitudeSpan) {
    throw new HttpError(422, 'The requested map height is too large. Zoom in and try again.');
  }

  const longitudePadding = longitudeSpan * 0.25;
  const latitudePadding = latitudeSpan * 0.25;
  const bufferedSouth = clamp(south - latitudePadding, -MAX_WEB_MERCATOR_LATITUDE, MAX_WEB_MERCATOR_LATITUDE);
  const bufferedNorth = clamp(north + latitudePadding, -MAX_WEB_MERCATOR_LATITUDE, MAX_WEB_MERCATOR_LATITUDE);
  const longitudeSegments = splitLongitudeRange(west - longitudePadding, west + longitudeSpan + longitudePadding);

  return {
    zoom,
    coverage: {
      south: bufferedSouth,
      north: bufferedNorth,
      longitudeSegments: longitudeSegments.map(([segmentWest, segmentEast]) => ({
        west: segmentWest,
        east: segmentEast,
      })),
    },
  };
}

function selectQualityBucket(manifest, zoom) {
  if (!manifest || !Array.isArray(manifest.qualityBuckets)) {
    throw new Error('County-boundary manifest does not contain quality buckets.');
  }

  const qualityBucket = manifest.qualityBuckets.find(
    (candidate) => zoom >= candidate.minimumZoom && zoom <= candidate.maximumZoom
  );
  if (!qualityBucket) {
    throw new HttpError(422, 'County boundaries are available only from zoom level 5 through 18.');
  }
  if (!Number.isInteger(qualityBucket.indexZoom)) {
    throw new Error('County-boundary manifest has an invalid index zoom.');
  }
  return qualityBucket;
}

function tileKeysForCoverage(coverage, indexZoom) {
  const northTileY = latitudeToTileY(coverage.north, indexZoom);
  const southTileY = latitudeToTileY(coverage.south, indexZoom);
  const keys = new Set();

  for (const segment of coverage.longitudeSegments) {
    const westTileX = longitudeToTileX(segment.west, indexZoom);
    const eastTileX = longitudeToTileX(segment.east, indexZoom);
    for (let tileX = westTileX; tileX <= eastTileX; tileX += 1) {
      for (let tileY = northTileY; tileY <= southTileY; tileY += 1) {
        keys.add(`x${tileX}/y${tileY}`);
      }
    }
  }

  return [...keys].sort();
}

async function bodyToBuffer(body) {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (body && typeof body.transformToByteArray === 'function') {
    return Buffer.from(await body.transformToByteArray());
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const chunk of body) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('S3 returned an unreadable response body.');
}

function isMissingS3Object(error) {
  return (
    error &&
    (error.name === 'NoSuchKey' || error.Code === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404)
  );
}

function createHandler({
  s3Client = new S3Client({}),
  environment = process.env,
  now = () => Date.now(),
} = {}) {
  const config = parseConfig(environment);
  let manifestCache = null;
  const tileCache = new Map();

  function putTileInCache(key, value) {
    if (tileCache.has(key)) {
      tileCache.delete(key);
    }
    tileCache.set(key, value);
    while (tileCache.size > config.tileCacheEntries) {
      tileCache.delete(tileCache.keys().next().value);
    }
  }

  async function readObject(key) {
    const response = await s3Client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
    return bodyToBuffer(response.Body);
  }

  async function getManifest() {
    if (manifestCache && now() < manifestCache.expiresAt) {
      return manifestCache.value;
    }

    const key = `${config.prefix}/manifest.json`;
    const body = await readObject(key);
    const manifest = JSON.parse(body.toString('utf8'));
    if (
      manifest.schemaVersion !== 1 ||
      manifest.format !== 'coordinatecommons-us-county-boundaries' ||
      manifest.placeCategory !== 'us-county'
    ) {
      throw new Error('County-boundary manifest is not a supported artifact.');
    }

    manifestCache = {
      value: manifest,
      expiresAt: now() + config.manifestCacheTtlMs,
    };
    return manifest;
  }

  async function getTile(qualityBucket, tileKey) {
    const relativePath = `${qualityBucket.name}/z${qualityBucket.indexZoom}/${tileKey}.geojson.gz`;
    const cacheKey = `${qualityBucket.name}/${tileKey}`;
    if (tileCache.has(cacheKey)) {
      const cached = tileCache.get(cacheKey);
      tileCache.delete(cacheKey);
      tileCache.set(cacheKey, cached);
      return cached;
    }

    try {
      const compressed = await readObject(`${config.prefix}/tiles/${relativePath}`);
      const tile = JSON.parse(gunzipSync(compressed).toString('utf8'));
      if (tile.type !== 'FeatureCollection' || !Array.isArray(tile.features)) {
        throw new Error(`County-boundary tile ${relativePath} is invalid.`);
      }
      putTileInCache(cacheKey, tile);
      return tile;
    } catch (error) {
      if (isMissingS3Object(error)) {
        return null;
      }
      throw error;
    }
  }

  return async function handler(event) {
    const method = event.httpMethod || event.requestContext?.http?.method || 'GET';
    const origin = headerValue(event.headers, 'origin');
    const allowedOrigin = origin && config.allowedOrigins.has(origin) ? origin : null;

    if (method === 'OPTIONS') {
      if (!allowedOrigin) {
        return errorResponse(403, 'Request origin is not allowed.');
      }
      return { statusCode: 204, headers: corsHeaders(allowedOrigin), body: '' };
    }

    if (method !== 'GET') {
      return errorResponse(405, 'Method not allowed.', allowedOrigin);
    }
    if (!allowedOrigin) {
      return errorResponse(403, 'Request origin is not allowed.');
    }

    try {
      const request = parseRequest(event.queryStringParameters, config);
      const manifest = await getManifest();
      const qualityBucket = selectQualityBucket(manifest, request.zoom);
      const tileKeys = tileKeysForCoverage(request.coverage, qualityBucket.indexZoom);
      if (tileKeys.length > config.maximumTileObjects) {
        throw new HttpError(422, 'The requested map area is too large. Zoom in and try again.');
      }

      const tiles = await Promise.all(tileKeys.map((tileKey) => getTile(qualityBucket, tileKey)));
      const featuresByPlaceId = new Map();
      const stateBoundariesById = new Map();
      for (const tile of tiles) {
        if (!tile) {
          continue;
        }
        for (const feature of tile.features) {
          const placeId = feature && feature.properties && feature.properties.placeId;
          if (typeof placeId === 'string' && !featuresByPlaceId.has(placeId)) {
            featuresByPlaceId.set(placeId, feature);
          }
        }
        // Tiles published before state borders were added have no
        // stateBoundaries member; they simply contribute no borders.
        const stateBoundaries = tile.stateBoundaries && tile.stateBoundaries.features;
        for (const feature of Array.isArray(stateBoundaries) ? stateBoundaries : []) {
          const id = feature && feature.properties && feature.properties.id;
          if (typeof id === 'string' && !stateBoundariesById.has(id)) {
            stateBoundariesById.set(id, feature);
          }
        }
      }

      const responseBody = {
        type: 'FeatureCollection',
        features: [...featuresByPlaceId.values()].sort((left, right) =>
          left.properties.placeId.localeCompare(right.properties.placeId)
        ),
        // Borders between states, cut from the same arcs as the county
        // polygons so they lie exactly on county borders.
        stateBoundaries: {
          type: 'FeatureCollection',
          features: [...stateBoundariesById.values()].sort((left, right) =>
            left.properties.id.localeCompare(right.properties.id)
          ),
        },
        metadata: {
          vintage: manifest.vintage,
          qualityBucket: qualityBucket.name,
          coverage: request.coverage,
        },
      };
      const body = JSON.stringify(responseBody);
      if (Buffer.byteLength(body, 'utf8') > config.maximumResponseBytes) {
        throw new HttpError(422, 'The requested map area returns too much data. Zoom in and try again.');
      }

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
      console.error('Unable to load county boundaries', error);
      return errorResponse(502, 'County boundary data is temporarily unavailable. Please try again.', allowedOrigin);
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

module.exports = {
  handler,
  createHandler,
  __private: {
    parseConfig,
    parseRequest,
    selectQualityBucket,
    tileKeysForCoverage,
    splitLongitudeRange,
  },
};
