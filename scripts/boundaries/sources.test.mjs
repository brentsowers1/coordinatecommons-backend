import assert from 'node:assert/strict';
import test from 'node:test';
import { naturalEarthUnits, reprojectFeatures, statcanUnits, tigerUnits } from './sources.mjs';

const geometry = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };

test('TIGER counties make up their states, and territories are left out', () => {
  const { units, catalogs } = tigerUnits([
    { properties: { STATEFP: '06', GEOID: '06075', NAMELSAD: 'San Francisco County' }, geometry },
    { properties: { STATEFP: '72', GEOID: '72001', NAMELSAD: 'Adjuntas Municipio' }, geometry },
  ]);

  assert.deepEqual(units.map(({ properties }) => properties.places), [{ 'us-county': '06075', 'us-state': '06' }]);
  assert.deepEqual(catalogs['us-county'], [{ placeId: '06075', name: 'San Francisco County', parentId: '06' }]);
  assert.equal(catalogs['us-state'].length, 51);
  assert.deepEqual(catalogs['us-state'].find(({ placeId }) => placeId === '06'), { placeId: '06', name: 'California', abbreviation: 'CA' });
});

test('Natural Earth areas that are not countries are merged into one or left out', () => {
  const { units, catalogs } = naturalEarthUnits([
    { properties: { ADM0_A3: 'KAZ', ADMIN: 'Kazakhstan' }, geometry },
    { properties: { ADM0_A3: 'KAB', ADMIN: 'Baikonur Cosmodrome' }, geometry },
    { properties: { ADM0_A3: 'BRT', ADMIN: 'Bir Tawil' }, geometry },
  ]);

  assert.deepEqual(units.map(({ properties }) => properties.places.country), ['KAZ', 'KAZ']);
  assert.deepEqual(catalogs.country, [{ placeId: 'KAZ', name: 'Kazakhstan' }]);
});

test('Statistics Canada provinces use PRUID and the English name', () => {
  const { units, catalogs } = statcanUnits([{ properties: { PRUID: '24', PRENAME: 'Quebec' }, geometry }]);

  assert.deepEqual(units[0].properties.places, { 'canada-state': '24' });
  assert.deepEqual(catalogs['canada-state'], [{ placeId: '24', name: 'Quebec' }]);
});

test('reprojects Statistics Canada Lambert coordinates to longitude/latitude', () => {
  const statcanLambert =
    'PROJCS["PCS_Lambert_Conformal_Conic",GEOGCS["GCS_North_American_1983",DATUM["D_North_American_1983",' +
    'SPHEROID["GRS_1980",6378137.0,298.257222101]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],' +
    'PROJECTION["Lambert_Conformal_Conic"],PARAMETER["False_Easting",6200000.0],PARAMETER["False_Northing",3000000.0],' +
    'PARAMETER["Central_Meridian",-91.86666666666666],PARAMETER["Standard_Parallel_1",49.0],' +
    'PARAMETER["Standard_Parallel_2",77.0],PARAMETER["Latitude_Of_Origin",63.390675],UNIT["Meter",1.0]]';

  const [reprojected] = reprojectFeatures(
    [{ properties: {}, geometry: { type: 'Polygon', coordinates: [[[6200000, 3000000]]] } }],
    statcanLambert
  );

  const [longitude, latitude] = reprojected.geometry.coordinates[0][0];
  assert.ok(Math.abs(longitude - -91.866667) < 1e-6);
  assert.ok(Math.abs(latitude - 63.390675) < 1e-6);
});
