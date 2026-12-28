// Geometry steps of the build: simplification weights, border lines from
// topology arcs, and cutting fills and lines at tile edges.
import { feature } from 'topojson-client';
import { maximumLatitude, mercatorPixel, roundCoordinate, tileBounds } from './lib.mjs';

/**
 * Visvalingam weight of a vertex: the area of its triangle in Web Mercator
 * pixels at zoom 0. At zoom z the same triangle covers 4^z times as many
 * pixels, so a threshold of `pixels / 4^z` keeps detail for zoom z.
 */
export function mercatorTriangleArea([a, b, c]) {
  const [ax, ay] = mercatorPixel(a);
  const [bx, by] = mercatorPixel(b);
  const [cx, cy] = mercatorPixel(c);
  return Math.abs((ax - cx) * (by - ay) - (ax - bx) * (cy - ay)) / 2;
}

function ringsOf(geometry) {
  return geometry.type === 'Polygon' ? geometry.arcs : geometry.type === 'MultiPolygon' ? geometry.arcs.flat() : [];
}

/**
 * Stops small rings, such as islands and enclaves, from vanishing while they
 * are big enough to see. Simplification never removes arc ends, but a ring
 * whose arcs have fewer than three distinct ends can collapse to a line
 * however large it is. Its strongest other vertices get the ring's own area as
 * their weight, so the ring stays at least a triangle until the ring itself is
 * smaller than the simplification threshold. They get at least
 * `minimumWeight`, the finest tier's threshold, so every ring exists at the
 * finest tier.
 *
 * The largest ring of every unit is never simplified away, so every place
 * (made of whole units) has a shape at every tier, even when it is smaller
 * than a pixel there (Hawaii at zoom 1, the Vatican). Changes `presimplified`
 * in place.
 */
export function protectSmallRings(presimplified, minimumWeight) {
  const arcPoints = (arc) => (arc < 0 ? [...presimplified.arcs[~arc]].reverse() : presimplified.arcs[arc]);
  // Arc ends are always kept, but several arcs of a ring can end at the same
  // point (TIGER has out-and-back arcs), so count distinct ends.
  const keptCorners = (ring) => new Set(ring.map((arc) => arcPoints(arc)[0].slice(0, 2).join(','))).size;
  for (const geometry of Object.values(presimplified.objects).flatMap(({ geometries }) => geometries)) {
    const rings = ringsOf(geometry).map((ring) => ({ ring, area: ringArea(ring.flatMap(arcPoints).map(mercatorPixel)) }));
    const largest = rings.reduce((best, candidate) => (best && best.area >= candidate.area ? best : candidate), null);
    for (const { ring, area } of rings) {
      const needed = 3 - keptCorners(ring);
      if (needed <= 0) {
        continue;
      }
      const weight = ring === largest.ring ? Infinity : Math.max(area, minimumWeight);
      ring
        .flatMap((arc) => arcPoints(arc).slice(1, -1))
        .sort((left, right) => right[2] - left[2])
        .slice(0, needed)
        .forEach((point) => {
          point[2] = Math.max(point[2], weight);
        });
    }
  }
}

function ringArea(ring) {
  let area = 0;
  for (let index = 1; index < ring.length; index += 1) {
    area += ring[index - 1][0] * ring[index][1] - ring[index][0] * ring[index - 1][1];
  }
  return Math.abs(area) / 2;
}

/** Planar area in square degrees of a MultiPolygon's coordinates. */
export function polygonsArea(polygons) {
  return polygons.reduce(
    (total, [outer, ...holes]) => total + ringArea(outer) - holes.reduce((sum, hole) => sum + ringArea(hole), 0),
    0
  );
}

// Below this many square degrees a clipped ring is a zero-width sliver along a
// tile edge (a square 1e-6 degrees, about 0.1 m, wide is 1e-12).
const degenerateRingArea = 1e-13;

/**
 * Clips a closed ring to a box (Sutherland-Hodgman). Parts of a concave ring
 * can be joined by zero-width edges along the box; they draw nothing because
 * fills have no outline. Returns null when nothing with area is left.
 */
