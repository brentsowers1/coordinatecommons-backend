# Place Boundaries: Technical Design

**Status:** Approved design. Build pipeline implemented; Lambda, deployment and frontend not started. Canadian provinces are not built for now (their borders do not work yet); their source and adapter are kept, and adding the category back to `config.mjs` builds them again.
**Last updated:** 2026-12-08

Coordinate Commons draws four place categories on its map: US counties, US
states, Canadian provinces and countries. This document describes how all four
are built, stored, served and drawn by one system. It replaces the county-only
design in `us-county-boundaries-design.md` and the static GeoJSON files the
frontend used for states, provinces and countries. Those files used Natural
Earth 1:50m geometry at every zoom level, so borders were visibly wrong when
zoomed in.

The application is not public yet. Existing visit records and place IDs do not
need to be preserved.

## Goals

1. Every category gets geometry whose detail matches the zoom level, for the
   current map area only.
2. One pipeline, one artifact format, one Lambda and one frontend code path for
   every category, with no per-category special cases beyond source adapters
   and tier tables.
3. Response size is bounded by how much map is visible, not by how large a
   place is (Alaska, Russia and Canada are single places).
4. Datasets are pinned, validated, immutable once published, and reversible by
   changing one deployment parameter.

## Decisions

| Topic | Decision |
| --- | --- |
| Categories | `us-county`, `us-state`, `canada-state`, `country`. |
| Shapes | Fills are cut at tile edges and drawn without an outline. Borders are separate lines taken from the shared edges of the simplified shapes, including coastlines. |
| Hover | Fill opacity only, for every category. |
| County and state source | Census TIGER/Line 2026 counties (`tl_2026_us_county.zip`), 50 states plus DC. States are merged from their counties, so they include water areas (for example the Great Lakes), exactly as counties do. |
| Province source | Statistics Canada 2021 Census cartographic boundary file for provinces and territories (`lpr_000b21a_e.zip`). The cartographic file follows the shoreline. Open Government Licence – Canada; attribution required. |
| Country source | Natural Earth 1:10m Admin 0 Countries (`ne_10m_admin_0_countries`), release v5.1.2. Public domain. Short, explicit lists in the source config merge leased areas and bases into a country (Baikonur into Kazakhstan) and leave out entries that are not countries (Siachen Glacier, Bir Tawil). |
| Place IDs | Each source's own code, with no lookup table: county GEOID (`06075`), state FIPS (`06`), province PRUID (`35`), country Natural Earth `ADM0_A3` (`FRA`). A county's state is the first two digits of its ID. |
| Names | Only in catalogs, never in tiles. |
| Storage | One immutable release prefix per dataset build, containing all four categories, in the stack-owned private bucket. |
| Release selection | One SAM parameter, `BoundaryRelease`. Rollback is setting it back. |
| API | `GET /place-boundaries/{placeCategory}`, unauthenticated, protected by origin checks, CORS, throttling, WAF and request limits as before. |

## Architecture

```text
Build (manual, per release)
  pinned sources -> source adapter -> units -> one topology per source
    -> per tier: simplify -> fills (merge units per place) + border lines (arcs)
    -> cut fills and lines at tile edges
    -> catalogs + manifest, checked as built -> publish to releases/<release>/

Runtime
  map idle -> debounced, buffered viewport request
    -> GetPlaceBoundaries Lambda -> reads only the needed tiles
    -> joins each place's pieces
    -> fills on the clickable Data layer, lines on a second Data layer
```

## Sources

| Category | Source | Notes |
| --- | --- | --- |
| `us-county` | <https://www2.census.gov/geo/tiger/TIGER2026/COUNTY/tl_2026_us_county.zip> | The 50 states plus DC (FIPS table in `config.mjs`). 3,144 counties. |
| `us-state` | Same source as counties | 51 states, merged from their counties. Parent of counties. |
| `canada-state` | <https://www12.statcan.gc.ca/census-recensement/2021/geo/sip-pis/boundary-limites/files-fichiers/lpr_000b21a_e.zip> | 13 provinces and territories. Statistics Canada only serves its files to a browser that passes a JavaScript check, so this file is downloaded by hand. It is in a Lambert projection; the build reprojects it with the shipped `.prj`. |
| `country` | <https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_0_countries.geojson> | Natural Earth 1:10m, release v5.1.2, default (de facto) point of view. IDs from `ADM0_A3`, names from `ADMIN`. |

Every source is pinned by URL and SHA-256 in `scripts/boundaries/config.mjs`,
and the build refuses a file that does not match. The manifest records them.

Natural Earth lists some areas separately that are not countries. Leased
areas and foreign bases join the surrounding or owning country (Baikonur into
Kazakhstan, Guantanamo Bay into Cuba, Akrotiri and Dhekelia into the United
Kingdom), so the map has no holes in them. Unadministered or disputed slivers
and reefs (Bir Tawil, Siachen Glacier, the Cyprus buffer zone, Spratly
Islands and similar) are left out. That gives 245 countries.

