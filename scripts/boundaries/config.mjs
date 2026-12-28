// Everything that decides what a boundary release contains. Published releases
// are immutable, so changing anything here means a new `release` name.

export const release = '2026-r2';

/**
 * Pinned source files. `sha256` is the checksum of the downloaded file; the
 * build refuses a file that does not match.
 */
export const sources = {
  tigerCounties: {
    url: 'https://www2.census.gov/geo/tiger/TIGER2026/COUNTY/tl_2026_us_county.zip',
    file: 'tl_2026_us_county.zip',
    sha256: 'b527c9ba7aeb8f17ef118f026eae5e5a938aa1d00b873bc32342d0dce59321c0',
  },
  statcanProvinces: {
    url: 'https://www12.statcan.gc.ca/census-recensement/2021/geo/sip-pis/boundary-limites/files-fichiers/lpr_000b21a_e.zip',
    file: 'lpr_000b21a_e.zip',
    sha256: 'd28bbb15d7b49e3d1828755a5f1b4ebcee699ad70efe8b0f1b902d29ebffd20b',
    // Statistics Canada serves its files only to a browser that passes a
    // JavaScript check, so this one is downloaded by hand.
    manualDownload: true,
  },
  naturalEarthCountries: {
    url: 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_0_countries.geojson',
    file: 'ne_10m_admin_0_countries.geojson',
    sha256: '239eec57ac17f100a11e2536cffc56752c318b50ae765b0918ff7aab4ce8f255',
  },
};

/** The 50 states and DC by FIPS code. Territories are left out. */
export const usStates = {
  '01': ['AL', 'Alabama'], '02': ['AK', 'Alaska'], '04': ['AZ', 'Arizona'],
  '05': ['AR', 'Arkansas'], '06': ['CA', 'California'], '08': ['CO', 'Colorado'],
  '09': ['CT', 'Connecticut'], '10': ['DE', 'Delaware'], '11': ['DC', 'District of Columbia'],
  '12': ['FL', 'Florida'], '13': ['GA', 'Georgia'], '15': ['HI', 'Hawaii'],
  '16': ['ID', 'Idaho'], '17': ['IL', 'Illinois'], '18': ['IN', 'Indiana'],
  '19': ['IA', 'Iowa'], '20': ['KS', 'Kansas'], '21': ['KY', 'Kentucky'],
  '22': ['LA', 'Louisiana'], '23': ['ME', 'Maine'], '24': ['MD', 'Maryland'],
  '25': ['MA', 'Massachusetts'], '26': ['MI', 'Michigan'], '27': ['MN', 'Minnesota'],
  '28': ['MS', 'Mississippi'], '29': ['MO', 'Missouri'], '30': ['MT', 'Montana'],
  '31': ['NE', 'Nebraska'], '32': ['NV', 'Nevada'], '33': ['NH', 'New Hampshire'],
  '34': ['NJ', 'New Jersey'], '35': ['NM', 'New Mexico'], '36': ['NY', 'New York'],
  '37': ['NC', 'North Carolina'], '38': ['ND', 'North Dakota'], '39': ['OH', 'Ohio'],
  '40': ['OK', 'Oklahoma'], '41': ['OR', 'Oregon'], '42': ['PA', 'Pennsylvania'],
  '44': ['RI', 'Rhode Island'], '45': ['SC', 'South Carolina'], '46': ['SD', 'South Dakota'],
  '47': ['TN', 'Tennessee'], '48': ['TX', 'Texas'], '49': ['UT', 'Utah'],
  '50': ['VT', 'Vermont'], '51': ['VA', 'Virginia'], '53': ['WA', 'Washington'],
  '54': ['WV', 'West Virginia'], '55': ['WI', 'Wisconsin'], '56': ['WY', 'Wyoming'],
};

/**
 * Natural Earth lists some areas separately that are not countries. Areas a
 * country leases out or that are another country's bases join that country, so
 * the map has no holes in them. Unadministered or disputed slivers and reefs
 * are left out.
 */