export function clipRing(ring, { west, south, east, north }) {
  const edges = [
    [(p) => p[0] >= west, (a, b) => [west, a[1] + ((b[1] - a[1]) * (west - a[0])) / (b[0] - a[0])]],
    [(p) => p[0] <= east, (a, b) => [east, a[1] + ((b[1] - a[1]) * (east - a[0])) / (b[0] - a[0])]],
    [(p) => p[1] >= south, (a, b) => [a[0] + ((b[0] - a[0]) * (south - a[1])) / (b[1] - a[1]), south]],
    [(p) => p[1] <= north, (a, b) => [a[0] + ((b[0] - a[0]) * (north - a[1])) / (b[1] - a[1]), north]],
  ];
  let points = ring.slice(0, -1);
  for (const [inside, intersection] of edges) {
    if (points.length === 0) {
      break;
    }
    const input = points;
    points = [];
    let previous = input[input.length - 1];
    for (const point of input) {
      if (inside(point) !== inside(previous)) {
        points.push(intersection(previous, point));
      }
      if (inside(point)) {
        points.push(point);
      }
      previous = point;
    }
  }
  const deduplicated = points.filter(
    (point, index) => index === 0 || point[0] !== points[index - 1][0] || point[1] !== points[index - 1][1]
  );
  if (deduplicated.length < 3) {
    return null;
  }
  const closed = [...deduplicated, deduplicated[0]];
  return ringArea(closed) < degenerateRingArea ? null : closed;
}

/** Clips MultiPolygon coordinates to a box, dropping what falls outside. */
export function clipPolygons(polygons, bounds) {
  const clipped = [];
  for (const [outer, ...holes] of polygons) {
    const clippedOuter = clipRing(outer, bounds);
    if (clippedOuter) {
      clipped.push([clippedOuter, ...holes.map((hole) => clipRing(hole, bounds)).filter(Boolean)]);
    }
  }
  return clipped;
}

/** Clips one segment to a box (Liang-Barsky); null when it misses the box. */
function clipSegment(a, b, { west, south, east, north }) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let start = 0;
  let end = 1;
  for (const [p, q] of [[-dx, a[0] - west], [dx, east - a[0]], [-dy, a[1] - south], [dy, north - a[1]]]) {
    if (p === 0) {
      if (q < 0) return null;
    } else if (p < 0) {
      start = Math.max(start, q / p);
    } else {
      end = Math.min(end, q / p);
    }
  }
  if (start >= end) {
    return null;
  }
  const at = (t) => (t === 0 ? a : t === 1 ? b : [a[0] + t * dx, a[1] + t * dy]);
  return [at(start), at(end)];
}

/** Clips MultiLineString coordinates to a box, splitting lines where they leave it. */
export function clipLines(lines, bounds) {
  const clipped = [];
  for (const line of lines) {
    let current = null;
    for (let index = 1; index < line.length; index += 1) {
      const segment = clipSegment(line[index - 1], line[index], bounds);
      if (!segment) {
        current = null;
        continue;
      }
      if (!current || current[current.length - 1] !== segment[0]) {
        current = [segment[0]];
        clipped.push(current);
      }
      current.push(segment[1]);
    }
  }
  return clipped;
}

/**
 * Cuts MultiPolygon (or, with `clipLines`, MultiLineString) coordinates at
 * exact tile edges, returning a map from "x/y" at `indexZoom` to that tile's
 * pieces. Each level clips only its parent's pieces, so the work grows with
 * depth, not tile count.
 */
export function cutToTiles(coordinates, indexZoom, clip = clipPolygons) {
  const pieces = new Map();
  const visit = (parentPieces, x, y, z) => {
    const clipped = clip(parentPieces, tileBounds(x, y, z));
    if (clipped.length === 0) {
      return;
    }
    if (z === indexZoom) {
      pieces.set(`${x}/${y}`, clipped);
      return;
    }
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      visit(clipped, x * 2 + dx, y * 2 + dy, z + 1);
    }
  };
  visit(coordinates, 0, 0, 0);
  return pieces;
}

// Natural Earth closes polygons that reach the antimeridian or the South Pole
// with edges along the world's edge. They are not borders.
function isWorldEdge(a, b) {
  return (Math.abs(a[0]) === 180 && a[0] === b[0]) || (a[1] <= -maximumLatitude && b[1] <= -maximumLatitude);
}