Natural Earth 1:10m is still imprecise at city zoom. A sharper country source
later means a new adapter and a new release, nothing else.

## Build pipeline (`scripts/boundaries/`)

`scripts/boundaries/` replaces `scripts/counties/`.

| File | Contents |
| --- | --- |
| `config.mjs` | Release name, pinned sources, US state table, Natural Earth merge and exclude lists, tiers, limits. Changing anything here means a new release name. |
| `sources.mjs` | Checksum check and one adapter per source. |
| `geometry.mjs` | Simplification weights, small-ring protection, border lines, cutting at tile edges, response-size window. |
| `build.mjs` | Builds the release and checks it. |
| `download.mjs` | Downloads the sources that can be downloaded. |

### Commands

```bash
npm run boundaries:download   # into ignored generated/boundaries/sources/
npm run boundaries:build      # into ignored generated/boundaries/<release>/
npm run boundaries:build -- country us-state   # only these, into <release>-partial/ (never published)
npm test
```

### Units and places

Each source adapter returns **units**: polygons whose `places` property names
the place they belong to in every category cut from that source. A TIGER
county is a unit with `{ 'us-county': '06075', 'us-state': '06' }`; Baikonur
is a unit with `{ country: 'KAZ' }`. One topology is built per source. A
place's fill is the TopoJSON `merge` of its units, so counties, states and
the state borders on the county map all use the same vertices.

### Simplification

Each tier keeps detail for its second zoom level (its "detail zoom"). Vertex
weights are Visvalingam triangle areas measured in Web Mercator pixels, so one
rule works for every category: a vertex is removed when it adds less than
`simplificationAreaPixels` (4) square pixels at the detail zoom.

Simplification never removes the ends of an arc, but a ring of one or two
arcs (an island, an enclave such as the Vatican) has fewer than three of them
and could collapse. The strongest other vertices of such a ring get the ring's
own area as their weight, so a ring stays at least a triangle while it is at
least the threshold in size. Every ring is kept at a category's finest tier, so
every place can be found when zoomed in.

Coordinates are rounded to a tenth of a pixel at the detail zoom (3 decimal
places at zoom 4, 6 at zoom 16).

### Border lines

The border lines of a category are every topology arc between two different
places, or between a place and nothing (coastlines, outer borders). Arcs
inside one place, such as county lines on the state map, are left out. A line
carries `placeIds` (one or two) and `parentBorder`, which is true on the
county map for arcs between counties of different states.

Segments along the world's edge (the antimeridian, and Antarctica's closure
along the South Pole) are dropped; Natural Earth adds them to close polygons.
An arc that one unit runs out along and back (a zero-width spike, which TIGER
has in two places) is not a border. Neither is the arc of a ring that
simplification has reduced to a single point. Statistics Canada's file has a
very large number of small islands, and before this rule their leftover points
made the province zoom 0 response 28 MB instead of 0.04 MB.

### Cutting at tile edges

Fills and lines are both cut at exact tile edges, with no overlap. Fills use a
Sutherland-Hodgman polygon clip; it can leave zero-width edges along a cut,
which draw nothing because fills have no outline. Lines use a Liang-Barsky
segment clip, so a line's pieces in neighbouring tiles meet at the tile edge.
Cutting is recursive from the world tile, so each level only clips its
parent's pieces. Because nothing is repeated between tiles, the Lambda does
not need to remove duplicates.

### Artifact layout

```text
generated/boundaries/<release>/        # published as releases/<release>/
  manifest.json
  SHA256SUMS                           # every other file, sha256sum -c format
  <category>/catalog.json
  <category>/tiles/zoom-<minimumZoom>/<x>/<y>.json.gz
```

Tile object (gzip-compressed JSON). A tile holds every place and border piece
inside it; tiles with nothing in them are not written.

```json
{
  "fills": [
    { "type": "Feature", "properties": { "placeId": "06" }, "geometry": { "type": "MultiPolygon", "coordinates": [] } }
  ],
  "borders": [
    {
      "type": "Feature",
      "properties": { "placeIds": ["06", "32"], "parentBorder": false },
      "geometry": { "type": "MultiLineString", "coordinates": [] }
    }
  ]
}
```

Catalog:

```json
{
  "placeCategory": "us-state",
  "release": "2026-r1",
  "minimumZoom": 0,
  "places": [{ "placeId": "06", "name": "California", "abbreviation": "CA" }]
}
```