export const naturalEarthMergeInto = {
  KAB: 'KAZ', // Baikonur, leased to Russia
  USG: 'CUB', // Guantanamo Bay, leased to the US
  ESB: 'GBR', // Dhekelia, UK sovereign base area on Cyprus
  WSB: 'GBR', // Akrotiri, UK sovereign base area on Cyprus
};
export const naturalEarthExclude = new Set([
  'BJN', // Bajo Nuevo Bank
  'BRI', // Brazilian Island
  'BRT', // Bir Tawil
  'CNM', // Cyprus U.N. Buffer Zone
  'KAS', // Siachen Glacier
  'PGA', // Spratly Islands
  'SCR', // Scarborough Reef
  'SER', // Serranilla Bank
  'SPI', // Southern Patagonian Ice Field
]);

/**
 * A tier serves map zooms `minimumZoom..maximumZoom` from tiles at
 * `indexZoom`. Geometry is simplified for the tier's `detailZoom`, by default
 * its second zoom level: a vertex is removed when the area it adds is under
 * `simplificationAreaPixels` screen pixels at that zoom.
 *
 * `indexZoom` trades tile count against response size. A response covers
 * whole tiles, so larger tiles add more geometry around the viewport. The
 * build prints each tier's largest response and checks it against `limits`.
 */
export const simplificationAreaPixels = 4;

const tier = (minimumZoom, maximumZoom, indexZoom, detailZoom = minimumZoom + 1) => ({
  minimumZoom, maximumZoom, indexZoom, detailZoom,
});

// Census counties hold detail to about zoom 16. At zooms 5 to 8 a viewport
// holds thousands of counties, so small index tiles keep the response close
// to the visible area. Zooms 0 to 2 use the zoom 3 to 4 geometry:
// simplified for zoom 1, coastlines looked jagged at zoom 2.
const usTiers = [
  tier(0, 2, 0, 4), tier(3, 4, 2), tier(5, 6, 5), tier(7, 8, 7), tier(9, 10, 8),
  tier(11, 12, 8), tier(13, 14, 9), tier(15, 18, 10),
];

/**
 * The categories built, and the source each is cut from. Categories from the
 * same source share its geometry, so their borders line up exactly.
 * `parentCategory` marks the borders between parents (state borders on the
 * county map).
 */
export const categories = [
  {
    placeCategory: 'us-county',
    source: 'tigerCounties',
    parentCategory: 'us-state',
    tiers: usTiers.filter(({ minimumZoom }) => minimumZoom >= 5),
  },
  { placeCategory: 'us-state', source: 'tigerCounties', tiers: usTiers },
  // Canadian provinces ('canada-state' from statcanProvinces) are not built
  // for now: their borders do not work yet. The source and its adapter are
  // kept; add the category back here to build them again.
  {
    // Natural Earth 1:10m has no detail beyond about zoom 9. Zooms 0 to 2
    // use the zoom 3 to 4 geometry, as for states.
    placeCategory: 'country',
    source: 'naturalEarthCountries',
    tiers: [tier(0, 2, 0, 4), tier(3, 4, 2), tier(5, 6, 4), tier(7, 8, 5), tier(9, 18, 6)],
  },
];

/**
 * Response limits the Lambda enforces. The build fails when a viewport of
 * `sizingViewport` CSS pixels, padded by `bufferRatio` on every side as the
 * Lambda does, could exceed them anywhere. The app's map is at most 1450 px
 * wide (Pico's widest container) and 480 px tall; the height leaves room for a
 * taller map.
 */
export const limits = {
  sizingViewport: { width: 1450, height: 800 },
  bufferRatio: 0.25,
  maximumTileObjects: 64,
  // Uncompressed JSON. A Lambda response is capped at 6 MB. At zooms 5 to 8 a
  // county viewport holds nearly every county, which is about 3.3 MB.
  maximumResponseBytes: 4_000_000,
};
