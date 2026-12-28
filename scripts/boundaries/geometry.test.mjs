import assert from 'node:assert/strict';
import test from 'node:test';
import { merge } from 'topojson-client';
import { topology } from 'topojson-server';
import { presimplify, simplify } from 'topojson-simplify';
import {
  arcSides,
  borderLines,
  clipLines,
  clipRing,
  cutToTiles,
  largestWindowSum,
  mercatorTriangleArea,
  polygonsArea,
  protectSmallRings,
  withoutWorldEdges,
} from './geometry.mjs';

const square = (west, south, size) => [
  [west, south],
  [west + size, south],
  [west + size, south + size],
  [west, south + size],
  [west, south],
];

test('a vertex weight is its triangle area in zoom-0 pixels', () => {
  const pixel = 360 / 256;
  assert.ok(Math.abs(mercatorTriangleArea([[0, 0], [pixel, 0], [0, pixel]]) - 0.5) < 0.01);
});

test('a place keeps its largest island however coarse the simplification', () => {
  // One place made of two islands, each a ring of a single arc.
  const islands = {
    type: 'Feature',
    properties: {},
    geometry: { type: 'MultiPolygon', coordinates: [[square(0, 0, 0.2)], [square(1, 0, 0.1)]] },
  };
  const presimplified = presimplify(topology({ units: { type: 'FeatureCollection', features: [islands] } }, 1e6), mercatorTriangleArea);
  protectSmallRings(presimplified, 1e-9);

  // A threshold far larger than either island.
  const simplified = simplify(presimplified, 1);

  const polygons = merge(simplified, simplified.objects.units.geometries).coordinates;
  const withArea = polygons.filter((polygon) => polygonsArea([polygon]) > 0);
  assert.equal(withArea.length, 1);
  assert.ok(withArea[0][0].every(([longitude]) => longitude <= 0.2));
});

test('a ring whose two arcs end at the same point still keeps a triangle', () => {
  // A loop and an out-and-back spike, both starting and ending at the origin.
  const presimplified = {
    type: 'Topology',
    arcs: [
      [[0, 0, Infinity], [0, 0.001, 0], [0, 0, Infinity]],
      [[0, 0, Infinity], [0.1, 0, 0.3], [0.1, 0.1, 0.2], [0, 0.1, 0.1], [0, 0, Infinity]],
    ],
    objects: { units: { type: 'GeometryCollection', geometries: [{ type: 'Polygon', arcs: [[0, 1]] }] } },
  };
  protectSmallRings(presimplified, 1e-9);

  const simplified = simplify(presimplified, 1);

  assert.ok(polygonsArea(merge(simplified, simplified.objects.units.geometries).coordinates) > 0);
});

test('clips a ring to a box and drops one outside it', () => {
  const box = { west: 0, south: 0, east: 10, north: 10 };
  assert.equal(polygonsArea([[clipRing(square(5, 5, 10), box)]]), 25);
  assert.deepEqual(clipRing(square(1, 1, 2), box), square(1, 1, 2));
  assert.equal(clipRing(square(20, 20, 2), box), null);
});

test('cuts a polygon at tile edges without losing or overlapping area', () => {
  const polygon = [square(-20, -20, 40), square(-5, -5, 10).reverse()];

  const pieces = cutToTiles([polygon], 1);

  assert.deepEqual([...pieces.keys()].sort(), ['0/0', '0/1', '1/0', '1/1']);
  const cutArea = [...pieces.values()].reduce((total, tilePieces) => total + polygonsArea(tilePieces), 0);
  assert.ok(Math.abs(cutArea - polygonsArea([polygon])) < 1e-6);
});

test('drops antimeridian edges from border lines', () => {
  const line = [[179, 1], [180, 0], [180, -1], [179, -2]];

  assert.deepEqual(withoutWorldEdges(line), [
    [[179, 1], [180, 0]],
    [[180, -1], [179, -2]],
  ]);
});

test('cuts lines at tile edges into pieces that meet there', () => {
  const pieces = cutToTiles([[[-10, 5], [10, 5], [10, -5]]], 1, clipLines);

  assert.deepEqual(Object.fromEntries(pieces), {
    '0/0': [[[-10, 5], [0, 5]]],
    '1/0': [[[0, 5], [10, 5], [10, 0]]],
    '1/1': [[[10, 0], [10, -5]]],
  });
});

// Two counties of state 01 side by side, and a county of state 02 above them.
function sampleCounties() {
  const unit = (county, state, west, south) => ({
    type: 'Feature',
    properties: { places: { 'us-county': county, 'us-state': state } },
    geometry: { type: 'Polygon', coordinates: [square(west, south, 1)] },
  });
  return topology(
    { units: { type: 'FeatureCollection', features: [unit('01001', '01', 0, 0), unit('01003', '01', 1, 0), unit('02001', '02', 0, 1)] } },
    1e6
  );
}

test('state borders leave out county lines inside a state', () => {
  const sample = sampleCounties();
  const object = sample.objects.units;
  const stateOf = (geometry) => geometry.properties.places['us-state'];

  const lines = borderLines(sample, object, arcSides(object), stateOf, null, 6);

  const placeIdSets = new Set(lines.map(({ placeIds }) => placeIds.join(',')));
  assert.deepEqual([...placeIdSets].sort(), ['01', '01,02', '02']);
  assert.ok(lines.every(({ parentBorder }) => parentBorder === false));
});

test('county borders mark the ones between states', () => {
  const sample = sampleCounties();
  const object = sample.objects.units;
  const countyOf = (geometry) => geometry.properties.places['us-county'];
  const stateOf = (geometry) => geometry.properties.places['us-state'];

  const lines = borderLines(sample, object, arcSides(object), countyOf, stateOf, 6);

  const between = (first, second) => lines.filter(({ placeIds }) => placeIds.join(',') === `${first},${second}`);
  assert.equal(between('01001', '01003')[0].parentBorder, false);
  assert.equal(between('01001', '02001')[0].parentBorder, true);
});

test('a ring simplified down to one point leaves no border line', () => {
  const object = { type: 'GeometryCollection', geometries: [{ type: 'Polygon', arcs: [[0]], properties: { place: 'AAA' } }] };
  const collapsed = { type: 'Topology', arcs: [[[5, 5], [5, 5]]], objects: { units: object } };

  assert.deepEqual(borderLines(collapsed, object, arcSides(object), (geometry) => geometry.properties.place, null, 6), []);
});

test('an arc a geometry runs out along and back is not a border', () => {
  const object = {
    geometries: [
      { type: 'Polygon', arcs: [[0, 1, ~1]] },
      { type: 'Polygon', arcs: [[~0, 2]] },
    ],
  };

  assert.deepEqual([...arcSides(object)], [[0, [0, 1]], [2, [1]]]);
});

test('finds the heaviest block of tiles, wrapping around the antimeridian', () => {
  const bytesByTile = new Map([
    ['0/1', 5],
    ['3/1', 7],
    ['1/3', 1],
  ]);

  assert.equal(largestWindowSum(bytesByTile, 2, 2, 2), 12);
  assert.equal(largestWindowSum(bytesByTile, 2, 8, 8), 13);
});