County places carry `parentId` (their state's ID). States carry
`abbreviation` for "County, ST" labels.

Manifest:

```json
{
  "schemaVersion": 1,
  "format": "coordinatecommons-place-boundaries",
  "release": "2026-r1",
  "generatedAt": "...",
  "sources": [{ "name": "tigerCounties", "url": "...", "sha256": "..." }],
  "limits": { "bufferRatio": 0.25, "maximumTileObjects": 64, "maximumResponseBytes": 3000000 },
  "categories": {
    "us-state": {
      "minimumZoom": 0,
      "placeCount": 51,
      "tiers": [
        {
          "name": "zoom-0", "minimumZoom": 0, "maximumZoom": 2, "indexZoom": 0,
          "tileCount": 1, "compressedBytes": 0, "largestResponseBytes": 0, "viewportTiles": 1
        }
      ]
    }
  }
}
```

The Lambda reads tiers and limits from the manifest, so they have one source.

### Tiers

| Category | Zoom ranges → index zoom |
| --- | --- |
| `us-county` | 5–6→5, 7–8→7, 9–10→8, 11–12→8, 13–14→9, 15–18→10 |
| `us-state` | 0–2→0, 3–4→2, then the county tiers |
| `canada-state` | 0–2→0, 3–4→2, 5–6→4, 7–8→6, 9–10→8, 11–18→10 |
| `country` | 0–2→0, 3–4→2, 5–6→4, 7–8→5, 9–18→6 |

The last tier of each category ends where its source runs out of detail
(about zoom 16 for TIGER, 9 for Natural Earth 1:10m). Statistics Canada's
file has more detail than zoom 12, but keeping more along Canada's Arctic
coastline would need hundreds of thousands of tiles, so provinces stop there. Index zoom trades tile
count against response size: a response covers whole tiles, so larger tiles
add more geometry around the viewport. At zooms 5 to 8 a county viewport holds
thousands of counties, so those tiers use small tiles.

### Checks

The build checks its output as it goes and writes nothing if a check fails
(it builds into a `.building` directory and renames it at the end):

- every source file matches its pinned checksum;
- IDs are unique and in the source's format; every place in a tile is in the
  catalog;
- cutting keeps each place's area (pieces against the uncut shape);
- every catalog place has area at its category's finest tier;
- no source ring crosses the antimeridian, and no arc borders more than two
  areas;
- tiers are contiguous and reach zoom 18;
- at every tier, no placement of a padded viewport can exceed
  `maximumResponseBytes` or `maximumTileObjects`. The viewport is 1450×800
  CSS pixels (the app's map is at most 1450 px wide, in Pico's widest
  container, and 480 px tall), padded by the Lambda's 25% on each side, at
  the tier's lowest zoom. The build prints each tier's largest response.

Oversized responses are fixed at build time by tuning tiers. The frontend does
not split and retry requests.

### Publish

`scripts/publish-boundaries.sh` in the deployment repository uploads a built
release and refuses to overwrite an existing `releases/<release>/manifest.json`.
Data is published before `BoundaryRelease` points at it.

## GetPlaceBoundaries Lambda

### Route

```text
GET /place-boundaries/{placeCategory}?west={lng}&south={lat}&east={lng}&north={lat}&zoom={zoom}
```

CORS preflight is handled by the existing `HandleCorsPreflight` function.

### Behaviour

1. Reject a disallowed or missing `Origin` with 403.
2. Accept only categories present in the release manifest (otherwise 404).
3. Validate finite bounds, Web Mercator latitude limits, `-180..180`
   longitude, and an integer zoom within the category's tiers (otherwise 400
   or 422).
4. Add the manifest's `bufferRatio` (25%) on every side, split across the
   antimeridian if needed, and list the covering tiles at the tier's index
   zoom.
5. Reject more than the manifest's `maximumTileObjects` tiles or a body over
   its `maximumResponseBytes` with 422. The build guarantees neither happens
   for the app's map, so these only stop unusual requests.
6. Read the tiles (missing tiles are empty), join each place's fill pieces
   into one `MultiPolygon` by concatenating coordinates, and concatenate the
   border pieces. Tiles never repeat geometry, so nothing is de-duplicated.
7. Cache the manifest and recently read tiles in the warm Lambda.

There are no width or height limits; tile count and byte limits bound the work.

### Response

```json
{
  "type": "FeatureCollection",
  "features": [],
  "borders": { "type": "FeatureCollection", "features": [] },
  "metadata": {
    "release": "2026-r1",
    "minimumZoom": 7,
    "maximumZoom": 8,
    "coverage": { "south": 0, "north": 0, "longitudeSegments": [{ "west": 0, "east": 0 }] }
  }
}
```

The client may reuse a response while the map zoom is within
`minimumZoom..maximumZoom` and the visible bounds are inside `coverage`.

Errors are `{ "Error": "<safe message>" }` with no S3 keys or exception
details.

## Infrastructure (deployment repository)

