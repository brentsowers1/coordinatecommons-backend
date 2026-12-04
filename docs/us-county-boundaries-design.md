# US County Boundaries: Technical Design

**Status:** Backend implementation complete; manual AWS deployment and configuration required before frontend implementation  
**Last updated:** 2026-11-29

This document preserves the agreed design for adding **US Counties** as a Coordinate Commons place category. It is intentionally implementation-oriented so work can resume in a later session.

## Decisions already made

| Topic | Decision |
| --- | --- |
| Place category | Add `us-county`, labelled **US Counties**. |
| Geography | Include the 50 states and the District of Columbia, including county-equivalent entities. Exclude US territories. |
| Stable identifier | Use the Census five-character county `GEOID`/FIPS code, such as `06075` for San Francisco County. |
| Boundary source | Download a pinned Census TIGER/Line vintage during a manual import. Do not call Census at application runtime. |
| Update cadence | Perform an intentional, manual import when upgrading to a new Census vintage, normally annually. |
| Geometry storage | Store versioned, preprocessed boundary artifacts in the private S3 bucket `coordinatecommons-boundaries`. |
| DynamoDB | Do not store boundary geometry in DynamoDB. DynamoDB remains suitable for visited-place records and optional county metadata later. |
| Runtime API | A Lambda reads only the needed preprocessed S3 artifacts for the map viewport and returns GeoJSON. |
| Public viewing | Signed-out visitors may view another user's public county map. Public county maps are read-only. |
| API access controls | The county-boundary API is public but constrained by explicit CORS, Lambda origin checks, API Gateway throttling, AWS WAF rate limiting, strict request validation, and private S3 storage. |
| Operational scripts | Every source-download, build, validation, bucket-provisioning, and S3-upload operation belongs in this backend repository. |

## Goals

1. Show county borders only for the current map area plus a small prefetch buffer.
2. Return coarse geometry when zoomed out and increasingly precise geometry when zoomed in.
3. Avoid downloading, rendering, or retaining all county geometry at once.
4. Support the existing visited/unvisited behavior for signed-in users.
5. Support signed-out viewing of public shared county maps.
6. Keep Census requests out of the runtime request path.
7. Make dataset updates repeatable, validated, attributable, and reversible.

## Non-goals for the first version

- US territories.
- A searchable, national list of all unvisited counties.
- Direct browser access to S3.
- A generic public boundary-query service.
- Automatic Census updates.
- DynamoDB as a spatial geometry database.

## Existing application constraints

- The frontend currently has static boundary datasets for US states, Canadian provinces, and countries.
- `usePlaceBoundariesLoader()` waits for static GeoJSON before `MapView` mounts the map. County loading cannot use that lifecycle because map bounds do not exist until the map has mounted.
- The current `StateBoundaryOverlay` creates individual Google Maps `Polygon` instances. Counties should use a separate GeoJSON-aware overlay rather than forcing flattened rings through the static overlay's data model.
- The visit APIs already persist a generic `placeType` and `placeId`; `us-county` plus a GEOID does not require a DynamoDB schema migration.
- The backend currently uses manually configured Lambda/API Gateway infrastructure. Until infrastructure-as-code is introduced, the runbook must document the required console configuration as well as provide repeatable local AWS CLI scripts.

## Architecture

```text
One-time, versioned import
  Census TIGER/Line county ZIP
    -> backend download script
    -> filter 50-state + DC geography
    -> topology-preserving simplification at several quality levels
    -> geographic tile/index generation
    -> artifact validation and manifest generation
    -> backend publishing script
    -> private S3 bucket

Runtime map request
  Browser map becomes idle
    -> buffered viewport request
    -> GetCountyBoundaries Lambda
    -> reads only matching S3 geometry artifacts
    -> de-duplicates GEOID features
    -> returns GeoJSON FeatureCollection
    -> Google Maps Data layer renders and handles interaction
```

The Lambda never downloads the full raw Census ZIP, never parses the national source dataset at request time, and never accepts an arbitrary source URL or S3 key from a caller.

## Dataset source and versioning

The import source is the official Census TIGER/Line county shapefile. The initial intended source is the 2026 vintage:

- Source directory: <https://www2.census.gov/geo/tiger/TIGER2026/COUNTY/>
- Expected source archive: `tl_2026_us_county.zip`

