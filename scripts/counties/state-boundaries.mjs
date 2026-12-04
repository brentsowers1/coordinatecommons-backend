import { mesh } from 'topojson-client';

// Long borders are split into short pieces so a map tile only carries the
// part of a border that lies in it, instead of the whole border of two states.
export const stateBoundaryChunkVertexLimit = 100;

/**
 * Splits one line into pieces of at most `maximumVertices` vertices. Each
 * piece repeats the previous piece's last vertex so the pieces join without a
 * gap when drawn.
 */
export function splitLineIntoChunks(line, maximumVertices = stateBoundaryChunkVertexLimit) {
  if (!Number.isInteger(maximumVertices) || maximumVertices < 2) {
    throw new Error('A line chunk needs room for at least two vertices.');
  }

  const chunks = [];
  for (let start = 0; start < line.length - 1; start += maximumVertices - 1) {
    chunks.push(line.slice(start, Math.min(start + maximumVertices, line.length)));
  }
  return chunks;
}

function stateBorderPairKey(firstStateFips, secondStateFips) {
  return firstStateFips < secondStateFips
    ? `${firstStateFips}-${secondStateFips}`
    : `${secondStateFips}-${firstStateFips}`;
}

/**
 * Builds the borders between states from a county topology.
 *
 * The lines are taken from the topology's shared arcs, i.e. the same vertices
 * the county polygons use at this simplification level. A state border drawn
 * from them therefore lies exactly on the county borders. Only borders shared
 * by counties of two different states are produced; coastlines and national
 * borders have no county on the other side and are not included.
 *
 * @param {object} topology - TopoJSON topology whose county geometries carry
 *   `properties.stateFips`.
 * @param {object} object - the county GeometryCollection within `topology`.
 * @returns {Array<{
 *   type: 'Feature',
 *   properties: { id: string, stateFips: [string, string] },
 *   geometry: { type: 'LineString', coordinates: number[][] }
 * }>} ordered by state pair; `id` is `<stateFips>-<stateFips>/<line>/<chunk>`.
 */
export function buildStateBoundaryFeatures(
  topology,
  object,
  maximumVertices = stateBoundaryChunkVertexLimit
) {
  const stateOf = (geometry) => geometry?.properties?.stateFips;
  const isStateBorder = (left, right) => left !== right && stateOf(left) !== stateOf(right);

  const pairKeys = new Set();
  mesh(topology, object, (left, right) => {
    if (isStateBorder(left, right)) {
      pairKeys.add(stateBorderPairKey(stateOf(left), stateOf(right)));
    }
    return false;
  });

  const features = [];
  for (const pairKey of [...pairKeys].sort()) {
    const stateFips = pairKey.split('-');
    const borders = mesh(
      topology,
      object,
      (left, right) =>
        isStateBorder(left, right) && stateBorderPairKey(stateOf(left), stateOf(right)) === pairKey
    );

    borders.coordinates.forEach((line, lineIndex) => {
      splitLineIntoChunks(line, maximumVertices).forEach((coordinates, chunkIndex) => {
        features.push({
          type: 'Feature',
          properties: { id: `${pairKey}/${lineIndex}/${chunkIndex}`, stateFips },
          geometry: { type: 'LineString', coordinates },
        });
      });
    });
  }

  return features;
}