- `PlaceBoundariesFunction` and its log group replace `CountyBoundariesFunction`.
- Parameter `BoundaryRelease` replaces `BoundaryPrefix`; the Lambda reads
  `releases/<BoundaryRelease>/`.
- IAM: `s3:GetObject` on `releases/*` and `s3:ListBucket` on the bucket (so a
  missing tile is a 404, not AccessDenied).
- Routes `GET /place-boundaries/{placeCategory}` and the matching `OPTIONS`
  route on the preflight function. The `/county-boundaries` routes are removed.
- Output `PlaceBoundariesEndpoint` replaces `CountyBoundariesEndpoint`.
- Throttling (10 req/s, burst 20) and the WAF rule (300 requests per IP per
  5 minutes) are unchanged.

## Frontend

| Area | Design |
| --- | --- |
| Catalogs | Release catalogs are committed to `src/data/catalogs/<category>.json`. They replace `staticPlaceIds.js` and the hand-kept table in `usStateCounties.js`. Totals are catalog lengths; counties per state come from grouping by `parentId`. |
| Categories | `placeCategories.js` gives every category the same shape. `boundaryAssetPath` and the `placeIds: null` case are removed. |
| Loader | `useViewportPlaceBoundaries(map, placeCategory)` replaces `usePlaceBoundariesLoader` and `useViewportCountyBoundaries`. It debounces idle events, aborts superseded requests, ignores stale responses and keeps a cache per category. |
| API client | `fetchPlaceBoundaries(placeCategory, viewport, signal)`; config `placeBoundariesApiUrl`. |
| Fills | `PlaceBoundaryOverlay` draws fills with no outline and one hover style (fill opacity). One feature per place, as today. |
| Lines | `BoundaryLineOverlay` draws `borders` on a second, non-clickable `google.maps.Data` layer: weight 3 for `parentBorder` lines, weight 1 otherwise. It replaces `StateOutlineOverlay`. |
| MapView | One path for every category. Minimum zoom comes from the catalog. Zoom prompt, loading and error text use the category's noun. |
| Lists | States, provinces and countries list every catalog place. Counties keep the viewport-only list capped at 50 rows. |
| Removed | `public/data/*.geojson.json`, `placeBoundaries.js`, the county 422 split-and-retry code, `countyQualityBucketForZoom`. |

## Cutover

1. Fill-seam check on state tiers (done; see Risks).
2. Build and publish `releases/2026-r1`.
3. Deploy the stack after reviewing its change set.
4. Merge the frontend.
5. Old visit records and guest marks with old state and country IDs no longer
   match any catalog and are ignored. They may be deleted from the dev table
   with explicit approval.
6. With explicit approval, delete the old `us-county/*` prefixes using a
   release-aware version of `delete-county-data-prefix.sh`.

## Testing

- Backend unit tests (`npm test`): source adapters, reprojection, cutting
  fills and lines, border-line rules (`parentBorder`, spikes, world edges),
  and the response-size window; the Lambda against mocked S3 (carrying over
  the useful county Lambda tests).
- Frontend unit tests: loader caching and stale handling, both overlays, and
  catalog-derived totals.
- e2e: specs use the new IDs (for example `06` instead of `CA`) and wait for
  viewport boundaries for every category.
- Manual: low and high zoom for each category, tile edges, antimeridian
  places, Alaska, Great Lakes, shared public maps, editing.

## Risks

- **Fill seams (checked, not a problem).** The concern was that
  semi-transparent fills joined from tile pieces would show anti-aliasing
  seams at tile edges. A prototype cut Midwest state fills from the TIGER
  counties at index zooms 5, 6 and 7. It joined the pieces into one
  MultiPolygon per state, as the Lambda will, and drew them on a blank Google
  map with no outline at 0.5 opacity. Inside Illinois, a 240×240 px box centred
  on a tile corner had zero off-colour pixels at map zooms 7, 8, 9, 10, 11, 12
  and 15, at device scale factors 1, 1.25, 1.5 and 2. Tested in headless
  Chromium only. If a seam is ever seen in another browser, the fallback is for
  the Lambda to union each place's pieces into one shape, at some CPU cost.
- **Countries at city zoom.** Natural Earth 1:10m drifts from the base map at
  high zoom. Accepted for now.

## Sources

- Census TIGER/Line: <https://www.census.gov/geographies/mapping-files/time-series/geo/tiger-line-file.html>
- Statistics Canada boundary files: <https://www12.statcan.gc.ca/census-recensement/2021/geo/sip-pis/boundary-limites/index2021-eng.cfm?year=21>
- Natural Earth: <https://www.naturalearthdata.com/> and <https://github.com/nvkelso/natural-earth-vector/releases>
- Google Maps Data layer: <https://developers.google.com/maps/documentation/javascript/datalayer>
