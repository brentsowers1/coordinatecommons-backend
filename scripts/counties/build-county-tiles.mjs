import { createReadStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import shapefile from 'shapefile';
import unzipper from 'unzipper';
import { feature as topojsonFeature } from 'topojson-client';
import { topology } from 'topojson-server';
import { presimplify, quantile, simplify } from 'topojson-simplify';
import {
  ensureDirectory,
  fileExists,
  findFiles,
  parseArguments,
  pathsForVintage,
  qualityBuckets,
  requiredArgument,
  resolveSource,
  sha256,
  sha256File,
  tileKeysForFeature,
  tileObjectRelativePath,
  toCountyFeature,
  writeJson,
} from './lib.mjs';
import { buildStateBoundaryFeatures, stateBoundaryChunkVertexLimit } from './state-boundaries.mjs';

const topologyQuantization = 10_000_000;

async function extractSourceArchive(paths, forceExtraction) {
  const shapefiles = await findFiles(paths.extractedDirectory, (filePath) =>
    filePath.toLowerCase().endsWith('.shp')
  ).catch(() => []);

  if (shapefiles.length === 1 && !forceExtraction) {
    return shapefiles[0];
  }

  await fs.rm(paths.extractedDirectory, { recursive: true, force: true });
  await ensureDirectory(paths.extractedDirectory);

  console.log(`Extracting ${paths.archivePath}`);
  const extractor = createReadStream(paths.archivePath).pipe(
    unzipper.Extract({ path: paths.extractedDirectory })
  );
  await extractor.promise();

  const extractedShapefiles = await findFiles(paths.extractedDirectory, (filePath) =>
    filePath.toLowerCase().endsWith('.shp')
  );
  if (extractedShapefiles.length !== 1) {
    throw new Error(
      `Expected exactly one .shp file after extraction, found ${extractedShapefiles.length}.`
    );
  }

  return extractedShapefiles[0];
}

async function readCountyFeatures(shapefilePath, source, allowCountChange) {
  console.log(`Reading ${shapefilePath}`);
  const collection = await shapefile.read(shapefilePath);
  const countiesById = new Map();

  for (const sourceFeature of collection.features) {
    const county = toCountyFeature(sourceFeature);
    if (!county) {
      continue;
    }
    if (countiesById.has(county.properties.placeId)) {
      throw new Error(`Duplicate county GEOID in source data: ${county.properties.placeId}.`);
    }
    countiesById.set(county.properties.placeId, county);
  }

  const counties = [...countiesById.values()].sort((left, right) =>
    left.properties.placeId.localeCompare(right.properties.placeId)
  );

  if (counties.length !== source.expectedCountyCount && !allowCountChange) {
    throw new Error(
      `Expected ${source.expectedCountyCount} counties for this vintage but found ${counties.length}. ` +
        'Review the source and rerun with --allow-count-change only after updating the design expectations.'
    );
  }

  return counties;
}

async function writeGzipJson(filePath, value) {
  const uncompressed = Buffer.from(JSON.stringify(value));
  const compressed = gzipSync(uncompressed, { level: 9 });
  await ensureDirectory(path.dirname(filePath));
  await fs.writeFile(filePath, compressed);
  return {
    compressedBytes: compressed.length,
    uncompressedBytes: uncompressed.length,
    sha256: sha256(compressed),
  };
}

async function buildQualityArtifacts(stagingDirectory, presimplifiedTopology, qualityBucket) {
  console.log(`Building ${qualityBucket.name}`);
  // Do not JSON serialize this topology to clone it: JSON turns the Infinity
  // endpoint weights that TopoJSON uses to preserve arcs into null values.
  // simplify() is non-mutating, so every tier can safely share this input.
  const threshold =
    qualityBucket.weightQuantile === 0
      ? Number.MIN_VALUE
      : quantile(presimplifiedTopology, qualityBucket.weightQuantile);
  const simplifiedTopology = simplify(presimplifiedTopology, threshold);
  const simplifiedCollection = topojsonFeature(
    simplifiedTopology,
    simplifiedTopology.objects.counties
  );

  if (simplifiedCollection.type !== 'FeatureCollection') {
    throw new Error(`Expected a FeatureCollection for ${qualityBucket.name}.`);
  }

  // Build the state borders from the same simplified arcs as the counties, so
  // they lie exactly on the county borders at this quality level.
  const stateBoundaries = buildStateBoundaryFeatures(
    simplifiedTopology,
    simplifiedTopology.objects.counties
  );

  const tilesByKey = new Map();
  const tileForKey = (tileKey) => {
    if (!tilesByKey.has(tileKey)) {
      tilesByKey.set(tileKey, { counties: [], stateBoundaries: [] });
    }
    return tilesByKey.get(tileKey);
  };
  for (const county of simplifiedCollection.features) {
    if (!county.geometry) {
      throw new Error(`Simplification removed county ${county.properties?.placeId}.`);
    }

    const tileKeys = tileKeysForFeature(county, qualityBucket.indexZoom);
    if (tileKeys.length === 0) {
      throw new Error(`County ${county.properties?.placeId} was not assigned to a tile.`);
    }

    for (const tileKey of tileKeys) {
      tileForKey(tileKey).counties.push(county);
    }
  }

  for (const stateBoundary of stateBoundaries) {
    const tileKeys = tileKeysForFeature(stateBoundary, qualityBucket.indexZoom);
    if (tileKeys.length === 0) {
      throw new Error(`State boundary ${stateBoundary.properties.id} was not assigned to a tile.`);
    }
    for (const tileKey of tileKeys) {
      tileForKey(tileKey).stateBoundaries.push(stateBoundary);
    }
  }

  let compressedBytes = 0;
  let uncompressedBytes = 0;
  const tileObjectChecksums = [];

  for (const [tileKey, tile] of [...tilesByKey.entries()].sort(([left], [right]) =>
    left.localeCompare(right)
  )) {
    const tileFeatures = tile.counties;
    const object = {
      type: 'FeatureCollection',
      features: tileFeatures.sort((left, right) =>
        left.properties.placeId.localeCompare(right.properties.placeId)
      ),
      stateBoundaries: {
        type: 'FeatureCollection',
        features: tile.stateBoundaries.sort((left, right) =>
          left.properties.id.localeCompare(right.properties.id)
        ),
      },
    };
    const relativePath = tileObjectRelativePath(qualityBucket, tileKey);
    const result = await writeGzipJson(path.join(stagingDirectory, 'tiles', relativePath), object);
    compressedBytes += result.compressedBytes;
    uncompressedBytes += result.uncompressedBytes;
    tileObjectChecksums.push({
      relativePath: `tiles/${relativePath}`,
      featureCount: tileFeatures.length,
      ...result,
    });
  }

  return {
    ...qualityBucket,
    simplificationThreshold: threshold,
    countyCount: simplifiedCollection.features.length,
    stateBoundaryCount: stateBoundaries.length,
    tileObjectCount: tileObjectChecksums.length,
    compressedBytes,
    uncompressedBytes,
    tileObjectChecksums,
  };
}

async function main() {
  const argumentsByName = parseArguments(process.argv.slice(2));
  const vintage = requiredArgument(argumentsByName, 'vintage');
  const source = resolveSource(vintage);
  const paths = pathsForVintage(vintage);

  if (!(await fileExists(paths.archivePath))) {
    throw new Error(
      `Source archive is missing. Run "npm run counties:download -- --vintage ${vintage}" first.`
    );
  }

  const shapefilePath = await extractSourceArchive(paths, argumentsByName.get('force-extract') === true);
  const counties = await readCountyFeatures(
    shapefilePath,
    source,
    argumentsByName.get('allow-count-change') === true
  );

  const countyFeatureCollection = { type: 'FeatureCollection', features: counties };
  console.log(`Creating national topology for ${counties.length.toLocaleString()} county features.`);
  const countyTopology = topology({ counties: countyFeatureCollection }, topologyQuantization);
  const presimplifiedTopology = presimplify(countyTopology);

  const stagingDirectory = `${paths.artifactDirectory}.building`;
  await fs.rm(stagingDirectory, { recursive: true, force: true });
  await ensureDirectory(stagingDirectory);

  const catalog = counties.map(({ properties }) => properties);
  const catalogResult = await writeGzipJson(path.join(stagingDirectory, 'catalog.json.gz'), {
    schemaVersion: 1,
    placeCategory: 'us-county',
    vintage: source.sourceVintage,
    counties: catalog,
  });

  const qualityResults = [];
  for (const qualityBucket of qualityBuckets) {
    qualityResults.push(
      await buildQualityArtifacts(stagingDirectory, presimplifiedTopology, qualityBucket)
    );
  }

  const manifest = {
    schemaVersion: 1,
    format: 'coordinatecommons-us-county-boundaries',
    placeCategory: 'us-county',
    vintage: source.sourceVintage,
    artifactRevision: source.artifactRevision,
    stateBoundaryChunkVertexLimit,
    sourceUrl: source.sourceUrl,
    sourceArchiveSha256: await sha256File(paths.archivePath),
    generatedAt: new Date().toISOString(),
    countyCount: counties.length,
    topologyQuantization,
    catalog: {
      relativePath: 'catalog.json.gz',
      ...catalogResult,
    },
    qualityBuckets: qualityResults.map(({ tileObjectChecksums, ...qualityResult }) => qualityResult),
  };
  await writeJson(path.join(stagingDirectory, 'manifest.json'), manifest);

  // Artifacts are generated and ignored by Git. Replacing this local directory
  // never deletes an already-published S3 vintage.
  await fs.rm(paths.artifactDirectory, { recursive: true, force: true });
  await fs.rename(stagingDirectory, paths.artifactDirectory);

  console.log(`Built artifacts in ${paths.artifactDirectory}`);
  console.log(`Manifest: ${paths.manifestPath}`);
  console.log(`County count: ${counties.length.toLocaleString()}`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
