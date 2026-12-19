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

function parseTLE(text) {
  const L = text.split(/\r?\n/).map(s => s.trimEnd()).filter(Boolean), out = [];
  for (let i = 0; i + 2 < L.length; i += 3) {
    const l1 = L[i + 1], l2 = L[i + 2];
    if (!l1.startsWith('1 ') || !l2.startsWith('2 ')) { i -= 2; continue; }   // resync on malformed block
    let rec; try { rec = satellite.twoline2satrec(l1, l2); } catch { continue; }
    const yy = +l1.slice(18, 20), year = yy < 57 ? 2000 + yy : 1900 + yy;
    out.push({
      name: L[i].replace(/^0 /, '').trim(), l1, l2, rec,
      norad: +l1.slice(2, 7), intl: l1.slice(9, 17).trim(),
      epoch: Date.UTC(year, 0, 1) + (+l1.slice(20, 32) - 1) * 864e5,
      incl: +l2.slice(8, 16), raan: +l2.slice(17, 25), ecc: +('0.' + l2.slice(26, 33).trim()),
      argp: +l2.slice(34, 42), revs: +l2.slice(52, 63)
    });
  }
  return out;
}

async function loadGroup(g) {
  status('در حال دریافت داده‌های مداری…');
  const key = 'tle:' + g; let cached = null;
  try { cached = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}
  let text, t;
  if (cached && Date.now() - cached.t < CACHE_MS) { text = cached.text; t = cached.t; }
  else {
    try {
      const r = await fetch(`${CELESTRAK}?GROUP=${encodeURIComponent(g)}&FORMAT=tle`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      text = await r.text(); t = Date.now();
      try { localStorage.setItem(key, JSON.stringify({ t, text })); } catch {}
    } catch (e) {
      if (!cached) { status('دریافت داده ناموفق بود: ' + e.message + '. اتصال را بررسی و دوباره تلاش کنید.', true); return; }
      text = cached.text; t = cached.t; status('اتصال برقرار نشد؛ از داده‌ٔ ذخیره‌شده استفاده می‌شود.', true);
    }
  }
  records = parseTLE(text); fetchedAt = t; sel = -1;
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
    const p = satellite.propagate(records[i].rec, date).position;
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
    const p = satellite.propagate(r.rec, new Date(d0 + k * period * 60e3 / N)).position;
    if (p) pts.push(new THREE.Vector3(p.x * S, p.z * S, -p.y * S));
  }
  orbitLine.geometry.dispose(); orbitLine.geometry = new THREE.BufferGeometry().setFromPoints(pts); orbitLine.visible = pts.length > 2;
  refreshInfo(); loadSignals(r);
}

function refreshInfo() {
  if (sel < 0) return; const r = records[sel];
  const pv = satellite.propagate(r.rec, lastDate);
  if (!pv.position) { kv($('info'), r.name, [['وضعیت', 'مدار قابل محاسبه نیست (داده منقضی)']]); return; }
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
    if (sel >= 0 && records[sel].norad === id) card.lastChild.textContent = 'دریافت اطلاعات سیگنال ممکن نشد: ' + e.message;
  }
}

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
    updatePositions(now); lastUpdate = Date.now(); refreshInfo();
    if (sel >= 0 && records[sel].ok) marker.position.set(positions[sel*3], positions[sel*3+1], positions[sel*3+2]);
    $('hud').innerHTML = `<b>UTC</b> ${now.toISOString().slice(0, 19).replace('T', ' ')} · <b>${records.length}</b> objects · data ${Math.round((Date.now() - fetchedAt) / 60e3)} min old`;
  }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

resize(); placeCamera();
loadGroup(gs.value).then(() => requestAnimationFrame(frame));
})();
