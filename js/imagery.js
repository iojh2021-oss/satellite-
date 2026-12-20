(() => {
'use strict';
const $ = id => document.getElementById(id);

const map = L.map('map', { zoomControl: true }).setView([35.6892, 51.3890], 5);   // default: Tehran area
L.control.attribution({ prefix: false }).addTo(map);

/* ---------- base layers ----------
 * Esri World Imagery: free to use with attribution; periodically-updated
 * mosaic (Maxar/DigitalGlobe + aerial sources), NOT real-time.
 * https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer
 */
const esri = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
  maxZoom: 19, maxNativeZoom: 19,
  attribution: 'Esri, Maxar, Earthstar Geographics'
});

/* NASA GIBS (Global Imagery Browse Services): daily/near-real-time global
 * true-color imagery (MODIS/VIIRS), free, keyless. Native resolution ~250m,
 * so zooming in beyond native tiles just upscales (no added detail).
 * https://nasa-gibs.github.io/gibs-api-docs/access-basics/
 * Matrix-set max level (9) is this project's assumption, not fetched from
 * GIBS GetCapabilities in this environment (no network access here) — if
 * tiles come back blank past some zoom, lower GIBS_MAX_NATIVE_ZOOM below.
 */
const GIBS_LAYER = 'VIIRS_SNPP_CorrectedReflectance_TrueColor';
const GIBS_MAX_NATIVE_ZOOM = 9;
let gibs = null;

function isoDate(d) { return d.toISOString().slice(0, 10); }
function defaultGibsDate() {
  const d = new Date(); d.setUTCDate(d.getUTCDate() - 1);     // yesterday: today's NRT coverage is often incomplete
  return isoDate(d);
}
$('gibsDate').value = defaultGibsDate();
$('gibsDate').max = isoDate(new Date());

function buildGibs(dateStr) {
  const url = `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${GIBS_LAYER}/default/${dateStr}/GoogleMapsCompatible_Level${GIBS_MAX_NATIVE_ZOOM}/{z}/{y}/{x}.jpg`;
  return L.tileLayer(url, {
    maxZoom: 12, maxNativeZoom: GIBS_MAX_NATIVE_ZOOM,
    attribution: 'NASA EOSDIS GIBS / VIIRS (Suomi NPP)',
    errorTileUrl: ''
  });
}

esri.addTo(map);

function setLayer(which) {
  [esri, gibs].forEach(l => l && map.hasLayer(l) && map.removeLayer(l));
  $('gibsControls').hidden = which !== 'gibs';
  if (which === 'esri') { esri.addTo(map); $('layerBadge').textContent = 'ESRI'; }
  else {
    gibs = buildGibs($('gibsDate').value);
    gibs.addTo(map);
    $('layerBadge').textContent = 'GIBS ' + $('gibsDate').value;
  }
}
document.querySelectorAll('input[name=layer]').forEach(r => r.addEventListener('change', e => setLayer(e.target.value)));
$('gibsDate').addEventListener('change', () => setLayer('gibs'));
$('gibsToday').addEventListener('click', () => { $('gibsDate').value = isoDate(new Date()); setLayer('gibs'); });

/* ---------- search (OpenStreetMap Nominatim: free, keyless) ----------
 * Usage policy asks for light, non-bulk use: https://operations.osmfoundation.org/policies/nominatim/
 * One request per explicit search here, no autocomplete-on-keystroke.
 */
async function search() {
  const q = $('q').value.trim();
  const status = $('geoStatus');
  if (!q) return;
  status.textContent = 'در حال جست‌وجو…';
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(q));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const res = await r.json();
    if (!res.length) { status.textContent = 'چیزی پیدا نشد.'; return; }
    const { lat, lon, display_name } = res[0];
    map.setView([+lat, +lon], 15);
    status.textContent = display_name;
  } catch (e) {
    status.textContent = 'جست‌وجو ممکن نشد: ' + e.message;
  }
}
$('go').onclick = search;
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });
})();
