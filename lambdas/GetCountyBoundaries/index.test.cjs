const assert = require('node:assert/strict');
const test = require('node:test');
const { gzipSync } = require('node:zlib');
const { createHandler, __private } = require('./index.js');

const allowedOrigin = 'https://www.coordinatecommons.com';

function manifest() {
  return {
    schemaVersion: 1,
    format: 'coordinatecommons-us-county-boundaries',
    placeCategory: 'us-county',
    vintage: '2026-01-01',
    qualityBuckets: [
      {
        name: 'quality-5',
        minimumZoom: 5,
        maximumZoom: 18,
        indexZoom: 4,
      },
    ],
  };
}

function countyFeature(placeId, name) {
  return {
    type: 'Feature',
    properties: { placeId, name, stateFips: '06' },
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [-123, 37],
          [-122, 37],
          [-122, 38],
          [-123, 38],
          [-123, 37],
        ],
      ],
    },
  };
}

function stateBoundaryFeature(id, coordinates) {
  return {
    type: 'Feature',
    properties: { id, stateFips: ['06', '41'] },
    geometry: { type: 'LineString', coordinates },
  };
}

function createFakeS3({ manifestValue = manifest(), tileValue } = {}) {
  const calls = [];
  const tile = tileValue || {
    type: 'FeatureCollection',
    features: [countyFeature('06075', 'San Francisco County'), countyFeature('06075', 'San Francisco County')],
  };

  return {
    calls,
    async send(command) {
      calls.push(command.input.Key);
      if (command.input.Key.endsWith('/manifest.json')) {
        return { Body: Buffer.from(JSON.stringify(manifestValue)) };
      }
      if (command.input.Key.endsWith('.geojson.gz')) {
        return { Body: gzipSync(Buffer.from(JSON.stringify(tile))) };
      }
      throw Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
    },
  };
}

function createTestHandler(s3Client, overrides = {}) {
  return createHandler({
    s3Client,
    environment: {
      BOUNDARY_BUCKET: 'coordinatecommons-boundaries',
      BOUNDARY_PREFIX: 'us-county/2026-01-01',
      ALLOWED_ORIGINS: allowedOrigin,
      MAX_TILE_OBJECTS: '32',
      MAX_RESPONSE_BYTES: '1500000',
      ...overrides,
    },
  });
}

function getEvent(overrides = {}) {
  return {
    httpMethod: 'GET',
    headers: { Origin: allowedOrigin },
    queryStringParameters: {
      west: '-123',
      south: '37',
      east: '-122',
      north: '38',
      zoom: '5',
    },
    ...overrides,
  };
}

test('rejects a regular request without an allowed application origin', async () => {
  const s3 = createFakeS3();
  const handler = createTestHandler(s3);

  const result = await handler(getEvent({ headers: {} }));

  assert.equal(result.statusCode, 403);
  assert.equal(s3.calls.length, 0);
});

test('handles CORS preflight only for an allowed origin', async () => {
  const handler = createTestHandler(createFakeS3());

  const result = await handler(getEvent({ httpMethod: 'OPTIONS', queryStringParameters: null }));

  assert.equal(result.statusCode, 204);
  assert.equal(result.headers['Access-Control-Allow-Origin'], allowedOrigin);
  assert.equal(result.headers['Access-Control-Allow-Methods'], 'GET,OPTIONS');
});

test('returns deduplicated GeoJSON with buffered-coverage metadata', async () => {
  const s3 = createFakeS3();
  const handler = createTestHandler(s3);

  const result = await handler(getEvent());
  const body = JSON.parse(result.body);

  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['Content-Type'], 'application/geo+json');
  assert.equal(result.headers['Access-Control-Allow-Origin'], allowedOrigin);
  assert.equal(body.type, 'FeatureCollection');
  assert.equal(body.features.length, 1);
  assert.equal(body.features[0].properties.placeId, '06075');
  assert.equal(body.metadata.vintage, '2026-01-01');
  assert.equal(body.metadata.qualityBucket, 'quality-5');
  assert.ok(body.metadata.coverage.south < 37);
  assert.ok(body.metadata.coverage.north > 38);
});

test('returns deduplicated state boundaries from the county tiles', async () => {
  const border = stateBoundaryFeature('06-41/0/0', [[-123, 37], [-122, 37]]);
  const otherBorder = stateBoundaryFeature('06-41/0/1', [[-122, 37], [-121, 37]]);
  const s3 = createFakeS3({
    tileValue: {
      type: 'FeatureCollection',
      features: [countyFeature('06075', 'San Francisco County')],
      stateBoundaries: {
        type: 'FeatureCollection',
        features: [otherBorder, border, border],
      },
    },
  });
  const handler = createTestHandler(s3);

  const body = JSON.parse((await handler(getEvent())).body);

  assert.equal(body.stateBoundaries.type, 'FeatureCollection');
  assert.deepEqual(
    body.stateBoundaries.features.map((feature) => feature.properties.id),
    ['06-41/0/0', '06-41/0/1']
  );
  assert.deepEqual(body.stateBoundaries.features[0].geometry.coordinates, [[-123, 37], [-122, 37]]);
});

test('returns no state boundaries for tiles published without them', async () => {
  const handler = createTestHandler(createFakeS3());

  const result = await handler(getEvent());
  const body = JSON.parse(result.body);

  assert.equal(result.statusCode, 200);
  assert.deepEqual(body.stateBoundaries, { type: 'FeatureCollection', features: [] });
});

test('reuses manifest and tile cache for an unchanged request', async () => {
  const s3 = createFakeS3();
  const handler = createTestHandler(s3);

  await handler(getEvent());
  const callsAfterFirstRequest = s3.calls.length;
  await handler(getEvent());

  assert.equal(s3.calls.length, callsAfterFirstRequest);
});

test('rejects requests below the supported county zoom', async () => {
  const s3 = createFakeS3();
  const handler = createTestHandler(s3);

  const result = await handler(
    getEvent({ queryStringParameters: { west: '-123', south: '37', east: '-122', north: '38', zoom: '4' } })
  );

  assert.equal(result.statusCode, 422);
  assert.match(result.body, /zoom level 5 through 18/);
});

test('rejects oversized map extents before reading S3 data', async () => {
  const s3 = createFakeS3();
  const handler = createTestHandler(s3);

  const result = await handler(
    getEvent({ queryStringParameters: { west: '-130', south: '20', east: '-20', north: '45', zoom: '5' } })
  );

  assert.equal(result.statusCode, 422);
  assert.equal(s3.calls.length, 0);
});

test('rejects a response that exceeds its configured byte budget', async () => {
  const s3 = createFakeS3();
  const handler = createTestHandler(s3, { MAX_RESPONSE_BYTES: '10' });

  const result = await handler(getEvent());

  assert.equal(result.statusCode, 422);
  assert.match(result.body, /too much data/);
});

test('splits a buffered anti-meridian range into ordinary longitude segments', () => {
  const segments = __private.splitLongitudeRange(170, 200);

  assert.deepEqual(segments, [
    [170, 180],
    [-180, -160],
  ]);
});
