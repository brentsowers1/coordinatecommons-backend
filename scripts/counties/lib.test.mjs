import assert from 'node:assert/strict';
import test from 'node:test';
import {
  featureCoverage,
  includedStateFips,
  parseArguments,
  qualityBuckets,
  tileKeysForFeature,
  toCountyFeature,
} from './lib.mjs';

function polygonFeature(coordinates, properties = {}) {
  return {
    type: 'Feature',
    properties: {
      placeId: '06075',
      name: 'San Francisco County',
      stateFips: '06',
      ...properties,
    },
    geometry: {
      type: 'Polygon',
      coordinates: [coordinates],
    },
  };
}

test('accepts either GNU-style or PowerShell-style script options', () => {
  assert.equal(parseArguments(['--vintage', '2026']).get('vintage'), '2026');
  assert.equal(parseArguments(['-vintage', '2026']).get('vintage'), '2026');
});

test('uses coarse-to-precise simplification tiers without source-level tile duplication', () => {
  assert.deepEqual(
    qualityBuckets.map((bucket) => [bucket.name, bucket.indexZoom, bucket.weightQuantile]),
    [
      ['quality-5', 4, 0.003],
      ['quality-7', 5, 0.01],
      ['quality-9', 6, 0.03],
      ['quality-11', 7, 0.07],
      ['quality-13', 8, 0.15],
      ['quality-15', 9, 0.4],
    ]
  );
});

test('uses exactly the requested 50-state plus DC FIPS scope', () => {
  assert.equal(includedStateFips.size, 51);
  assert.equal(includedStateFips.has('06'), true);
  assert.equal(includedStateFips.has('11'), true);
  assert.equal(includedStateFips.has('60'), false);
  assert.equal(includedStateFips.has('72'), false);
  assert.equal(includedStateFips.has('78'), false);
});

test('normalizes a valid Census feature to the application county schema', () => {
  const county = toCountyFeature({
    type: 'Feature',
    properties: {
      GEOID: '06075',
      STATEFP: '06',
      NAMELSAD: 'San Francisco County',
    },
    geometry: polygonFeature([
      [-123, 37],
      [-122, 37],
      [-122, 38],
      [-123, 38],
      [-123, 37],
    ]).geometry,
  });

  assert.deepEqual(county.properties, {
    placeId: '06075',
    name: 'San Francisco County',
    stateFips: '06',
  });
});

test('excludes a territory feature without accepting it into the tile dataset', () => {
  const county = toCountyFeature({
    type: 'Feature',
    properties: {
      GEOID: '72001',
      STATEFP: '72',
      NAMELSAD: 'Adjuntas Municipio',
    },
    geometry: polygonFeature([
      [-67, 18],
      [-66, 18],
      [-66, 19],
      [-67, 19],
      [-67, 18],
    ]).geometry,
  });

  assert.equal(county, null);
});

test('assigns a normal county feature to a bounded set of map tiles', () => {
  const county = polygonFeature([
    [-123, 37],
    [-122, 37],
    [-122, 38],
    [-123, 38],
    [-123, 37],
  ]);
  const tileKeys = tileKeysForFeature(county, 4);

  assert.ok(tileKeys.length > 0);
  assert.ok(tileKeys.length < 10);
  assert.ok(tileKeys.every((key) => /^x\d+\/y\d+$/.test(key)));
});

test('represents anti-meridian county coverage as two small ranges, not a world-spanning range', () => {
  const county = polygonFeature([
    [179, 52],
    [-179, 52],
    [-179, 53],
    [179, 53],
    [179, 52],
  ]);
  const coverage = featureCoverage(county);
  const tileKeys = tileKeysForFeature(county, 4);

  assert.deepEqual(coverage.longitudeSegments, [
    [179, 180],
    [-180, -179],
  ]);
  assert.ok(tileKeys.length > 0);
  assert.ok(tileKeys.length < 10);
  assert.ok(tileKeys.some((key) => key.startsWith('x0/')));
  assert.ok(tileKeys.some((key) => key.startsWith('x15/')));
});