The importer must record the following in a generated manifest:

```json
{
  "schemaVersion": 1,
  "placeCategory": "us-county",
  "vintage": "2026-01-01",
  "sourceUrl": "https://www2.census.gov/geo/tiger/TIGER2026/COUNTY/tl_2026_us_county.zip",
  "sourceSha256": "...",
  "generatedAt": "...",
  "countyCount": 3144,
  "qualityBuckets": [5, 7, 9, 11, 13, 15]
}
```

`countyCount` is validated against the selected source vintage; the current expected count for the selected 50-state plus DC scope is 3,144. The manifest must be the actual authority when a later vintage changes county-equivalent geography.

The importer must filter explicitly by the 50 state FIPS codes plus `11` for DC. It must not use a loose geography name match and must exclude FIPS codes belonging to American Samoa, Guam, the Northern Mariana Islands, Puerto Rico, and the US Virgin Islands.

## Preprocessed S3 artifacts

S3 bucket:

```text
coordinatecommons-boundaries
```

Initial object layout:

```text
s3://coordinatecommons-boundaries/
  us-county/
    2026-01-01/
      manifest.json
      catalog.json.gz
      quality-5/z4/x{tileX}/y{tileY}.geojson.gz
      quality-7/z5/x{tileX}/y{tileY}.geojson.gz
      quality-9/z6/x{tileX}/y{tileY}.geojson.gz
      quality-11/z7/x{tileX}/y{tileY}.geojson.gz
      quality-13/z8/x{tileX}/y{tileY}.geojson.gz
      quality-15/z9/x{tileX}/y{tileY}.geojson.gz
```

The exact index zoom per quality bucket may be tuned while building the importer. It must be recorded in `manifest.json` and treated as part of the artifact format.

Each tile object contains complete simplified county features whose envelopes intersect that tile. A county may therefore appear in more than one tile object. At runtime, the Lambda de-duplicates features by GEOID.

The objects must contain complete features rather than geometry clipped to the tile edge. This avoids artificial border lines along internal tile boundaries when Google Maps draws polygon strokes.

A tile feature has this normalized form:

```json
{
  "type": "Feature",
  "geometry": { "type": "Polygon", "coordinates": [] },
  "properties": {
    "placeId": "06075",
    "name": "San Francisco County",
    "stateFips": "06"
  }
}
```

`geometry` may also be `MultiPolygon`. Geometry must remain valid GeoJSON and preserve holes and disjoint areas.

### State borders (artifact revision 2)

The county map draws state borders thicker than county borders. They are generated with the tiles so they lie exactly on the county borders, which a separate state dataset cannot do at high zoom.

- For each quality bucket, the builder takes the shared arcs of that bucket's simplified county topology (`topojson-client` `mesh`) where the counties on the two sides belong to different states. The border lines therefore use the same vertices as the county polygons.
- Borders are produced per pair of states, split into pieces of at most 100 vertices, and indexed into tiles by their own envelope. A piece is included in every tile it touches. A border piece can run along counties that are not in that tile, which is why the validator checks vertices per quality bucket rather than per tile.
- Each tile object has a `stateBoundaries` `FeatureCollection` next to `features`. A piece is a `LineString` feature with `properties: { id, stateFips: [a, b] }`, where `id` is `<a>-<b>/<line>/<piece>`.
- Only borders between two states are included. Coastlines, national borders, and states with no land neighbor (Alaska, Hawaii) have no state border line.
- The Lambda de-duplicates pieces by `id` and returns them as a top-level `stateBoundaries` `FeatureCollection` in the response. Tiles published without the member produce an empty collection, so the Lambda works with revision 1 data.
- `validate-county-tiles` checks the structure of each piece and that every vertex is also a county vertex at the same quality level.
- Published data is immutable, so revision 2 publishes to `us-county/2026-01-01-r2`. The manifest records `artifactRevision: 2`.

### Geometry-quality buckets

Initial simplification targets use topology-preserving TopoJSON weights. The quantile is sorted in descending weight order, so a smaller value produces a coarser result. The values are dataset-specific and intentionally avoid claiming a fixed meter error:

