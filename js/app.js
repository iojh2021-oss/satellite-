(() => {
'use strict';

/* ---------- config ---------- */
const RE = 6371, MU = 398600.4418, S = 1 / 1000;           // 1 scene unit = 1000 km
const CELESTRAK = 'https://celestrak.org/NORAD/elements/gp.php';
const SATNOGS = 'https://db.satnogs.org/api/transmitters/';
const CACHE_MS = 2 * 3600e3;                                // CelesTrak asks for ≥ 2 h between fetches
const GROUPS = {
  'active': 'همهٔ ماهواره‌های فعال',
  'stations': 'ایستگاه‌های فضایی',
  'starlink': 'Starlink',
  'oneweb': 'OneWeb',
  'iridium-NEXT': 'Iridium NEXT',
  'globalstar': 'Globalstar',
  'gps-ops': 'GPS',
  'galileo': 'Galileo',
  'beidou': 'BeiDou',
  'weather': 'هواشناسی',
  'resource': 'رصد زمین',
  'military': 'نظامی (فهرست عمومی)',
  'geo': 'زمین‌آهنگ',
  'cubesat': 'کیوب‌ست',
  'amateur': 'رادیوآماتوری',
  'analyst': 'اجسام تحلیلی'
};

/* ---------- state ---------- */
const $ = id => document.getElementById(id);
let records = [], positions = new Float32Array(0), points = null;
let sel = -1, fetchedAt = 0, speed = 1, wall0 = Date.now(), base = Date.now();
let lastUpdate = 0, lastDate = new Date();
const simNow = () => new Date(base + (Date.now() - wall0) * speed);

/* ---------- scene ---------- */
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 800);
const cam = { theta: 0.6, phi: 1.2, r: 22 };

const earth = new THREE.Group();
scene.add(earth);
const globeMat = new THREE.MeshBasicMaterial({ color: 0x0d1726 });
earth.add(new THREE.Mesh(new THREE.SphereGeometry(RE * S, 64, 48), globeMat));
// optional: put an equirectangular image at assets/earth.jpg to texture the globe
new THREE.TextureLoader().load('assets/earth.jpg', t => { globeMat.map = t; globeMat.color.set(0xffffff); globeMat.needsUpdate = true; }, undefined, () => {});

function graticule() {
  const R = RE * S * 1.002, mat = new THREE.LineBasicMaterial({ color: 0x1c2a3d });
  const P = (lat, lon) => new THREE.Vector3(R * Math.cos(lat) * Math.cos(lon), R * Math.sin(lat), -R * Math.cos(lat) * Math.sin(lon));
  for (let lon = 0; lon < 360; lon += 30) {
    const a = []; for (let lat = -90; lat <= 90; lat += 3) a.push(P(lat * Math.PI / 180, lon * Math.PI / 180));
    earth.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(a), mat));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const a = []; for (let lon = 0; lon <= 360; lon += 3) a.push(P(lat * Math.PI / 180, lon * Math.PI / 180));
    earth.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(a), mat));
  }
}
graticule();

const marker = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffb347 }));
marker.visible = false; scene.add(marker);
const orbitLine = new THREE.LineLoop(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffb347, transparent: true, opacity: 0.8 }));
orbitLine.visible = false; scene.add(orbitLine);

