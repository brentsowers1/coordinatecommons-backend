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

async function validateQuality(paths, quality, expectedCountyIds, maximumTileUncompressedBytes) {
  const qualityDirectory = path.join(paths.tileDirectory, quality.name, `z${quality.indexZoom}`);
  const tileFiles = await findFiles(qualityDirectory, (filePath) => filePath.endsWith('.geojson.gz'));
  assert(
    tileFiles.length === quality.tileObjectCount,
    `${quality.name} manifest says ${quality.tileObjectCount} objects, found ${tileFiles.length}.`
  );

  const seenCountyIds = new Set();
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
  }

  assert(
    seenCountyIds.size === expectedCountyIds.size,
    `${quality.name} does not represent every county: expected ${expectedCountyIds.size}, found ${seenCountyIds.size}.`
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