| Google Maps zoom | Bucket | Weight quantile | Index zoom |
| --- | --- | ---: | ---: |
| 5–6 | `quality-5` | 0.003 | 4 |
| 7–8 | `quality-7` | 0.010 | 5 |
| 9–10 | `quality-9` | 0.030 | 6 |
| 11–12 | `quality-11` | 0.070 | 7 |
| 13–14 | `quality-13` | 0.150 | 8 |
| 15+ | `quality-15` | 0.400 | 9 |

The highest tier intentionally remains simplified. Storing source-level geometry as complete features in every intersecting tile caused excessive S3 artifacts and response sizes, particularly for large Alaska county-equivalent areas.

Simplification must be topology-preserving and occur over the national source data before the data is indexed into tiles. That is necessary to keep shared county edges aligned.

The build implementation uses pinned Node-compatible TopoJSON packages in the backend `package.json` and lockfile.

## S3 bucket requirements

The bucket is private. It must have:

- Block Public Access enabled for all four settings.
- Bucket-owner-enforced object ownership.
- SSE-S3 (`AES256`) default encryption.
- Versioning enabled.
- No bucket CORS policy, because browsers never access it.

The user has already created `coordinatecommons-boundaries`. Before publishing artifacts, the runbook must verify its public-access block, ownership controls, encryption, and versioning.

The `create-boundary-bucket.ps1` script must be idempotent: it may confirm an already-owned bucket, but it must not delete or replace one. The script should use JSON files for AWS CLI JSON arguments rather than relying on fragile PowerShell quote escaping.

## GetCountyBoundaries Lambda

### API route

```text
GET /county-boundaries?west={lng}&south={lat}&east={lng}&north={lat}&zoom={zoom}
OPTIONS /county-boundaries
```

The route is intentionally unauthenticated so signed-out visitors can view public shared county maps. It returns public government geography only. It must not expose S3 object keys, list S3 objects, or return arbitrary source data.

### Request validation

The Lambda must:

1. Accept only finite numeric latitude/longitude bounds and an integer map zoom.
2. Restrict latitude to Web Mercator-safe bounds and longitude to `-180..180`.
3. Restrict zoom to `5..18` initially.
4. Expand the visible bounds by 25% in each direction for prefetching.
5. Canonicalize buffered bounds to the relevant index-grid cells.
6. Handle antimeridian crossing by splitting it into two bounded artifact reads.
7. Enforce a maximum number of tile objects and a maximum uncompressed response size.
8. Reject invalid or excessive requests with a documented `400` or `422` response.

The frontend must not make requests below zoom 5. It instead displays a prompt such as “Zoom in to view county boundaries.”

### Response

Successful responses return GeoJSON plus non-sensitive metadata:

```json
{
  "type": "FeatureCollection",
  "features": [],
  "metadata": {
    "vintage": "2026-01-01",
    "qualityBucket": 9,
    "coverage": {
      "west": -123.5,
      "south": 37.0,
      "east": -121.4,
      "north": 38.5
    }
  }
}
```

The response must have a bounded, cacheable payload and must never include geometry outside the selected category.

### Lambda S3 permissions