function placeCamera() {
  cam.phi = Math.min(Math.max(cam.phi, 0.05), Math.PI - 0.05);
  cam.r = Math.min(Math.max(cam.r, 8), 150);
  camera.position.set(cam.r * Math.sin(cam.phi) * Math.cos(cam.theta), cam.r * Math.cos(cam.phi), cam.r * Math.sin(cam.phi) * Math.sin(cam.theta));
  camera.lookAt(0, 0, 0);
}
function resize() {
  const v = $('view'), w = v.clientWidth, h = v.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe($('view'));

/* ---------- data ---------- */
function status(msg, bad) { const s = $('status'); s.textContent = msg; s.className = 'note' + (bad ? ' err' : ''); }

const STR_COLS = new Set(['OBJECT_NAME', 'OBJECT_ID', 'EPOCH', 'CENTER_NAME', 'REF_FRAME', 'TIME_SYSTEM', 'MEAN_ELEMENT_THEORY', 'CLASSIFICATION_TYPE', 'ORIGINATOR', 'CREATION_DATE', 'CCSDS_OMM_VERS', 'COMMENT']);
function splitCSV(line) {
  const out = []; let cur = '', q = false;
  for (const ch of line) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch; }
  out.push(cur); return out;
}
function parseCSV(text) {                                   // CelesTrak GP in OMM/CSV (TLE can't hold 6-digit catalog numbers)
  const L = text.split(/\r?\n/).filter(Boolean), out = [];
  if (L.length < 2 || !satellite.json2satrec) return out;
  const H = splitCSV(L[0]);
  for (let i = 1; i < L.length; i++) {
    const v = splitCSV(L[i]); if (v.length < H.length) continue;
    const o = {}; H.forEach((h, k) => { o[h] = STR_COLS.has(h) ? v[k] : parseFloat(v[k]); });
    let rec; try { rec = satellite.json2satrec(o); } catch { continue; }
    if (!rec || rec.error) continue;
    out.push({ name: o.OBJECT_NAME, rec, norad: o.NORAD_CAT_ID, intl: o.OBJECT_ID, epoch: Date.parse(o.EPOCH + 'Z'),
      incl: o.INCLINATION, raan: o.RA_OF_ASC_NODE, ecc: o.ECCENTRICITY, argp: o.ARG_OF_PERICENTER, revs: o.MEAN_MOTION });
  }
  return out;
}

