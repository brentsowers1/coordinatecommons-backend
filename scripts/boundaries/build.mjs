// Builds the boundary release described in config.mjs into
// generated/boundaries/<release>/. Pass category names to build only those,
// into generated/boundaries/<release>-partial/, which is never published.
//
// The build checks its own output as it goes and writes nothing if a check
// fails: cut pieces must keep each place's area, every place must exist at
// every tier, and no viewport may exceed the Lambda's limits.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { merge } from 'topojson-client';
import { topology } from 'topojson-server';
import { presimplify, simplify } from 'topojson-simplify';
import { categories, limits, release, simplificationAreaPixels, sources } from './config.mjs';
import {
  arcSides,
  borderLines,
  clipLines,
  clipPolygons,
  cutToTiles,
  largestWindowSum,
  mercatorTriangleArea,
  polygonsArea,
  protectSmallRings,
} from './geometry.mjs';
import { decimalsForZoom, generatedRoot, roundCoordinate, sha256, tileBounds } from './lib.mjs';
import { readSource } from './sources.mjs';

const topologyQuantization = 1e7;

function roundLines(lines, decimals) {
  return lines.map((line) => line.map((point) => [roundCoordinate(point[0], decimals), roundCoordinate(point[1], decimals)]));
}

function roundPolygons(polygons, decimals) {
  return polygons.map((polygon) => roundLines(polygon, decimals));
}

function assertNoAntimeridianCrossing(units) {
  for (const unit of units) {
    const polygons = unit.geometry.type === 'Polygon' ? [unit.geometry.coordinates] : unit.geometry.coordinates;
    for (const ring of polygons.flat()) {
      for (let index = 1; index < ring.length; index += 1) {
        if (Math.abs(ring[index][0] - ring[index - 1][0]) > 180) {
          throw new Error(`${JSON.stringify(unit.properties.places)} crosses the antimeridian; split it first.`);
        }
      }
    }
  }
}

/** The zoom a tier keeps detail for: its second zoom level. */
function detailZoom(tier) {
  return tier.minimumZoom + 1;
}

/** Tiles in each direction that a padded viewport at the tier's lowest zoom can touch. */
function viewportTileSpan(tier) {
  const tilePixels = 256 * 2 ** (tier.minimumZoom - tier.indexZoom);
  const padded = 1 + 2 * limits.bufferRatio;
  // +1 because a viewport rarely starts on a tile edge.
  return {
    columns: Math.ceil((limits.sizingViewport.width * padded) / tilePixels) + 1,
    rows: Math.ceil((limits.sizingViewport.height * padded) / tilePixels) + 1,
  };
}

class ArtifactWriter {
  constructor(directory) {
    this.directory = directory;
    this.checksums = [];
  }

  async write(relativePath, body) {
    const filePath = path.join(this.directory, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, body);
    this.checksums.push(`${sha256(body)}  ${relativePath}`);
    return body.length;
  }