The Lambda execution role receives only the following bucket access, with the bucket name parameterized if needed:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListCountyBoundaryObjects",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::coordinatecommons-boundaries",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["us-county/*"]
        }
      }
    },
    {
      "Sid": "ReadCountyBoundaryObjects",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::coordinatecommons-boundaries/us-county/*"
    }
  ]
}
```

The Lambda should normally derive all object keys from its own manifest and request bounds, so a later refinement may remove `s3:ListBucket` entirely.

## Public API protections

### Important security limitation

A public browser API cannot prove that a request truly originated from the Coordinate Commons application. Browser headers such as `Origin` and `Referer` can be forged outside a browser, and any client-side API key would be public.

The controls below are defense in depth against casual reuse, cross-site browser access, and resource abuse. They are not user authentication.

### CORS allow-list

Allow only these origins initially:

```text
https://coordinatecommons.com
https://www.coordinatecommons.com
http://localhost:5173
http://127.0.0.1:5173
```

Allow methods `GET, OPTIONS` and only the headers needed by the browser request. Do not use `Access-Control-Allow-Origin: *` for this route.

### Lambda origin validation

For non-`OPTIONS` browser requests, the Lambda checks the `Origin` header against the same allow-list and returns `403` for an absent or unrecognized origin. This complements CORS but must not be described as authentication.

### Traffic controls

Configure API Gateway and AWS WAF:

| Control | Initial value | Purpose |
| --- | --- | --- |
| API Gateway steady throttle | 10 requests/second | Bound short bursts and accidental loops. |
| API Gateway burst throttle | 20 requests | Bound short bursts. |
| AWS WAF rate rule | 300 requests per IP per five minutes | Limit automated abuse. |
| Lambda request limits | Zoom, bounds, tile count, byte size | Prevent expensive or malformed queries. |

The frontend must debounce map movement and cache buffered coverage windows so normal navigation remains far below these limits.

An ordinary CloudFront cache must not be placed in front of this API unless the distribution validates access before serving cache entries. CloudFront otherwise could serve a cached response before API Gateway evaluates the origin policy. Browser caching and bounded warm-Lambda caching are sufficient initially.

## Frontend design

### Category and routing

Add `us-county` to the shared category definitions used by:

- `MyPlacesControl` option list, labelled **US Counties**.
- route validation in `src/routing/routes.js`.
- editor paths such as `/places/my/us-county`.
- public paths such as `/places/<username>/us-county`.
- public-page labels.
- shared visited and pending state slices.
- visit record API type/documentation and tests.

County visit saves use:

```json
{
  "placeType": "us-county",
  "placeId": "06075",
  "visited": true
}
```

The current SaveVisit/GetVisits DynamoDB schema is already keyed by `PlaceType`, so no migration is expected for this category.

### County map loading

Add a hook conceptually named `useViewportCountyBoundaries(map, enabled)`.

When `us-county` is selected, it must:

1. Wait for the Google Maps script and map instance, not for static region data.
2. Listen for the map `idle` event.
3. Debounce map movement by roughly 150–250 ms.
4. Read `map.getBounds()` and `map.getZoom()`.
5. Fetch a buffered viewport only when the visible viewport has left the cached coverage area or the quality bucket changed.
6. Abort superseded requests with `AbortController`.
7. Ignore stale responses using a request generation/key.
8. Keep currently visible county features until a replacement response succeeds.
9. Surface retryable errors without blocking the base Google map.

Static state/province/country behavior should remain unchanged. `MapView` needs a county-specific loading branch because its current static-boundary loader gates map creation.

### Rendering and interaction

Create a separate `CountyBoundaryOverlay` that uses the Google Maps JavaScript Data layer:

- add parsed GeoJSON directly;
- preserve polygons, multipolygons, and holes;
- retain one feature reference per GEOID;
- style features from visited state;
- handle click, hover, and mouseout at the Data-layer level;
- use the existing optimistic visit-toggle flow for editable maps;
- update styles after a visit toggle without refetching geometry;
- remove no-longer-needed viewport features after replacement data is ready.

The existing `StateBoundaryOverlay` may remain for static categories. A future refactor may unify both overlays, but that is not part of the first implementation.

### Public shared maps

`PublicPlacesPage` already passes `readOnly` behavior into the map flow. For a public `us-county` route:

- a signed-out visitor requests county boundaries without an access token;
- the existing public visited-place loader supplies the owner's county GEOIDs;
- county styling reflects the owner's visited set;
- map clicks and save calls remain disabled;
- county name/status inspection remains enabled.

### County list and summary behavior

Do not render a national “Not Visited” list containing thousands of counties.

For county maps, display a viewport-scoped section such as **Counties in this map area**, with visited and not-visited lists capped to a reasonable number of rows. Explain when additional counties are available by moving or zooming the map.

The importer generates a small name/identifier catalog and manifest. My Page uses lightweight catalog/manifest data for the total county count and the existing visited-place IDs for the visited count; it does not load county geometry to calculate totals.

A national county search and a complete visited-county name list are future enhancements, not first-version requirements.

## Backend repository deliverables

All operations reside under `C:\Code\coordinatecommons-backend`:

```text
coordinatecommons-backend/
  docs/
    us-county-boundaries-design.md
    county-boundaries-runbook.md
  scripts/
    counties/
      create-boundary-bucket.ps1
      download-census-source.mjs
      build-county-tiles.mjs
      validate-county-tiles.mjs
      publish-county-tiles.ps1
      config/
        s3-encryption.json
        ...
  lambdas/
    GetCountyBoundaries/
      index.js
  generated/
    county-boundaries/       # ignored by git
```

A root backend `package.json` and lockfile will pin script dependencies. Generated source archives, extracted shapefiles, intermediate geometry, and output tiles must be ignored by Git.

### Intended operations

```powershell
# Download a pinned Census vintage into ignored generated artifacts.
npm run counties:download -- --vintage 2026

# Produce topology-preserving geometry artifacts and gzip tile objects.
npm run counties:build -- --vintage 2026

# Verify source checksum, geography scope, count, tile coverage, geometry validity,
# duplicate behavior, output size limits, and manifest checksums.
npm run counties:validate -- --vintage 2026

# Upload only to a new vintage prefix. Refuse overwrite by default.
npm run counties:publish -- --vintage 2026 --bucket coordinatecommons-boundaries
```

Publishing must create a new prefix such as `us-county/2026-01-01/`; it must not delete a prior vintage. Switching the Lambda to a newly published vintage happens only after validation and visual checks. Rollback consists of returning the Lambda configuration to the prior manifest/vintage.

## Validation and acceptance criteria

### Dataset/import validation

- Validate the source archive checksum and source URL in the manifest.
- Validate every output feature has a five-character GEOID, non-empty name, valid geometry, and selected state FIPS.
- Confirm excluded territory FIPS codes are absent.
- Confirm every catalog GEOID is represented in at least one tile at every quality level.
- Confirm duplicate tile entries for a GEOID have equivalent geometry for the same quality level.
- Enforce per-object and projected Lambda response-size limits.
- Record generated artifact checksums in the manifest.

### Lambda validation

- Reject malformed coordinates, invalid zoom, oversized bounds, and unsupported methods.
- Return only deduplicated features covering the requested buffered viewport.
- Read only the configured S3 vintage/prefix.
- Return correct `400`, `403`, `422`, `429`, `502`, and `504` behavior where applicable.
- Reject absent/unapproved browser origins on regular requests.
- Never include arbitrary S3 paths or internal exception details in client responses.

### Frontend validation

- No county request before zoom 5.
- One buffered request after map idle, not a request for every map movement event.
- No repeated request while the map remains inside cached buffered coverage.
- A different zoom-quality bucket obtains appropriate geometry.
- Superseded/late responses cannot overwrite newer viewport data.
- County click toggles use `placeType: us-county` and the exact GEOID.
- Public county maps render the owner's visited county fills but cannot mutate them.
- County totals do not require downloading county geometry.
- Static categories continue to behave as before.

### Manual visual checks

Check dense county regions, coastal counties, islands, county equivalents, Alaska, state borders, high zoom, low zoom, initial loading, pan/zoom transitions, public shared county pages, and authenticated editing.

## Implementation sequence

1. Add backend package/script structure, Git ignore rules, and county runbook.
2. Implement and test the importer, tile builder, validator, manifest, and safe S3 publisher.
3. Add the `GetCountyBoundaries` Lambda and unit tests using mocked S3 responses.
4. Manually configure API Gateway, CORS, Lambda IAM, throttling, and WAF according to the runbook.
5. Add the `us-county` frontend category, routes, API client, viewport loader, and Data-layer overlay.
6. Add county-aware map list and My Page summary behavior.
7. Add public shared county-page coverage and end-to-end tests.
8. Run import validation, deploy a new S3 vintage, run visual checks, then enable the category in production.

## Open items to resolve during implementation

1. **Guest editing outside public shared pages:** signed-out public shared county maps are read-only. The first version should preserve this. Decide separately whether a signed-out visitor navigating directly to their own county editor should be allowed to make local-only county marks.
2. **AWS region and profile:** use the same region as the deployed API/Lambda. The runbook and scripts must accept these explicitly rather than assume `us-east-1`.
3. **Public API observability:** decide CloudWatch metrics and alarms for Lambda errors, WAF blocks, throttling, S3 read failures, and response size.
4. **Future short-lived public map token:** not required initially. It may be added later if WAF and rate limits do not sufficiently deter reuse.

## Sources

- Census TIGER/Line county source directory: <https://www2.census.gov/geo/tiger/TIGER2026/COUNTY/>
- Census TIGER/Line overview: <https://www.census.gov/geographies/mapping-files/time-series/geo/tiger-line-file.html>
- Google Maps JavaScript Data layer: <https://developers.google.com/maps/documentation/javascript/datalayer>

Source material is summarized and paraphrased in this document.