async function loadGroup(g) {
  status('در حال دریافت داده‌های مداری…');
  const key = 'tle:' + g; let cached = null;
  try { cached = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}
  let text, t;
  const tried = +(localStorage.getItem('try:' + g) || 0);
  if (cached && Date.now() - cached.t < CACHE_MS) { text = cached.text; t = cached.t; }
  else if (Date.now() - tried < CACHE_MS) {                 // policy: one request per 2-hour update, never retry
    if (!cached) { status('درخواست اخیر برای این گروه ناموفق بود. طبق سیاست CelesTrak تا ۲ ساعت دیگر دوباره تلاش نمی‌شود.', true); return; }
    text = cached.text; t = cached.t;
  } else {
    try {
      const r = await fetch(`${CELESTRAK}?GROUP=${encodeURIComponent(g)}&FORMAT=csv`);
      try { localStorage.setItem('try:' + g, String(Date.now())); } catch {}
      const body = await r.text();
      if (!r.ok) {
        if (r.status === 403 && /has not updated/i.test(body) && cached) { text = cached.text; t = cached.t; }   // not an error: nothing new yet
        else throw new Error('HTTP ' + r.status + (body ? ' — ' + body.slice(0, 120) : ''));
      } else if (!body.startsWith('OBJECT_NAME')) throw new Error('پاسخ نامعتبر از CelesTrak');
      else { text = body; t = Date.now(); try { localStorage.setItem(key, JSON.stringify({ t, text })); } catch {} }
    } catch (e) {
      if (!cached) { status('دریافت داده ناموفق بود: ' + e.message, true); return; }
      text = cached.text; t = cached.t; status('اتصال برقرار نشد؛ از داده‌ٔ ذخیره‌شده استفاده می‌شود.', true);
    }
  }
  records = parseCSV(text); fetchedAt = t; sel = -1;
  if (!records.length) { status('داده‌ای قابل خواندن نبود (کتابخانهٔ satellite.js باید نسخهٔ ۶ یا بالاتر باشد).', true); return; }
  $('info').hidden = true; $('sig').hidden = true; marker.visible = false; orbitLine.visible = false;
  positions = new Float32Array(records.length * 3);
  if (points) { scene.remove(points); points.geometry.dispose(); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  points = new THREE.Points(geo, new THREE.PointsMaterial({ color: 0x5ad1e6, size: 2.4, sizeAttenuation: false, transparent: true, opacity: 0.9 }));
  points.frustumCulled = false; scene.add(points);
  lastUpdate = 0;
  if (!$('status').classList.contains('err')) status(records.length.toLocaleString('fa') + ' جسم بارگذاری شد.');
}

/* ---------- propagation ---------- */
function updatePositions(date) {
  for (let i = 0; i < records.length; i++) {
    const pv = satellite.propagate(records[i].rec, date), p = pv && pv.position;
    if (p && p.x === p.x) { positions[i*3] = p.x * S; positions[i*3+1] = p.z * S; positions[i*3+2] = -p.y * S; records[i].ok = true; }
    else { positions[i*3] = positions[i*3+1] = positions[i*3+2] = 0; records[i].ok = false; }
  }
  points.geometry.attributes.position.needsUpdate = true;
  earth.rotation.y = satellite.gstime(date);               // Earth turns under the inertial (ECI) frame
  lastDate = date;
}

/* ---------- selection & details ---------- */
function kv(card, title, pairs) {
  const h = document.createElement('h2'); h.textContent = title;
  const dl = document.createElement('dl');
  for (const [k, v] of pairs) { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; dl.append(dt, dd); }
  card.replaceChildren(h, dl);
}
const f = (x, d = 2) => x.toLocaleString('en', { maximumFractionDigits: d });

function select(i) {
  sel = i; const r = records[i];
  marker.visible = true; $('info').hidden = false;
  const period = 1440 / r.revs, N = 180, pts = [], d0 = lastDate.getTime();
  for (let k = 0; k < N; k++) {
    const q = satellite.propagate(r.rec, new Date(d0 + k * period * 60e3 / N)), p = q && q.position;
    if (p) pts.push(new THREE.Vector3(p.x * S, p.z * S, -p.y * S));
  }
  orbitLine.geometry.dispose(); orbitLine.geometry = new THREE.BufferGeometry().setFromPoints(pts); orbitLine.visible = pts.length > 2;
  refreshInfo(); loadSignals(r); refreshLookAngles(); refreshPassList();
}

function refreshInfo() {
  if (sel < 0) return; const r = records[sel];
  const pv = satellite.propagate(r.rec, lastDate);
  if (!pv || !pv.position) { kv($('info'), r.name, [['وضعیت', 'مدار قابل محاسبه نیست (داده منقضی)']]); return; }
  const g = satellite.eciToGeodetic(pv.position, satellite.gstime(lastDate));
  const v = pv.velocity, speedKms = Math.hypot(v.x, v.y, v.z);
  const n = r.revs * 2 * Math.PI / 86400, a = Math.cbrt(MU / (n * n));
  const ageH = (lastDate.getTime() - r.epoch) / 3600e3;
  kv($('info'), r.name, [
    ['شمارهٔ NORAD', String(r.norad)], ['شناسهٔ بین‌المللی', r.intl],
    ['عرض جغرافیایی', f(satellite.degreesLat(g.latitude), 4) + '°'],
    ['طول جغرافیایی', f(satellite.degreesLong(g.longitude), 4) + '°'],
    ['ارتفاع', f(g.height) + ' km'], ['سرعت', f(speedKms, 3) + ' km/s'],
    ['شیب مداری', f(r.incl, 3) + '°'], ['خروج از مرکز', f(r.ecc, 6)],
    ['حضیض / اوج', f(a * (1 - r.ecc) - RE, 0) + ' / ' + f(a * (1 + r.ecc) - RE, 0) + ' km'],
    ['دورهٔ تناوب', f(1440 / r.revs, 2) + ' min'],
    ['RAAN', f(r.raan, 3) + '°'],
    ['epoch عناصر', new Date(r.epoch).toISOString().slice(0, 19) + 'Z'],
    ['سن داده', f(ageH / 24, 1) + ' روز' + (Math.abs(ageH) > 72 ? ' (دقت کمتر)' : '')],
    ['منبع', 'CelesTrak GP + SGP4']
  ]);
}

async function loadSignals(r) {
  const card = $('sig'); card.hidden = false; card.replaceChildren(Object.assign(document.createElement('h2'), { textContent: 'سیگنال‌ها (SatNOGS DB)' }), Object.assign(document.createElement('div'), { className: 'note', textContent: 'در حال دریافت…' }));
  const id = r.norad;
  try {
    const res = await fetch(`${SATNOGS}?satellite__norad_cat_id=${id}&format=json`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const list = await res.json();
    if (sel < 0 || records[sel].norad !== id) return;
    const h = card.firstChild; card.replaceChildren(h);
    if (!list.length) { card.append(Object.assign(document.createElement('div'), { className: 'note', textContent: 'فرستندهٔ ثبت‌شده‌ای در SatNOGS برای این جسم نیست.' })); return; }
    const t = document.createElement('table');
    t.innerHTML = '<tr><th>شرح</th><th>Downlink MHz</th><th>Uplink MHz</th><th>Mode</th></tr>';
    for (const x of list.slice(0, 12)) {
      const tr = document.createElement('tr');
      for (const c of [x.description, x.downlink_low ? f(x.downlink_low / 1e6, 4) : '—', x.uplink_low ? f(x.uplink_low / 1e6, 4) : '—', x.mode || '—']) {
        const td = document.createElement('td'); td.textContent = c; tr.append(td);
      }
      if (x.alive === false) tr.style.opacity = 0.5;
      t.append(tr);
    }
    card.append(t);
  } catch (e) {
    if (sel >= 0 && records[sel].norad === id) {
      const n = card.lastChild; n.textContent = 'خواندن مستقیم از SatNOGS از مرورگر ممکن نشد (' + e.message + '). ';
      const a = document.createElement('a'); a.href = 'https://db.satnogs.org/search/?q=' + id; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = 'جست‌وجو در SatNOGS'; a.style.color = 'var(--sig)'; n.append(a);
    }
  }
}

/* ---------- observer, look angles, pass prediction ---------- */
let observer = null;                                    // { lat, lon } degrees
try { observer = JSON.parse(localStorage.getItem('observer') || 'null'); } catch {}
if (observer) { $('obsLat').value = observer.lat; $('obsLon').value = observer.lon; }

function saveObserver() {
  const lat = parseFloat($('obsLat').value), lon = parseFloat($('obsLon').value);
  if (!isFinite(lat) || !isFinite(lon)) { observer = null; return; }
  observer = { lat, lon }; localStorage.setItem('observer', JSON.stringify(observer));
}
$('obsLat').addEventListener('change', () => { saveObserver(); refreshLookAngles(); refreshPassList(); });
$('obsLon').addEventListener('change', () => { saveObserver(); refreshLookAngles(); refreshPassList(); });
$('geoloc').onclick = () => {
  if (!navigator.geolocation) { $('lookAngles').textContent = 'مرورگر موقعیت‌یابی را پشتیبانی نمی‌کند.'; return; }
  navigator.geolocation.getCurrentPosition(
    p => { $('obsLat').value = p.coords.latitude.toFixed(4); $('obsLon').value = p.coords.longitude.toFixed(4); saveObserver(); refreshLookAngles(); refreshPassList(); },
    e => { $('lookAngles').textContent = 'دریافت موقعیت ممکن نشد: ' + e.message; }
  );
};

function observerGd() {
  if (!observer) return null;
  return { longitude: satellite.degreesToRadians(observer.lon), latitude: satellite.degreesToRadians(observer.lat), height: 0 };
}

function currentLookAngles(r, date) {
  const gd = observerGd(); if (!gd) return null;
  const pv = satellite.propagate(r.rec, date); if (!pv || !pv.position) return null;
  const gmst = satellite.gstime(date);
  const posEcf = satellite.eciToEcf(pv.position, gmst), velEcf = satellite.eciToEcf(pv.velocity, gmst);
  const obsEcf = satellite.geodeticToEcf(gd);
  const look = satellite.ecfToLookAngles(gd, posEcf);
  const doppler = satellite.dopplerFactor(obsEcf, posEcf, velEcf);
  return { az: satellite.radiansToDegrees(look.azimuth), el: satellite.radiansToDegrees(look.elevation), range: look.rangeSat, doppler };
}

function refreshLookAngles() {
  const box = $('lookAngles');
  if (!observer) { box.textContent = 'برای زاویهٔ دید و پیش‌بینی عبور، موقعیت خود را بدهید.'; $('passList').textContent = ''; return; }
  if (sel < 0) { box.textContent = 'یک ماهواره را برای دیدن زاویهٔ دید انتخاب کنید.'; return; }
  const la = currentLookAngles(records[sel], lastDate);
  if (!la) { box.textContent = 'قابل محاسبه نیست.'; return; }
  const dl = ['سمت (Az)', f(((la.az % 360) + 360) % 360, 1) + '°', 'ارتفاع (El)', f(la.el, 1) + '°',
    'فاصله', f(la.range, 0) + ' km', 'بالای افق', la.el > 0 ? 'بله' : 'خیر', 'ضریب داپلر', f(la.doppler, 6)];
  let html = '<dl>'; for (let i = 0; i < dl.length; i += 2) html += `<dt>${dl[i]}</dt><dd>${dl[i+1]}</dd>`; html += '</dl>';
  box.innerHTML = html;
}

function predictPasses(r, hours = 12, minElDeg = 0) {
  const gd = observerGd(); if (!gd) return [];
  const step = 30e3, start = Date.now(), end = start + hours * 3600e3;
  const elAt = t => currentLookAngles(r, new Date(t))?.el ?? -90;
  const passes = []; let prev = elAt(start), prevT = start, inPass = false, aosT = 0, peakT = start, peakEl = -90;
  const refine = (loT, loUp, hiT) => { for (let i = 0; i < 16; i++) { const m = (loT + hiT) / 2, up = elAt(m) > minElDeg; if (up === loUp) loT = m; else hiT = m; } return (loT + hiT) / 2; };
  for (let t = start + step; t <= end; t += step) {
    const cur = elAt(t);
    if (!inPass && cur > minElDeg && prev <= minElDeg) { aosT = refine(prevT, prev > minElDeg, t); inPass = true; peakT = t; peakEl = cur; }
    if (inPass && cur > peakEl) { peakEl = cur; peakT = t; }
    if (inPass && cur <= minElDeg && prev > minElDeg) {
      const losT = refine(prevT, prev > minElDeg, t);
      passes.push({ aos: aosT, los: losT, tca: peakT, maxEl: peakEl });
      inPass = false;
    }
    prev = cur; prevT = t;
  }
  return passes;
}

function refreshPassList() {
  if (!observer || sel < 0) return;
  const passes = predictPasses(records[sel], 12, 5);
  if (!passes.length) { $('passList').innerHTML = '<div class="note">در ۱۲ ساعت آینده عبوری بالاتر از ۵° یافت نشد.</div>'; return; }
  const t = document.createElement('table');
  t.innerHTML = '<tr><th>AOS</th><th>حداکثر ارتفاع</th><th>مدت</th></tr>';
  for (const p of passes.slice(0, 6)) {
    const tr = document.createElement('tr'), dur = Math.round((p.los - p.aos) / 60e3);
    [new Date(p.aos).toLocaleTimeString('fa-IR'), f(p.maxEl, 0) + '°', dur + ' min'].forEach(c => { const td = document.createElement('td'); td.textContent = c; tr.append(td); });
    t.append(tr);
  }
  $('passList').replaceChildren(Object.assign(document.createElement('div'), { className: 'note', textContent: 'محاسبه‌شده با SGP4 در مرورگر؛ تقریبی است.' }), t);
}

/* ---------- SDR ground-station relay (optional, self-hosted) ---------- */
let station = null;
try { station = JSON.parse(localStorage.getItem('station') || 'null'); } catch {}
if (station) { $('stationUrl').value = station.url; $('stationKey').value = station.key; }
$('stationSave').onclick = () => {
  const url = $('stationUrl').value.trim().replace(/\/$/, ''), key = $('stationKey').value;
  station = url ? { url, key } : null;
  localStorage.setItem('station', JSON.stringify(station));
  pollStation();
};
async function pollStation() {
  const box = $('stationStatus');
  if (!station) { box.textContent = 'ایستگاهی تنظیم نشده. این بخش کاملاً اختیاری است.'; return; }
  try {
    const r = await fetch(station.url + '/status', { headers: { 'X-API-Key': station.key } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const s = await r.json();
    box.innerHTML = `آنلاین · زمان کارکرد ${f(s.uptime_s / 3600, 1)}h` +
      (s.capturing ? `<br>در حال دریافت: ${s.capturing}` : '') +
      (s.next_pass ? `<br>عبور بعدی: ${s.next_pass.satellite} — ${new Date(s.next_pass.aos).toLocaleString('fa-IR')}` : '');
  } catch (e) { box.textContent = 'اتصال به ایستگاه ممکن نشد: ' + e.message + ' (CORS یا در دسترس‌نبودن relay را بررسی کنید)'; }
}
setInterval(pollStation, 30e3); pollStation();

/* ---------- picking ---------- */
function pick(px, py) {
  const w = canvas.clientWidth, h = canvas.clientHeight, v = new THREE.Vector3(), c = camera.position;
  let best = -1, bd = 12;
  for (let i = 0; i < records.length; i++) {
    if (!records[i].ok) continue;
    v.set(positions[i*3], positions[i*3+1], positions[i*3+2]);
    const d = v.clone().sub(c), t = -c.dot(d) / d.dot(d);                      // hidden behind Earth?
    if (t > 0 && t < 1 && c.clone().addScaledVector(d, t).length() < RE * S) continue;
    v.project(camera); if (v.z > 1) continue;
    const dx = (v.x + 1) / 2 * w - px, dy = (1 - v.y) / 2 * h - py, dist = Math.hypot(dx, dy);
    if (dist < bd) { bd = dist; best = i; }
  }
  if (best >= 0) select(best);
}

function search() {
  const q = $('q').value.trim().toLowerCase(); if (!q) return;
  let i = records.findIndex(r => String(r.norad) === q);
  if (i < 0) i = records.findIndex(r => r.name.toLowerCase().includes(q));
  if (i < 0) { status('در این گروه چیزی پیدا نشد. گروه «همهٔ ماهواره‌های فعال» را امتحان کنید.', true); return; }
  status(''); select(i);
}

/* ---------- input ---------- */
const ptrs = new Map(); let moved = 0, pinch = 0;
canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, e); moved = 0; });
canvas.addEventListener('pointermove', e => {
  const p = ptrs.get(e.pointerId); if (!p) return;
  if (ptrs.size === 2) {
    ptrs.set(e.pointerId, e); const [a, b] = [...ptrs.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (pinch) cam.r *= pinch / d; pinch = d; moved = 99; placeCamera(); return;
  }
  const dx = e.clientX - p.clientX, dy = e.clientY - p.clientY; moved += Math.abs(dx) + Math.abs(dy);
  cam.theta -= dx * 0.006 * (cam.r / 22 > 1 ? 1 : cam.r / 22 + 0.2); cam.phi -= dy * 0.006 * (cam.r / 22 > 1 ? 1 : cam.r / 22 + 0.2);
  ptrs.set(e.pointerId, e); placeCamera();
});
const up = e => {
  if (ptrs.has(e.pointerId) && ptrs.size === 1 && moved < 5) { const r = canvas.getBoundingClientRect(); pick(e.clientX - r.left, e.clientY - r.top); }
  ptrs.delete(e.pointerId); pinch = 0;
};
canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
canvas.addEventListener('wheel', e => { e.preventDefault(); cam.r *= Math.exp(e.deltaY * 0.0012); placeCamera(); }, { passive: false });

const gs = $('group');
for (const [k, v] of Object.entries(GROUPS)) gs.add(new Option(v, k));
gs.value = 'stations'; gs.onchange = () => loadGroup(gs.value);
$('speed').onchange = e => { const now = simNow().getTime(); base = now; wall0 = Date.now(); speed = +e.target.value; };
$('go').onclick = search; $('q').addEventListener('keydown', e => { if (e.key === 'Enter') search(); });

/* ---------- loop ---------- */
function frame() {
  const now = simNow();
  if (points && Date.now() - lastUpdate > (speed >= 60 ? 100 : 500)) {
    updatePositions(now); lastUpdate = Date.now(); refreshInfo(); refreshLookAngles();
    if (sel >= 0 && records[sel].ok) marker.position.set(positions[sel*3], positions[sel*3+1], positions[sel*3+2]);
    $('hud').innerHTML = `<b>UTC</b> ${now.toISOString().slice(0, 19).replace('T', ' ')} · <b>${records.length}</b> objects · data ${Math.round((Date.now() - fetchedAt) / 60e3)} min old`;
  }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

resize(); placeCamera();
loadGroup(gs.value).then(() => requestAnimationFrame(frame));
})();
