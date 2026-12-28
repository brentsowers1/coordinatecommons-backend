const assert = require('node:assert/strict');
const test = require('node:test');
const { gzipSync } = require('node:zlib');
const { createHandler } = require('./index.js');

const allowedOrigin = 'https://www.coordinatecommons.com';
const prefix = 'releases/2026-r1';

function manifest(limits = {}) {
  return {
    schemaVersion: 1,
    format: 'coordinatecommons-place-boundaries',
    release: '2026-r1',
    limits: { bufferRatio: 0.25, maximumTileObjects: 64, maximumResponseBytes: 4_000_000, ...limits },
    categories: {
      'us-state': {
        minimumZoom: 0,
        placeCount: 51,
        tiers: [
          { name: 'zoom-0', minimumZoom: 0, maximumZoom: 2, indexZoom: 0 },
          { name: 'zoom-3', minimumZoom: 3, maximumZoom: 4, indexZoom: 2 },
        ],
      },
    },
  };
}

function square(west, south) {
  return [[[west, south], [west + 1, south], [west + 1, south + 1], [west, south]]];
}

function tile(west) {
  return {
    fills: [{ type: 'Feature', properties: { placeId: '06' }, geometry: { type: 'MultiPolygon', coordinates: [square(west, 30)] } }],
    borders: [
      {
        type: 'Feature',
        properties: { placeIds: ['06', '32'], parentBorder: false },
        geometry: { type: 'MultiLineString', coordinates: [[[west, 30], [west, 31]]] },
      },
    ],
  };
}