/** Splits a line where it runs along the world's edge, dropping those segments. */
export function withoutWorldEdges(line) {
  const runs = [[line[0]]];
  for (let index = 1; index < line.length; index += 1) {
    if (isWorldEdge(line[index - 1], line[index])) {
      runs.push([line[index]]);
    } else {
      runs[runs.length - 1].push(line[index]);
    }
  }
  return runs.filter((run) => run.length >= 2);
}

/** Every arc in `object` that separates areas, with the indexes of the geometries on its sides. */
export function arcSides(object) {
  const sides = new Map();
  object.geometries.forEach((geometry, geometryIndex) => {
    for (const ring of ringsOf(geometry)) {
      for (const arc of ring) {
        const arcIndex = arc < 0 ? ~arc : arc;
        if (!sides.has(arcIndex)) {
          sides.set(arcIndex, []);
        }
        const geometryIndexes = sides.get(arcIndex);
        // A geometry using an arc twice runs out along it and back: a
        // zero-width spike inside that geometry, not a border.
        const repeat = geometryIndexes.indexOf(geometryIndex);
        if (repeat === -1) {
          geometryIndexes.push(geometryIndex);
        } else {
          geometryIndexes.splice(repeat, 1);
        }
      }
    }
  });
  for (const [arcIndex, geometryIndexes] of sides) {
    if (geometryIndexes.length === 0) {
      sides.delete(arcIndex);
    }
  }
  return sides;
}

/**
 * Border lines of a category: every arc between two different places, or
 * between a place and nothing (coastlines, outer borders). Arcs inside one
 * place, such as county lines on the state map, are left out.
 *
 * @returns {Array<{ placeIds: string[], parentBorder: boolean, lines: number[][][] }>}
 *   one entry per arc, as MultiLineString coordinates.
 */
export function borderLines(topology, object, sides, placeOf, parentOf, decimals) {
  const borders = [];
  for (const [arcIndex, geometryIndexes] of sides) {
    if (geometryIndexes.length > 2) {
      throw new Error(`Arc ${arcIndex} borders ${geometryIndexes.length} areas; the source has overlaps.`);
    }
    const geometries = geometryIndexes.map((index) => object.geometries[index]);
    const placeIds = [...new Set(geometries.map(placeOf))].sort();
    if (placeIds.length === 1 && geometries.length === 2) {
      continue; // between two units of the same place, e.g. two counties of one state
    }
    const parentBorder = Boolean(parentOf) && geometries.length === 2 && parentOf(geometries[0]) !== parentOf(geometries[1]);
    const coordinates = feature(topology, { type: 'LineString', arcs: [arcIndex] }).geometry.coordinates
      .map((point) => [roundCoordinate(point[0], decimals), roundCoordinate(point[1], decimals)])
      .filter((point, index, points) => index === 0 || point[0] !== points[index - 1][0] || point[1] !== points[index - 1][1]);
    // The arc of a ring simplified away, such as a tiny island, is left as a
    // single point.
    const lines = withoutWorldEdges(coordinates);
    if (lines.length > 0) {
      borders.push({ placeIds, parentBorder, lines });
    }
  }
  return borders;
}

/**
 * The largest sum of `bytesByTile` over any `columns` x `rows` block of tiles
 * at zoom `z`, wrapping around the antimeridian like a map does.
 */
export function largestWindowSum(bytesByTile, z, columns, rows) {
  const size = 2 ** z;
  const width = Math.min(columns, size);
  const height = Math.min(rows, size);
  const grid = Array.from({ length: size }, () => new Float64Array(size));
  for (const [key, bytes] of bytesByTile) {
    const [x, y] = key.split('/').map(Number);
    grid[y][x] = bytes;
  }
  // Sums of `width` horizontally adjacent tiles, then of `height` such sums.
  const rowSums = grid.map((row) => {
    const sums = new Float64Array(size);
    let sum = 0;
    for (let x = 0; x < width; x += 1) sum += row[x];
    for (let x = 0; x < size; x += 1) {
      sums[x] = sum;
      sum += row[(x + width) % size] - row[x];
    }
    return sums;
  });
  let largest = 0;
  for (let x = 0; x < size; x += 1) {
    let sum = 0;
    for (let y = 0; y < height; y += 1) sum += rowSums[y][x];
    for (let y = 0; y + height <= size; y += 1) {
      largest = Math.max(largest, sum);
      if (y + height < size) sum += rowSums[y + height][x] - rowSums[y][x];
    }
  }
  return largest;
}