  async writeJson(relativePath, value) {
    return this.write(relativePath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  }
}

async function buildTier(writer, category, tier, simplified, sides, catalogIds) {
  const object = simplified.objects.units;
  const placeOf = (geometry) => geometry.properties.places[category.placeCategory];
  const parentOf = category.parentCategory && ((geometry) => geometry.properties.places[category.parentCategory]);

  const geometriesByPlace = new Map();
  for (const geometry of object.geometries) {
    if (!geometriesByPlace.has(placeOf(geometry))) {
      geometriesByPlace.set(placeOf(geometry), []);
    }
    geometriesByPlace.get(placeOf(geometry)).push(geometry);
  }

  const tiles = new Map();
  const tileFor = (key) => {
    if (!tiles.has(key)) {
      tiles.set(key, { fills: [], borders: [] });
    }
    return tiles.get(key);
  };

  const decimals = decimalsForZoom(detailZoom(tier));
  const worldBounds = tileBounds(0, 0, 0);
  const placesWithArea = new Set();
  for (const [placeId, geometries] of geometriesByPlace) {
    if (!catalogIds.has(placeId)) {
      throw new Error(`${category.placeCategory} ${placeId} is not in the catalog.`);
    }
    const polygons = merge(simplified, geometries).coordinates;
    const pieces = cutToTiles(polygons, tier.indexZoom);
    const expectedArea = polygonsArea(clipPolygons(polygons, worldBounds));
    const cutArea = [...pieces.values()].reduce((total, tilePieces) => total + polygonsArea(tilePieces), 0);
    if (Math.abs(cutArea - expectedArea) > expectedArea * 1e-6 + 1e-8) {
      throw new Error(`Cutting ${category.placeCategory} ${placeId} at zoom ${tier.indexZoom} changed its area from ${expectedArea} to ${cutArea}.`);
    }
    if (cutArea > 0) {
      placesWithArea.add(placeId);
    }
    for (const [key, tilePieces] of pieces) {
      const geometry = { type: 'MultiPolygon', coordinates: roundPolygons(tilePieces, decimals) };
      tileFor(key).fills.push({ type: 'Feature', properties: { placeId }, geometry });
    }
  }

  const borders = borderLines(simplified, object, sides, placeOf, parentOf, decimals);
  for (const { placeIds, parentBorder, lines } of borders) {
    for (const [key, coordinates] of cutToTiles(lines, tier.indexZoom, clipLines)) {
      const geometry = { type: 'MultiLineString', coordinates: roundLines(coordinates, decimals) };
      tileFor(key).borders.push({ type: 'Feature', properties: { placeIds, parentBorder }, geometry });
    }
  }

  const name = `zoom-${tier.minimumZoom}`;
  const bytesByTile = new Map();
  let bytes = 0;
  for (const [key, tile] of [...tiles].sort(([left], [right]) => left.localeCompare(right))) {
    const json = Buffer.from(JSON.stringify(tile));
    bytesByTile.set(key, json.length);
    bytes += await writer.write(`${category.placeCategory}/tiles/${name}/${key}.json.gz`, gzipSync(json, { level: 9 }));
  }

  const { columns, rows } = viewportTileSpan(tier);
  const largestResponseBytes = largestWindowSum(bytesByTile, tier.indexZoom, columns, rows);
  const report = `${category.placeCategory} ${name}: ${tiles.size} tiles, ` +
    `largest response ${(largestResponseBytes / 1e6).toFixed(2)} MB (${Math.min(columns, 2 ** tier.indexZoom)}x${Math.min(rows, 2 ** tier.indexZoom)} tiles)`;
  console.log(report);
  return {
    name,
    ...tier,
    tileCount: tiles.size,
    compressedBytes: bytes,
    largestResponseBytes,
    viewportTiles: Math.min(columns, 2 ** tier.indexZoom) * Math.min(rows, 2 ** tier.indexZoom),
    placesWithArea,
  };
}

async function buildSource(writer, sourceName, sourceCategories) {
  console.log(`Reading ${sourceName}`);
  const { units, catalogs } = await readSource(sourceName);
  assertNoAntimeridianCrossing(units);
  const presimplified = presimplify(
    topology({ units: { type: 'FeatureCollection', features: units } }, topologyQuantization),
    mercatorTriangleArea
  );
  const weightThreshold = (zoom) => simplificationAreaPixels / 4 ** zoom;
  const finestZoom = Math.max(...sourceCategories.flatMap(({ tiers }) => tiers.map(detailZoom)));
  protectSmallRings(presimplified, weightThreshold(finestZoom));
  const sides = arcSides(presimplified.objects.units);
  // Tiers of different categories that keep detail for the same zoom share
  // one simplification, so their borders match exactly.
  const simplifiedByZoom = new Map();
  const simplifiedFor = (zoom) => {
    if (!simplifiedByZoom.has(zoom)) {
      simplifiedByZoom.set(zoom, simplify(presimplified, weightThreshold(zoom)));
    }
    return simplifiedByZoom.get(zoom);
  };

  const results = {};
  for (const category of sourceCategories) {
    const places = catalogs[category.placeCategory];
    const catalogIds = new Set(places.map(({ placeId }) => placeId));
    if (catalogIds.size !== places.length) {
      throw new Error(`${category.placeCategory} catalog has duplicate place IDs.`);
    }
    const tiers = [];
    for (const tier of category.tiers) {
      const built = await buildTier(writer, category, tier, simplifiedFor(detailZoom(tier)), sides, catalogIds);
      const missing = places.filter(({ placeId }) => !built.placesWithArea.has(placeId));
      if (missing.length > 0) {
        throw new Error(`${category.placeCategory} ${built.name} has no area for ${missing.map(({ placeId }) => placeId).join(', ')}.`);
      }
      tiers.push(built);
    }
    const minimumZoom = category.tiers[0].minimumZoom;
    await writer.writeJson(`${category.placeCategory}/catalog.json`, { placeCategory: category.placeCategory, release, minimumZoom, places });
    results[category.placeCategory] = {
      minimumZoom,
      placeCount: places.length,
      tiers: tiers.map(({ placesWithArea, ...tier }) => tier),
    };
  }
  return results;
}

function checkTiers(category) {
  category.tiers.forEach((tier, index) => {
    const previous = category.tiers[index - 1];
    if ((previous && tier.minimumZoom !== previous.maximumZoom + 1) || tier.maximumZoom < tier.minimumZoom || tier.indexZoom > tier.minimumZoom) {
      throw new Error(`${category.placeCategory} has an invalid tier at zoom ${tier.minimumZoom}.`);
    }
  });
  if (category.tiers[category.tiers.length - 1].maximumZoom !== 18) {
    throw new Error(`${category.placeCategory} tiers must reach zoom 18.`);
  }
}

function checkLimits(categoryResults) {
  const problems = [];
  for (const [placeCategory, { tiers }] of Object.entries(categoryResults)) {
    for (const tier of tiers) {
      if (tier.largestResponseBytes > limits.maximumResponseBytes) {
        problems.push(`${placeCategory} ${tier.name} can return ${tier.largestResponseBytes} bytes.`);
      }
      if (tier.viewportTiles > limits.maximumTileObjects) {
        problems.push(`${placeCategory} ${tier.name} can need ${tier.viewportTiles} tiles.`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`Responses would exceed the Lambda limits; adjust the tiers in config.mjs.\n${problems.join('\n')}`);
  }
}

async function main() {
  const requested = process.argv.slice(2);
  const unknown = requested.filter((name) => !categories.some(({ placeCategory }) => placeCategory === name));
  if (unknown.length > 0) {
    throw new Error(`Unknown categories: ${unknown.join(', ')}.`);
  }
  const selected = requested.length === 0 ? categories : categories.filter(({ placeCategory }) => requested.includes(placeCategory));
  selected.forEach(checkTiers);

  const outputDirectory = path.join(generatedRoot, requested.length === 0 ? release : `${release}-partial`);
  const stagingDirectory = `${outputDirectory}.building`;
  await fs.rm(stagingDirectory, { recursive: true, force: true });
  const writer = new ArtifactWriter(stagingDirectory);

  const categoryResults = {};
  const sourceNames = [...new Set(selected.map(({ source }) => source))];
  for (const sourceName of sourceNames) {
    Object.assign(categoryResults, await buildSource(writer, sourceName, selected.filter(({ source }) => source === sourceName)));
  }
  checkLimits(categoryResults);

  await writer.writeJson('manifest.json', {
    schemaVersion: 1,
    format: 'coordinatecommons-place-boundaries',
    release,
    generatedAt: new Date().toISOString(),
    sources: sourceNames.map((name) => ({ name, url: sources[name].url, sha256: sources[name].sha256 })),
    limits: {
      bufferRatio: limits.bufferRatio,
      maximumTileObjects: limits.maximumTileObjects,
      maximumResponseBytes: limits.maximumResponseBytes,
    },
    categories: categoryResults,
  });
  await fs.writeFile(path.join(stagingDirectory, 'SHA256SUMS'), `${writer.checksums.join('\n')}\n`);

  await fs.rm(outputDirectory, { recursive: true, force: true });
  await fs.rename(stagingDirectory, outputDirectory);
  console.log(`Built ${outputDirectory}`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