/** S3 holding `objects` by key; any other key is missing. Records every key read. */
function fakeS3(objects) {
  const calls = [];
  return {
    calls,
    async send(command) {
      calls.push(command.input.Key);
      const body = objects[command.input.Key];
      if (!body) {
        throw Object.assign(new Error('missing'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      }
      return { Body: { transformToByteArray: async () => new Uint8Array(body) } };
    },
  };
}

function release({ manifestValue = manifest(), tiles = {} } = {}) {
  const objects = { [`${prefix}/manifest.json`]: Buffer.from(JSON.stringify(manifestValue)) };
  for (const [key, value] of Object.entries(tiles)) {
    objects[`${prefix}/us-state/tiles/${key}.json.gz`] = gzipSync(JSON.stringify(value));
  }
  return fakeS3(objects);
}

function createTestHandler(s3Client) {
  return createHandler({
    s3Client,
    environment: { BOUNDARY_BUCKET: 'bucket', BOUNDARY_RELEASE: '2026-r1', ALLOWED_ORIGINS: allowedOrigin },
  });
}

// At zoom 3 (tier zoom-3, index zoom 2) this viewport, padded by 25%, covers
// columns 0-1 and rows 1-2 of the 4x4 index grid.
const viewport = { west: '-135', south: '0', east: '-45', north: '40', zoom: '3' };

function event({ category = 'us-state', query = viewport, headers = { Origin: allowedOrigin } } = {}) {
  return {
    httpMethod: 'GET',
    headers,
    pathParameters: { placeCategory: category },
    queryStringParameters: query,
  };
}

function decode(result) {
  return JSON.parse(result.body);
}

test('rejects a missing or disallowed origin without reading S3', async () => {
  const s3 = release();
  const handler = createTestHandler(s3);

  for (const headers of [{}, { Origin: 'https://example.com' }]) {
    const result = await handler(event({ headers }));
    assert.equal(result.statusCode, 403);
    assert.equal(result.headers['Access-Control-Allow-Origin'], undefined);
  }
  assert.equal(s3.calls.length, 0);
});

test('joins each place and border across tiles into one GeoJSON response', async () => {
  const s3 = release({ tiles: { 'zoom-3/0/1': tile(-170), 'zoom-3/1/1': tile(-80) } });
  const handler = createTestHandler(s3);

  const result = await handler(event());

  assert.equal(result.statusCode, 200);
  assert.equal(result.headers['Content-Type'], 'application/geo+json');
  assert.equal(result.headers['Access-Control-Allow-Origin'], allowedOrigin);
  assert.deepEqual(s3.calls.slice(1).sort(), ['0/1', '0/2', '1/1', '1/2'].map((key) => `${prefix}/us-state/tiles/zoom-3/${key}.json.gz`));
  const body = decode(result);
  assert.deepEqual(body.features, [
    { type: 'Feature', properties: { placeId: '06' }, geometry: { type: 'MultiPolygon', coordinates: [square(-170, 30), square(-80, 30)] } },
  ]);
  assert.deepEqual(body.borders.features, [
    {
      type: 'Feature',
      properties: { placeIds: ['06', '32'], parentBorder: false },
      geometry: { type: 'MultiLineString', coordinates: [[[-170, 30], [-170, 31]], [[-80, 30], [-80, 31]]] },
    },
  ]);
  assert.equal(body.metadata.release, '2026-r1');
  assert.equal(body.metadata.minimumZoom, 3);
  assert.equal(body.metadata.maximumZoom, 4);
  // Coverage is the area of the whole tiles read.
  assert.deepEqual(body.metadata.coverage.longitudeSegments, [{ west: -180, east: 0 }]);
  assert.ok(Math.abs(body.metadata.coverage.north - 66.5132604) < 1e-6);
  assert.ok(Math.abs(body.metadata.coverage.south + 66.5132604) < 1e-6);
});

test('reuses the cached manifest and tiles, including missing ones', async () => {
  const s3 = release({ tiles: { 'zoom-3/0/1': tile(-170) } });
  const handler = createTestHandler(s3);

  const first = decode(await handler(event()));
  const callsAfterFirstRequest = s3.calls.length;
  const second = decode(await handler(event()));

  assert.equal(s3.calls.length, callsAfterFirstRequest);
  assert.deepEqual(second, first);
});

test('splits a view across the antimeridian into tiles on both sides', async () => {
  const s3 = release();
  const handler = createTestHandler(s3);

  const result = await handler(event({ query: { west: '170', south: '0', east: '-170', north: '40', zoom: '3' } }));

  assert.equal(result.statusCode, 200);
  assert.deepEqual(
    s3.calls.slice(1).map((key) => key.split('/').slice(-2)[0]).sort(),
    ['0', '0', '3', '3']
  );
  assert.deepEqual(decode(result).metadata.coverage.longitudeSegments, [
    { west: 90, east: 180 },
    { west: -180, east: -90 },
  ]);
});

test('returns 404 for a category the release does not have', async () => {
  const result = await createTestHandler(release())(event({ category: 'canada-state' }));

  assert.equal(result.statusCode, 404);
  assert.equal(result.headers['Access-Control-Allow-Origin'], allowedOrigin);
});

test('returns 400 for invalid bounds or zoom', async () => {
  const handler = createTestHandler(release());
  const invalid = [
    { ...viewport, west: undefined },
    { ...viewport, west: '' },
    { ...viewport, east: 'Infinity' },
    { ...viewport, east: '181' },
    { ...viewport, north: '86' },
    { ...viewport, south: '40' },
    { ...viewport, east: '-135' },
    { ...viewport, zoom: '3.5' },
  ];

  for (const query of invalid) {
    const result = await handler(event({ query }));
    assert.equal(result.statusCode, 400, JSON.stringify(query));
  }
  assert.equal((await handler(event({ query: null }))).statusCode, 400);
});

test('returns 422 for a zoom outside the category tiers', async () => {
  const result = await createTestHandler(release())(event({ query: { ...viewport, zoom: '5' } }));

  assert.equal(result.statusCode, 422);
  assert.match(result.body, /us-state boundaries are available from zoom 0 through 4/);
});

test('returns 422 before reading tiles when a view needs too many', async () => {
  const s3 = release({ manifestValue: manifest({ maximumTileObjects: 3 }) });

  const result = await createTestHandler(s3)(event());

  assert.equal(result.statusCode, 422);
  assert.deepEqual(s3.calls, [`${prefix}/manifest.json`]);
});

test('returns 422 when the response would exceed the byte limit', async () => {
  const s3 = release({ manifestValue: manifest({ maximumResponseBytes: 10 }), tiles: { 'zoom-3/0/1': tile(-170) } });

  const result = await createTestHandler(s3)(event());

  assert.equal(result.statusCode, 422);
  assert.match(result.body, /too much data/);
});

test('returns a safe 502 when the manifest is not for the configured release', async () => {
  const s3 = release({ manifestValue: { ...manifest(), release: '2026-r2' } });
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = await createTestHandler(s3)(event());

    assert.equal(result.statusCode, 502);
    assert.doesNotMatch(result.body, /releases\//);
  } finally {
    console.error = originalError;
  }
});
