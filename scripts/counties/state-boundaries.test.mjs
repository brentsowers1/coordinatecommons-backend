import assert from 'node:assert/strict';
import test from 'node:test';
import { feature as topojsonFeature } from 'topojson-client';
import { topology } from 'topojson-server';
import { buildStateBoundaryFeatures, splitLineIntoChunks } from './state-boundaries.mjs';

function square(placeId, stateFips, west, south) {
  return {
    type: 'Feature',
    properties: { placeId, name: `County ${placeId}`, stateFips },
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          [west, south],
          [west + 1, south],
          [west + 1, south + 1],
          [west, south + 1],
          [west, south],
        ],
      ],
    },
  };
}

// Two counties in state 06 side by side, and one county in state 41 to their
// north. Only the 06/41 edge is a state border.
function sampleTopology() {
  return topology(
    {
      counties: {
        type: 'FeatureCollection',
        features: [
          square('06001', '06', 0, 0),
          square('06003', '06', 1, 0),
          square('41001', '41', 0, 1),
        ],
      },
    },
    1e6
  );
}

test('splits a line into joined pieces that cover every vertex', () => {
  const line = Array.from({ length: 10 }, (_, index) => [index, 0]);

  const chunks = splitLineIntoChunks(line, 4);

  assert.deepEqual(
    chunks.map((chunk) => chunk.map(([x]) => x)),
    [
      [0, 1, 2, 3],
      [3, 4, 5, 6],
      [6, 7, 8, 9],
    ]
  );
});

test('keeps a short line as one piece and ignores a single point', () => {
  assert.equal(splitLineIntoChunks([[0, 0], [1, 1]], 100).length, 1);
  assert.deepEqual(splitLineIntoChunks([[0, 0]], 100), []);
});

test('produces only borders between counties of different states', () => {
  const sample = sampleTopology();

  const features = buildStateBoundaryFeatures(sample, sample.objects.counties);

  assert.equal(features.length, 1);
  assert.deepEqual(features[0].properties.stateFips, ['06', '41']);
  assert.equal(features[0].geometry.type, 'LineString');
  // The shared edge runs from (1, 1) to (0, 1); rounding removes the topology quantization error.
  assert.deepEqual(features[0].geometry.coordinates.map((point) => point.map((value) => Math.round(value * 1e3) / 1e3)), [[1, 1], [0, 1]]);
});

test('draws state borders from vertices that county polygons also use', () => {
  const sample = sampleTopology();
  const countyVertices = new Set(
    topojsonFeature(sample, sample.objects.counties).features.flatMap((county) =>
      county.geometry.coordinates.flat().map(([longitude, latitude]) => `${longitude},${latitude}`)
    )
  );

  const features = buildStateBoundaryFeatures(sample, sample.objects.counties);

  for (const border of features) {
    for (const [longitude, latitude] of border.geometry.coordinates) {
      assert.ok(countyVertices.has(`${longitude},${latitude}`));
    }
  }
});

test('gives each piece a stable unique id', () => {
  const squares = [0, 1, 2, 3].flatMap((x) => [square(`06${x}`, '06', x, 0), square(`41${x}`, '41', x, 1)]);
  const sample = topology({ counties: { type: 'FeatureCollection', features: squares } }, 1e6);

  const features = buildStateBoundaryFeatures(sample, sample.objects.counties, 2);
  const ids = features.map((border) => border.properties.id);

  assert.ok(ids.length > 1);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => /^06-41\/\d+\/\d+$/.test(id)));
  assert.deepEqual(ids, buildStateBoundaryFeatures(sample, sample.objects.counties, 2).map((border) => border.properties.id));
});

test('returns nothing when every county is in the same state', () => {
  const sameState = topology(
    {
      counties: {
        type: 'FeatureCollection',
        features: [square('06001', '06', 0, 0), square('06003', '06', 1, 0)],
      },
    },
    1e6
  );

  assert.deepEqual(buildStateBoundaryFeatures(sameState, sameState.objects.counties), []);
});
