import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  featureCoverage,
  fileExists,
  findFiles,
  includedStateFips,
  parseArguments,
  pathsForVintage,
  readJson,
  requiredArgument,
  resolveSource,
  sha256,
  sha256File,
} from './lib.mjs';

const defaultMaximumTileUncompressedBytes = 1_500_000;

async function readGzipJson(filePath) {
  const compressed = await fs.readFile(filePath);
  return {
    compressed,
    value: JSON.parse(gunzipSync(compressed).toString('utf8')),
  };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function validateFeature(feature, expectedCountyIds, filePath) {
  assert(feature && feature.type === 'Feature', `${filePath} contains a non-Feature value.`);
  const properties = feature.properties || {};
  assert(/^\d{5}$/.test(properties.placeId || ''), `${filePath} contains an invalid placeId.`);
  assert(expectedCountyIds.has(properties.placeId), `${filePath} contains unknown GEOID ${properties.placeId}.`);
  assert(includedStateFips.has(properties.stateFips), `${filePath} contains excluded state ${properties.stateFips}.`);
  assert(typeof properties.name === 'string' && properties.name.length > 0, `${filePath} contains an unnamed county.`);
  assert(
    feature.geometry && ['Polygon', 'MultiPolygon'].includes(feature.geometry.type),
    `${filePath} contains an invalid geometry for ${properties.placeId}.`
  );
  featureCoverage(feature);
}

function vertexKey([longitude, latitude]) {
  return `${longitude},${latitude}`;
}

// Removes every vertex used by these counties from `pendingVertexKeys`.
function removeCountyVertexKeys(counties, pendingVertexKeys) {
  const removeRing = (ring) => ring.forEach((position) => pendingVertexKeys.delete(vertexKey(position)));
  for (const county of counties) {
    const { type, coordinates } = county.geometry;
    const polygons = type === 'Polygon' ? [coordinates] : coordinates;
    polygons.forEach((polygon) => polygon.forEach(removeRing));
  }
}

// Checks one state border's shape. Whether its vertices lie on county borders
// is checked per quality bucket, after every tile has been read.
function validateStateBoundary(feature, filePath) {
  assert(feature && feature.type === 'Feature', `${filePath} contains a non-Feature state boundary.`);
  const properties = feature.properties || {};
  assert(
    /^\d{2}-\d{2}\/\d+\/\d+$/.test(properties.id || ''),
    `${filePath} contains an invalid state boundary id.`
  );
  assert(
    Array.isArray(properties.stateFips) &&
      properties.stateFips.length === 2 &&
      properties.stateFips[0] < properties.stateFips[1] &&
      properties.stateFips.every((stateFips) => includedStateFips.has(stateFips)) &&
      properties.id.startsWith(`${properties.stateFips[0]}-${properties.stateFips[1]}/`),
    `${filePath} state boundary ${properties.id} has invalid states.`
  );
  assert(
    feature.geometry &&
      feature.geometry.type === 'LineString' &&
      Array.isArray(feature.geometry.coordinates) &&
      feature.geometry.coordinates.length >= 2,
    `${filePath} state boundary ${properties.id} is not a line.`
  );
}

async function validateQuality(paths, quality, expectedCountyIds, maximumTileUncompressedBytes) {
  const qualityDirectory = path.join(paths.tileDirectory, quality.name, `z${quality.indexZoom}`);
  const tileFiles = await findFiles(qualityDirectory, (filePath) => filePath.endsWith('.geojson.gz'));
  assert(
    tileFiles.length === quality.tileObjectCount,
    `${quality.name} manifest says ${quality.tileObjectCount} objects, found ${tileFiles.length}.`
  );

  const seenCountyIds = new Set();
  const seenStateBoundaryIds = new Set();
  const stateBorderVertexKeys = new Set();
  let compressedBytes = 0;
  let uncompressedBytes = 0;

  for (const tileFile of tileFiles) {
    const { compressed, value } = await readGzipJson(tileFile);
    const decoded = Buffer.from(JSON.stringify(value));
    compressedBytes += compressed.length;
    uncompressedBytes += decoded.length;

    assert(value.type === 'FeatureCollection', `${tileFile} is not a FeatureCollection.`);
    assert(Array.isArray(value.features), `${tileFile} does not contain a features array.`);
    assert(
      decoded.length <= maximumTileUncompressedBytes,
      `${tileFile} exceeds the ${maximumTileUncompressedBytes.toLocaleString()} byte uncompressed tile limit.`
    );

    const idsInTile = new Set();
    for (const feature of value.features) {
      validateFeature(feature, expectedCountyIds, tileFile);
      assert(
        !idsInTile.has(feature.properties.placeId),
        `${tileFile} contains duplicate GEOID ${feature.properties.placeId}.`
      );
      idsInTile.add(feature.properties.placeId);
      seenCountyIds.add(feature.properties.placeId);
    }

    const stateBoundaries = value.stateBoundaries;
    assert(
      stateBoundaries &&
        stateBoundaries.type === 'FeatureCollection' &&
        Array.isArray(stateBoundaries.features),
      `${tileFile} does not contain a stateBoundaries FeatureCollection.`
    );
    const stateBoundaryIdsInTile = new Set();
    for (const stateBoundary of stateBoundaries.features) {
      validateStateBoundary(stateBoundary, tileFile);
      stateBoundary.geometry.coordinates.forEach((position) =>
        stateBorderVertexKeys.add(vertexKey(position))
      );
      assert(
        !stateBoundaryIdsInTile.has(stateBoundary.properties.id),
        `${tileFile} contains duplicate state boundary ${stateBoundary.properties.id}.`
      );
      stateBoundaryIdsInTile.add(stateBoundary.properties.id);
      seenStateBoundaryIds.add(stateBoundary.properties.id);
    }
  }

  assert(
    seenCountyIds.size === expectedCountyIds.size,
    `${quality.name} does not represent every county: expected ${expectedCountyIds.size}, found ${seenCountyIds.size}.`
  );
  // A state border must lie exactly on county borders, which is what keeps the
  // thick state line aligned with the thin county lines at every zoom. Every
  // border vertex must therefore be a vertex of some county at this quality.
  // A border piece can run along counties that are in other tiles, so this
  // check spans the whole bucket rather than a single tile.
  for (const tileFile of tileFiles) {
    removeCountyVertexKeys((await readGzipJson(tileFile)).value.features, stateBorderVertexKeys);
  }
  assert(
    stateBorderVertexKeys.size === 0,
    `${quality.name} has ${stateBorderVertexKeys.size} state border vertices that are not on a county border, e.g. ${[...stateBorderVertexKeys][0]}.`
  );

  assert(seenStateBoundaryIds.size > 0, `${quality.name} contains no state boundaries.`);
  assert(
    seenStateBoundaryIds.size === quality.stateBoundaryCount,
    `${quality.name} manifest says ${quality.stateBoundaryCount} state boundaries, found ${seenStateBoundaryIds.size}.`
  );
  assert(
    compressedBytes === quality.compressedBytes,
    `${quality.name} compressed-byte total does not match the manifest.`
  );
  assert(
    uncompressedBytes === quality.uncompressedBytes,
    `${quality.name} uncompressed-byte total does not match the manifest.`
  );

  return { tileFiles: tileFiles.length, compressedBytes, uncompressedBytes };
}

async function main() {
  const argumentsByName = parseArguments(process.argv.slice(2));
  const vintage = requiredArgument(argumentsByName, 'vintage');
  const paths = pathsForVintage(vintage);
  const source = resolveSource(vintage);
  const maximumTileUncompressedBytes = Number(
    argumentsByName.get('max-tile-bytes') || defaultMaximumTileUncompressedBytes
  );

  assert(Number.isSafeInteger(maximumTileUncompressedBytes) && maximumTileUncompressedBytes > 0, 'The maximum tile size must be a positive integer.');
  assert(await fileExists(paths.manifestPath), `Missing manifest: ${paths.manifestPath}`);
  assert(await fileExists(paths.catalogPath), `Missing catalog: ${paths.catalogPath}`);

  const manifest = await readJson(paths.manifestPath);
  assert(manifest.schemaVersion === 1, 'Unsupported manifest schema version.');
  assert(manifest.placeCategory === 'us-county', 'Manifest place category must be us-county.');
  assert(manifest.vintage === source.sourceVintage, 'Manifest vintage does not match the selected source.');
  assert(
    manifest.artifactRevision === source.artifactRevision,
    `Manifest artifact revision ${manifest.artifactRevision} does not match the expected revision ${source.artifactRevision}.`
  );
  assert(Array.isArray(manifest.qualityBuckets), 'Manifest does not declare quality buckets.');

  const { compressed: catalogCompressed, value: catalog } = await readGzipJson(paths.catalogPath);
  assert(sha256(catalogCompressed) === manifest.catalog.sha256, 'Catalog checksum does not match the manifest.');
  assert(catalog.type === undefined && Array.isArray(catalog.counties), 'Catalog format is invalid.');
  assert(catalog.counties.length === manifest.countyCount, 'Catalog count does not match the manifest.');

  const countyIds = new Set();
  for (const county of catalog.counties) {
    assert(/^\d{5}$/.test(county.placeId || ''), 'Catalog contains an invalid GEOID.');
    assert(includedStateFips.has(county.stateFips), `Catalog contains excluded state ${county.stateFips}.`);
    assert(!countyIds.has(county.placeId), `Catalog contains duplicate GEOID ${county.placeId}.`);
    countyIds.add(county.placeId);
  }

  assert(
    manifest.countyCount === source.expectedCountyCount || argumentsByName.get('allow-count-change') === true,
    `Manifest contains ${manifest.countyCount} counties; expected ${source.expectedCountyCount}.`
  );

  if (await fileExists(paths.archivePath)) {
    assert(
      (await sha256File(paths.archivePath)) === manifest.sourceArchiveSha256,
      'The source archive checksum does not match the manifest.'
    );
  }

  for (const quality of manifest.qualityBuckets) {
    const result = await validateQuality(paths, quality, countyIds, maximumTileUncompressedBytes);
    console.log(
      `${quality.name}: ${result.tileFiles.toLocaleString()} tiles, ${result.compressedBytes.toLocaleString()} compressed bytes`
    );
  }

  console.log(`Validated ${manifest.countyCount.toLocaleString()} county records for ${manifest.vintage}.`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
