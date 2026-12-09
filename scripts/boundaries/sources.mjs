// Reads each pinned source into "units": GeoJSON features whose
// `properties.places` gives the place the unit belongs to in every category
// cut from that source. Places made of several units (a state of counties,
// Kazakhstan with Baikonur) are merged later.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import proj4 from 'proj4';
import shapefile from 'shapefile';
import unzipper from 'unzipper';
import { naturalEarthExclude, naturalEarthMergeInto, sources, usStates } from './config.mjs';
import { fileExists, generatedRoot, sha256, sourceDirectory } from './lib.mjs';

export async function verifiedSourcePath(name) {
  const source = sources[name];
  const filePath = path.join(sourceDirectory, source.file);
  if (!(await fileExists(filePath))) {
    throw new Error(
      source.manualDownload
        ? `Download ${source.url} in a browser and save it as ${filePath}.`
        : `${filePath} is missing. Run "npm run boundaries:download" first.`
    );
  }
  const checksum = sha256(await fs.readFile(filePath));
  if (source.sha256 === null) {
    throw new Error(`${source.file} has no pinned checksum. Check the file, then set sha256: '${checksum}' in config.mjs.`);
  }
  if (checksum !== source.sha256) {
    throw new Error(`${source.file} has checksum ${checksum}, expected ${source.sha256}.`);
  }
  return filePath;
}

function unit(places, geometry) {
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) {
    throw new Error(`${JSON.stringify(places)} has unsupported geometry ${geometry?.type}.`);
  }
  return { type: 'Feature', properties: { places }, geometry };
}

function byPlaceId(left, right) {
  return left.placeId.localeCompare(right.placeId);
}

/** Census TIGER/Line counties, giving counties and the states they make up. */
export function tigerUnits(features) {
  const units = [];
  const counties = [];
  for (const { properties, geometry } of features) {
    const stateId = properties.STATEFP;
    if (!usStates[stateId]) {
      continue;
    }
    if (!/^\d{5}$/.test(properties.GEOID) || !properties.GEOID.startsWith(stateId)) {
      throw new Error(`County has an invalid GEOID: ${properties.GEOID}.`);
    }
    units.push(unit({ 'us-county': properties.GEOID, 'us-state': stateId }, geometry));
    counties.push({ placeId: properties.GEOID, name: properties.NAMELSAD, parentId: stateId });
  }
  const states = Object.entries(usStates).map(([placeId, [abbreviation, name]]) => ({ placeId, name, abbreviation }));
  return { units, catalogs: { 'us-county': counties.sort(byPlaceId), 'us-state': states.sort(byPlaceId) } };
}

/** Statistics Canada provinces and territories, already in longitude/latitude. */
export function statcanUnits(features) {
  const units = [];
  const provinces = [];
  for (const { properties, geometry } of features) {
    if (!/^\d{2}$/.test(properties.PRUID)) {
      throw new Error(`Province has an invalid PRUID: ${properties.PRUID}.`);
    }
    units.push(unit({ 'canada-state': properties.PRUID }, geometry));
    provinces.push({ placeId: properties.PRUID, name: properties.PRENAME });
  }
  return { units, catalogs: { 'canada-state': provinces.sort(byPlaceId) } };
}

/** Natural Earth admin-0 countries, applying the merge and exclude lists. */
export function naturalEarthUnits(features) {
  const units = [];
  const countries = [];
  for (const { properties, geometry } of features) {
    const id = properties.ADM0_A3;
    if (!/^[A-Z]{3}$/.test(id)) {
      throw new Error(`Country has an invalid ADM0_A3: ${id}.`);
    }
    if (naturalEarthExclude.has(id)) {
      continue;
    }
    units.push(unit({ country: naturalEarthMergeInto[id] ?? id }, geometry));
    if (!naturalEarthMergeInto[id]) {
      countries.push({ placeId: id, name: properties.ADMIN });
    }
  }
  return { units, catalogs: { country: countries.sort(byPlaceId) } };
}

function reprojectCoordinates(coordinates, toLongitudeLatitude) {
  return typeof coordinates[0] === 'number'
    ? toLongitudeLatitude(coordinates)
    : coordinates.map((value) => reprojectCoordinates(value, toLongitudeLatitude));
}

/** Converts projected features to longitude/latitude using a `.prj` WKT. */
export function reprojectFeatures(features, projectionWkt) {
  const converter = proj4(projectionWkt, 'WGS84');
  const toLongitudeLatitude = (point) => converter.forward([point[0], point[1]]);
  return features.map((feature) => ({
    ...feature,
    geometry: { ...feature.geometry, coordinates: reprojectCoordinates(feature.geometry.coordinates, toLongitudeLatitude) },
  }));
}

async function readZippedShapefile(zipPath) {
  const directory = path.join(generatedRoot, 'extracted', path.basename(zipPath, '.zip'));
  if (!(await fileExists(directory))) {
    await (await unzipper.Open.file(zipPath)).extract({ path: `${directory}.partial` });
    await fs.rename(`${directory}.partial`, directory);
  }
  const names = await fs.readdir(directory);
  const withExtension = (extension) => names.find((name) => name.toLowerCase().endsWith(extension));
  const shp = withExtension('.shp');
  if (!shp) {
    throw new Error(`${zipPath} contains no .shp file.`);
  }
  const read = async (extension) =>
    withExtension(extension) ? (await fs.readFile(path.join(directory, withExtension(extension)), 'utf8')).trim() : null;
  // Without a .cpg file, the dBASE default (windows-1252) applies.
  const encoding = (await read('.cpg')) || 'windows-1252';
  const collection = await shapefile.read(path.join(directory, shp), undefined, { encoding });
  return { features: collection.features, projectionWkt: await read('.prj') };
}

/** Reads one source into units and catalogs. */
export async function readSource(name) {
  const filePath = await verifiedSourcePath(name);
  if (name === 'tigerCounties') {
    return tigerUnits((await readZippedShapefile(filePath)).features);
  }
  if (name === 'statcanProvinces') {
    const { features, projectionWkt } = await readZippedShapefile(filePath);
    return statcanUnits(projectionWkt ? reprojectFeatures(features, projectionWkt) : features);
  }
  if (name === 'naturalEarthCountries') {
    return naturalEarthUnits(JSON.parse(await fs.readFile(filePath, 'utf8')).features);
  }
  throw new Error(`Unknown source ${name}.`);
}
