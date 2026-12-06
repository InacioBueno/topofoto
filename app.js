/* Topofoto — captura sequencial para fotogrametria terrestre (PWA) */
'use strict';
const APP_VERSION = '0.8.0';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const D2R = Math.PI / 180, R2D = 180 / Math.PI;

/* ---------------- Configurações ---------------- */
const DEFAULTS = { gpsMode: 'weak', profile: 'auto', lensMap: {}, deviceId: null, overlap: 70, focal: 26, quality: 92, grid: true, hires: true, vibrate: true, opacity: 40, dir: 'right', base: 'sat' };
const cfg = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('tf.cfg') || '{}'));
const saveCfg = () => localStorage.setItem('tf.cfg', JSON.stringify(cfg));

/* ---------------- Perfis de aparelho ----------------
   Focais reais (mm) e equivalentes 35 mm conforme EXIF de fotos do Galaxy S23 Ultra. */
const PROFILES = {
  s23u: {
    name: 'Samsung Galaxy S23 Ultra', make: 'samsung', model: 'SM-S918B',
    lenses: {
      main: { name: 'Principal 1x (200 MP, 23 mm)', short: '1x', f35: 23, f: 6.3, fn: 1.7 },
      uw:   { name: 'Ultra-angular 0,6x (12 MP, 13 mm)', short: '0,6x', f35: 13, f: 2.2, fn: 2.2 },
      t3:   { name: 'Tele 3x (10 MP, 69 mm)', short: '3x', f35: 69, f: 7.9, fn: 2.4 },
      t10:  { name: 'Tele 10x (10 MP, 230 mm)', short: '10x', f35: 230, f: 27.2, fn: 4.9 },
    },
  },
};
const devModel = { make: null, model: null };
async function detectModel() {
  try { if (navigator.userAgentData?.getHighEntropyValues) { const v = await navigator.userAgentData.getHighEntropyValues(['model']); devModel.model = v.model || null; } } catch (e) {}
  if (!devModel.model) { const m = navigator.userAgent.match(/;\s*(SM-[A-Z0-9]+)/); if (m) devModel.model = m[1]; }
}
function activeProfile() {
  if (cfg.profile === 's23u') return PROFILES.s23u;
  if (cfg.profile === 'auto' && devModel.model && /^SM-S918/.test(devModel.model)) return PROFILES.s23u;
  return null;
}
function currentLens() { // lente atribuída à câmera em uso
  const prof = activeProfile();
  if (!prof) return { key: 'custom', name: 'Personalizada', short: cfg.focal + ' mm', f35: cfg.focal, f: null, fn: null };
  const key = cfg.lensMap[cfg.deviceId || 'default'] || 'main';
  return Object.assign({ key }, prof.lenses[key] || prof.lenses.main);
}
const curF35 = () => currentLens().f35;

/* ---------------- Estado ---------------- */
const st = {
  session: null,          // {id,name,created,station}
  photos: [],             // metadados (sem blobs) do levantamento atual
  stream: null, track: null, imageCapture: null,
  geo: null,              // {lat,lon,alt,acc,altAcc,t}
  ori: { heading: null, pitch: null, roll: null, src: '' },
  iosOffset: null,
  busy: false, auto: false, lastShot: 0,
  ghostUrl: null, wakeLock: null,
};

/* ---------------- IndexedDB ---------------- */
let dbp;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('topofoto', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('sessions', { keyPath: 'id' });
      const p = d.createObjectStore('photos', { keyPath: 'id' });
      p.createIndex('session', 'session');
      d.createObjectStore('blobs');   // id -> {full, preview}
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => (out = v));
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const req2p = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const putSession = (s) => tx('sessions', 'readwrite', (t) => t.objectStore('sessions').put(s));
const allSessions = () => tx('sessions', 'readonly', (t) => req2p(t.objectStore('sessions').getAll()));
const sessionPhotos = (sid) => tx('photos', 'readonly', (t) => req2p(t.objectStore('photos').index('session').getAll(sid)));
const getBlobs = (id) => tx('blobs', 'readonly', (t) => req2p(t.objectStore('blobs').get(id)));
async function savePhoto(meta, blobs) {
  await tx(['photos', 'blobs'], 'readwrite', (t) => { t.objectStore('photos').put(meta); t.objectStore('blobs').put(blobs, meta.id); });
}
async function deletePhoto(id) {
  await tx(['photos', 'blobs'], 'readwrite', (t) => { t.objectStore('photos').delete(id); t.objectStore('blobs').delete(id); });
}

/* ---------------- Utilidades ---------------- */
function toast(msg, ms = 2200, action) {
  const el = $('#toast'), btn = $('#toastAct');
  $('#toastMsg').textContent = msg;
  if (action) { btn.textContent = action.label; btn.classList.remove('hidden'); btn.onclick = () => { el.classList.remove('show'); action.fn(); }; }
  else { btn.classList.add('hidden'); btn.onclick = null; }
  el.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('show'), action ? Math.max(ms, 5000) : ms);
}
function show(id) { $$('.screen').forEach((s) => s.classList.toggle('active', s.id === id)); }
const norm360 = (a) => ((a % 360) + 360) % 360;
const angDiff = (a, b) => { let d = norm360(a - b); return d > 180 ? d - 360 : d; };
function haversine(a, b) {
  const R = 6371008.8, dLat = (b.lat - a.lat) * D2R, dLon = (b.lon - a.lon) * D2R;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function fovs(focal) { // campo de visão do lado maior e menor (sensor 4:3 com a diagonal do 35 mm, 43,27 mm)
  return { long: 2 * Math.atan(17.31 / focal) * R2D, short: 2 * Math.atan(12.98 / focal) * R2D };
}
function photoFov(p) { // horizontal/vertical da foto
  const f = fovs(p.focal || curF35());
  return p.landscape ? { h: f.long, v: f.short } : { h: f.short, v: f.long };
}
const pad = (n, l = 2) => String(n).padStart(l, '0');
function exifDate(d) { return `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function blobToDataURL(b) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); }); }
function dataURLToBlob(u) {
  const [h, d] = u.split(','); const bin = atob(d); const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return new Blob([a], { type: h.match(/:(.*?);/)[1] });
}
function canvasBlob(c, q) { return new Promise((res) => c.toBlob(res, 'image/jpeg', q)); }
function safeName(s) { return (s || 'levantamento').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '_').slice(0, 40); }

/* ---------------- Levantamentos ---------------- */
async function loadSessions(selectId) {
  let list = await allSessions();
  if (!list.length) { const s = { id: uid(), name: 'Levantamento 1', created: Date.now(), station: 1 }; await putSession(s); list = [s]; }
  list.sort((a, b) => b.created - a.created);
  const sel = $('#sessionSelect'); sel.innerHTML = '';
  for (const s of list) { const o = document.createElement('option'); o.value = s.id; o.textContent = s.name; sel.appendChild(o); }
  sel.value = selectId || localStorage.getItem('tf.session') || list[0].id;
  if (!sel.value) sel.value = list[0].id;
  updateExportStatus();
  return list;
}
$('#newSessionBtn').onclick = () => {
  $('#newSessionForm').classList.remove('hidden');
  const inp = $('#newSessionName'); inp.value = 'Levantamento ' + new Date().toLocaleDateString('pt-BR'); inp.focus(); inp.select();
};
$('#newSessionCancel').onclick = () => $('#newSessionForm').classList.add('hidden');
$('#newSessionName').onkeydown = (e) => { if (e.key === 'Enter') $('#newSessionOk').click(); };
$('#newSessionOk').onclick = async () => {
  const name = $('#newSessionName').value.trim(); if (!name) return $('#newSessionName').focus();
  const s = { id: uid(), name, created: Date.now(), station: 1 };
  await putSession(s); await loadSessions(s.id); $('#newSessionForm').classList.add('hidden'); toast('Levantamento criado');
};
async function updateExportStatus() {
  const id = $('#sessionSelect').value; if (!id) return;
  const ps = await sessionPhotos(id), pend = ps.filter((p) => !p.exported).length;
  const sess = (await allSessions()).find((x) => x.id === id);
  const el = $('#exportStatus');
  const last = sess && sess.lastExport ? ` · última exportação ${new Date(sess.lastExport).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}` : '';
  if (!ps.length) { el.textContent = 'Nenhuma foto ainda.'; el.className = 'export-status'; }
  else if (pend) { el.textContent = `⚠ ${pend} de ${ps.length} foto${ps.length === 1 ? '' : 's'} ainda não exportada${pend === 1 ? '' : 's'}${last}`; el.className = 'export-status warn'; }
  else { el.textContent = ps.length === 1 ? `✓ 1 foto, já exportada${last}` : `✓ ${ps.length} fotos, todas exportadas${last}`; el.className = 'export-status'; }
}
$('#sessionSelect').onchange = updateExportStatus;
async function deleteSession(id) {
  const ps = await sessionPhotos(id);
  await tx(['sessions', 'photos', 'blobs'], 'readwrite', (t) => {
    for (const p of ps) { t.objectStore('photos').delete(p.id); t.objectStore('blobs').delete(p.id); }
    t.objectStore('sessions').delete(id);
  });
}
$('#deleteSessionBtn').onclick = async () => {
  const sel = $('#sessionSelect'), id = sel.value; if (!id) return;
  const name = sel.options[sel.selectedIndex].textContent;
  const ps = await sessionPhotos(id), pend = ps.filter((p) => !p.exported).length;
  let msg = `Apagar o levantamento "${name}"?\n\n${ps.length} foto(s) e todos os pontos e marcações dele serão apagados deste celular. Não dá para desfazer.`;
  if (pend) msg += `\n\n⚠ ATENÇÃO: ${pend} foto(s) ainda NÃO foram exportadas e serão perdidas.`;
  if (!confirm(msg)) return;
  if (pend && !confirm(`Confirma mesmo? ${pend} foto(s) não exportada(s) serão perdidas.`)) return;
  await deleteSession(id);
  if (localStorage.getItem('tf.session') === id) localStorage.removeItem('tf.session');
  if (st.session && st.session.id === id) { st.session = null; st.photos = []; setGhost(null); }
  if (localStorage.getItem('tf.lastGcp')) localStorage.removeItem('tf.lastGcp');
  await loadSessions();
  toast(`Levantamento "${name}" apagado`);
};
$('#startExportBtn').onclick = async () => {
  await openSession($('#sessionSelect').value);
  show('coverage'); fillStationSel(); activateTab('list');
};

async function openSession(id) {
  const list = await allSessions();
  st.session = list.find((s) => s.id === id) || list[0];
  localStorage.setItem('tf.session', st.session.id);
  st.photos = (await sessionPhotos(st.session.id)).sort((a, b) => a.seq - b.seq);
  updateCount(); updateStationBtn();
  const last = st.photos[st.photos.length - 1];
  if (last) { const b = await getBlobs(last.id); if (b && b.preview) setGhost(b.preview); }
  else setGhost(null);
}

/* ---------------- Câmera ---------------- */
async function startCamera() {
  stopCamera();
  const constraints = { audio: false, video: { ...(cfg.deviceId ? { deviceId: { exact: cfg.deviceId } } : { facingMode: { ideal: 'environment' } }), width: { ideal: 4032 }, height: { ideal: 3024 }, aspectRatio: { ideal: 4 / 3 } } };
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia(constraints); }
  catch (e) { if (!cfg.deviceId) throw e; cfg.deviceId = null; saveCfg(); return startCamera(); }
  st.stream = stream; st.track = stream.getVideoTracks()[0];
  const v = $('#video'); v.srcObject = stream; await v.play().catch(() => {});
  st.imageCapture = ('ImageCapture' in window) ? new ImageCapture(st.track) : null;
  try { // zoom 1x para manter a focal constante
    const caps = st.track.getCapabilities ? st.track.getCapabilities() : {};
    if (caps.zoom) await st.track.applyConstraints({ advanced: [{ zoom: Math.max(caps.zoom.min, 1) }] });
  } catch (e) {}
  const s = st.track.getSettings();
  if (!cfg.deviceId && s.deviceId) { cfg.deviceId = s.deviceId; saveCfg(); }
  st.photoMax = null;
  if (st.imageCapture?.getPhotoCapabilities) {
    try { const pc = await st.imageCapture.getPhotoCapabilities(); if (pc.imageWidth?.max) st.photoMax = { w: pc.imageWidth.max, h: pc.imageHeight.max }; } catch (e) {}
  }
  await listBackCameras(); updateLensUI();
  $('#camInfo').textContent = `Câmera: ${s.width}×${s.height} na prévia` + (st.photoMax ? ` · foto até ${st.photoMax.w}×${st.photoMax.h} (${(st.photoMax.w * st.photoMax.h / 1e6).toFixed(0)} MP)` : st.imageCapture ? ' · foto em resolução máxima disponível' : ' · foto na resolução da prévia');
  v.onloadedmetadata = layout; setTimeout(layout, 300);
  st.track.onended = () => { if (document.visibilityState === 'visible' && $('#cam').classList.contains('active')) startCamera().catch(() => {}); };
}
function stopCamera() { if (st.stream) st.stream.getTracks().forEach((t) => t.stop()); st.stream = null; }

function videoRect() {
  const v = $('#video'), W = v.clientWidth, H = v.clientHeight, vw = v.videoWidth || 4, vh = v.videoHeight || 3;
  const s = Math.min(W / vw, H / vh), w = vw * s, h = vh * s;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}
function layout() {
  const r = videoRect();
  for (const el of [$('#ghostWrap'), $('#grid')]) Object.assign(el.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px', right: 'auto', bottom: 'auto' });
  $('#grid').style.display = cfg.grid ? 'block' : 'none';
  applyGhostShift();
}
window.addEventListener('resize', () => setTimeout(layout, 150));

/* ---------------- Lentes ---------------- */
st.backCams = [];
async function listBackCameras() {
  try {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const back = all.filter((d) => !/front|frontal|user|selfie/i.test(d.label));
    st.backCams = back.length ? back : all;
  } catch (e) { st.backCams = []; }
}
function updateLensUI() {
  const lens = currentLens(), prof = activeProfile();
  $('#lensBtn').textContent = lens.short;
  const sel = $('#lensSel'), wrap = $('#lensWrap');
  wrap.style.display = prof ? '' : 'none';
  $('#focalWrap').style.display = prof ? 'none' : '';
  if (prof) {
    sel.innerHTML = Object.entries(prof.lenses).map(([k, l]) => `<option value="${k}">${l.name}</option>`).join('');
    sel.value = lens.key;
  }
  const idx = st.backCams.findIndex((d) => d.deviceId === cfg.deviceId);
  const cam = st.backCams[idx];
  $('#lensInfo').textContent = `Câmera em uso: ${cam ? (cam.label || 'câmera ' + (idx + 1)) : 'padrão'} (${idx + 1 || 1} de ${st.backCams.length || 1} traseiras que o navegador libera). ` +
    (prof ? `Campo de visão ≈ ${fovs(lens.f35).long.toFixed(0)}° no lado maior.` : '');
  $('#profileSel').value = cfg.profile;
  $('#profileInfo').textContent = `Aparelho detectado: ${devModel.model || 'desconhecido'}${activeProfile() ? ' · perfil ' + activeProfile().name : ''}`;
}
$('#lensBtn').onclick = async () => {
  if (st.backCams.length < 2) { toast('O navegador só libera uma câmera traseira neste aparelho. Ajuste a lente em ⚙️ se precisar.', 3500); return; }
  const i = st.backCams.findIndex((d) => d.deviceId === cfg.deviceId);
  cfg.deviceId = st.backCams[(i + 1) % st.backCams.length].deviceId; saveCfg();
  await startCamera();
  if (activeProfile() && !cfg.lensMap[cfg.deviceId]) askLens();
  else toast(`Câmera ${st.backCams.findIndex((d) => d.deviceId === cfg.deviceId) + 1}/${st.backCams.length}: ${currentLens().name}`, 3000);
};
function askLens() {
  const prof = activeProfile(); if (!prof) return;
  $('#lensAskBtns').innerHTML = '';
  for (const [k, l] of Object.entries(prof.lenses)) {
    const b = document.createElement('button'); b.className = 'btn' + (k === 'main' ? ' primary' : ''); b.textContent = `${l.short} · ${l.f35} mm`;
    b.onclick = () => { cfg.lensMap[cfg.deviceId || 'default'] = k; saveCfg(); $('#lensAsk').classList.add('hidden'); updateLensUI(); updateGuide(); toast(`Lente ${l.short} registrada para esta câmera`); };
    $('#lensAskBtns').appendChild(b);
  }
  $('#lensAsk').classList.remove('hidden');
}
$('#lensSel').onchange = (e) => { cfg.lensMap[cfg.deviceId || 'default'] = e.target.value; saveCfg(); updateLensUI(); updateGuide(); };
$('#profileSel').onchange = (e) => { cfg.profile = e.target.value; saveCfg(); updateLensUI(); updateGuide(); };

/* ---------------- Fantasma (foto anterior) ---------------- */
function setGhost(blob) {
  if (st.ghostUrl) URL.revokeObjectURL(st.ghostUrl);
  st.ghostUrl = blob ? URL.createObjectURL(blob) : null;
  const g = $('#ghost'); if (st.ghostUrl) { g.src = st.ghostUrl; g.style.display = ''; } else { g.removeAttribute('src'); g.style.display = 'none'; }
}
function applyGhostShift() {
  const r = videoRect(), k = 1 - cfg.overlap / 100, g = $('#ghost');
  let tx = 0, ty = 0;
  if (cfg.dir === 'right') tx = -k * r.w;     // girando/andando para a direita: a anterior sai pela esquerda
  if (cfg.dir === 'left') tx = k * r.w;
  if (cfg.dir === 'up') ty = k * r.h;
  if (cfg.dir === 'down') ty = -k * r.h;
  g.style.transform = `translate(${tx}px,${ty}px)`;
  g.style.opacity = cfg.opacity / 100;
  $$('.dirBtn').forEach((b) => b.classList.toggle('on', b.dataset.dir === cfg.dir));
  $('#dirLabel').textContent = { left: 'esquerda', right: 'direita', up: 'cima', down: 'baixo', none: 'parado' }[cfg.dir];
}
$$('.dirBtn').forEach((b) => (b.onclick = () => { cfg.dir = b.dataset.dir; saveCfg(); applyGhostShift(); updateGuide(); }));
$('#opacity').value = cfg.opacity;
$('#opacity').oninput = (e) => { cfg.opacity = +e.target.value; saveCfg(); applyGhostShift(); };

/* ---------------- Sensores ---------------- */
function startGeo() {
  if (!('geolocation' in navigator)) { $('#hudGps').textContent = 'Sem GPS'; return; }
  navigator.geolocation.watchPosition((p) => {
    const c = p.coords;
    st.geo = { lat: c.latitude, lon: c.longitude, alt: c.altitude, acc: c.accuracy, altAcc: c.altitudeAccuracy, t: p.timestamp };
    const el = $('#hudGps'); el.textContent = `GPS ±${c.accuracy.toFixed(c.accuracy < 10 ? 1 : 0)} m`;
    el.className = 'pill ' + (c.accuracy <= 5 ? 'ok' : c.accuracy <= 15 ? 'warn' : 'bad');
    onGeoMap(); updateGuide();
  }, (e) => { $('#hudGps').textContent = 'GPS: ' + (e.code === 1 ? 'negado' : 'sem sinal'); $('#hudGps').className = 'pill bad'; },
  { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}

// Direção da câmera traseira a partir de alpha/beta/gamma (W3C: R = Rz(α)·Rx(β)·Ry(γ), câmera = -Z do aparelho)
function camFromEuler(a, b, g) {
  const ca = Math.cos(a * D2R), sa = Math.sin(a * D2R), cb = Math.cos(b * D2R), sb = Math.sin(b * D2R), cg = Math.cos(g * D2R), sg = Math.sin(g * D2R);
  const x = -ca * sg - sa * sb * cg, y = -sa * sg + ca * sb * cg, z = -cb * cg;
  const heading = norm360(Math.atan2(x, y) * R2D);
  const pitch = Math.asin(Math.max(-1, Math.min(1, z))) * R2D;
  const roll = Math.atan2(sg * cb, sb) * R2D;
  return { heading, pitch, roll };
}
let smooth = null;
function onOrientation(e, absolute) {
  if (e.alpha == null || e.beta == null) return;
  let alpha = e.alpha;
  if (e.webkitCompassHeading != null) { // iOS: alpha é relativo; calibra com a bússola
    const off = norm360(360 - e.webkitCompassHeading - e.alpha);
    st.iosOffset = st.iosOffset == null ? off : norm360(st.iosOffset + angDiff(off, st.iosOffset) * 0.05);
    alpha = norm360(e.alpha + st.iosOffset); st.ori.src = 'bússola iOS';
  } else if (!absolute && !e.absolute) { st.ori.src = 'relativa (sem norte)'; } else st.ori.src = 'absoluta';
  const o = camFromEuler(alpha, e.beta, e.gamma || 0);
  if (!smooth) smooth = o;
  else { smooth.heading = norm360(smooth.heading + angDiff(o.heading, smooth.heading) * 0.25); smooth.pitch += (o.pitch - smooth.pitch) * 0.25; smooth.roll += angDiff(o.roll, smooth.roll) * 0.25; }
  Object.assign(st.ori, smooth);
  scheduleHud();
}
let hudPending = false;
function scheduleHud() { if (hudPending) return; hudPending = true; requestAnimationFrame(() => { hudPending = false; updateHud(); }); }
function updateHud() {
  const o = st.ori;
  if (o.heading != null) {
    $('#hudDir').textContent = `Dir ${o.heading.toFixed(0)}°${o.src.startsWith('relativa') ? '*' : ''}`;
    $('#hudPitch').textContent = `Incl ${o.pitch >= 0 ? '+' : ''}${o.pitch.toFixed(0)}°`;
  }
  updateGuide(); liveMapHeading();
  if ($('#tab-sphere').classList.contains('active') && $('#coverage').classList.contains('active')) drawSphere();
  if (st.auto) maybeAutoShoot();
}
let sensorsOn = false;
async function startSensors() {
  if (sensorsOn) return true;
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission(); if (r !== 'granted') throw new Error('negado');
    }
  } catch (e) { $('#sensorInfo').textContent = 'Permissão de sensores de movimento não confirmada; tentando mesmo assim.'; }
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', (e) => onOrientation(e, true));
  else window.addEventListener('deviceorientation', (e) => onOrientation(e, false));
  sensorsOn = true;
  setTimeout(() => { $('#sensorInfo').textContent = st.ori.heading == null ? 'Nenhum dado de orientação recebido (o aparelho pode não ter giroscópio/bússola).' : `Orientação: ${st.ori.src}. Se a direção parecer errada, faça um "8" no ar com o celular para calibrar a bússola.`; }, 1500);
  return true;
}
$('#calibBtn').onclick = startSensors;

/* ---------------- Guia de sobreposição ---------------- */
function currentFov() {
  const v = $('#video'); const landscape = (v.videoWidth || 4) >= (v.videoHeight || 3);
  const f = fovs(curF35()); return landscape ? { h: f.long, v: f.short, landscape } : { h: f.short, v: f.long, landscape };
}
function guideState() {
  const last = st.photos.filter((p) => p.station === st.session.station).slice(-1)[0] || st.photos[st.photos.length - 1];
  if (!last || st.ori.heading == null) return null;
  const f = currentFov(), k = 1 - cfg.overlap / 100;
  const dTurn = angDiff(st.ori.heading, last.heading ?? st.ori.heading);
  const dTilt = st.ori.pitch - (last.pitch ?? st.ori.pitch);
  const vertical = cfg.dir === 'up' || cfg.dir === 'down';
  const measured = vertical ? Math.abs(dTilt) : Math.abs(dTurn);
  const target = (vertical ? f.v : f.h) * k;
  let move = null;
  if (st.geo && last.lat != null) move = haversine(st.geo, last);
  return { last, dTurn, dTilt, measured, target, move, vertical };
}
function updateGuide() {
  if (!st.session) return;
  const g = guideState(), msg = $('#guideMsg');
  if (!g) {
    $('#guideData').classList.add('hidden'); msg.classList.remove('hidden');
    if (st.ori.heading == null) {
      msg.textContent = 'Sem sensores de movimento: toque aqui para ativar o guia de giro.'; msg.classList.add('action');
      msg.onclick = async () => { await startSensors(); toast(st.ori.heading == null ? 'O aparelho não enviou dados de orientação. Veja ⚙️.' : 'Sensores ativados'); };
    } else { msg.textContent = 'Tire a 1ª foto para começar o guia de sobreposição.'; msg.classList.remove('action'); msg.onclick = null; }
    return;
  }
  $('#guideData').classList.remove('hidden'); msg.classList.add('hidden');
  $('#gTurn').textContent = `${g.dTurn >= 0 ? '→' : '←'} ${Math.abs(g.dTurn).toFixed(0)}°`;
  $('#gTilt').textContent = `${g.dTilt >= 0 ? '↑' : '↓'} ${Math.abs(g.dTilt).toFixed(0)}°`;
  $('#gTurnTarget').textContent = `alvo ${g.target.toFixed(0)}° ${g.vertical ? '(vertical)' : ''}`;
  $('#gMove').textContent = g.move == null ? '—' : `${g.move.toFixed(1)} m`;
  const scale = g.target * 1.5, bar = $('#gBar');
  bar.style.width = Math.min(100, (g.measured / scale) * 100) + '%';
  $('#gBarTarget').style.left = (100 / 1.5) + '%';
  const state = g.measured > g.target * 1.25 ? 'bad' : g.measured >= g.target * 0.6 ? 'ok' : 'low';
  bar.className = state === 'low' ? '' : state;
  const gs = $('#gState'); gs.className = 'gstate ' + state;
  gs.textContent = state === 'ok' ? '✓ ok, fotografe' : state === 'bad' ? '⚠ passou, volte' : (g.vertical ? '⇅ incline mais' : '↻ gire mais');
}
function maybeAutoShoot() {
  if (st.busy || Date.now() - st.lastShot < 1200) return;
  const g = guideState(); if (!g) return;
  if (g.measured >= g.target && g.measured <= g.target * 1.3) capture();
}
$('#autoBtn').onclick = () => {
  st.auto = !st.auto; $('#autoBtn').textContent = 'Auto: ' + (st.auto ? 'on' : 'off'); $('#autoBtn').classList.toggle('on', st.auto);
  toast(st.auto ? 'Disparo automático: gire devagar e o app fotografa ao atingir a sobreposição alvo.' : 'Disparo automático desligado', 3500);
};

/* ---------------- Estação ---------------- */
function updateStationBtn() { $('#stationBtn').textContent = 'Estação ' + st.session.station; }
$('#stationBtn').onclick = async () => {
  const prev = st.session.station;
  st.session.station = Math.max(prev, ...st.photos.map((p) => p.station)) + 1; await putSession(st.session); updateStationBtn(); updateGuide();
  toast(`Estação ${st.session.station}: novo ponto de tomada`, 5000, { label: 'Desfazer', fn: async () => {
    st.session.station = prev; await putSession(st.session); updateStationBtn(); updateGuide(); toast(`Voltou para a estação ${prev}`);
  } });
};
function updateCount() {
  const n = st.photos.length, pend = st.photos.filter((p) => !p.exported).length;
  const el = $('#hudCount'); el.textContent = `${n} foto${n === 1 ? '' : 's'}` + (pend && pend < n ? ` · ${pend} a exportar` : '');
}

/* ---------------- Captura + EXIF ---------------- */
function dms(deg) {
  deg = Math.abs(deg); const d = Math.floor(deg), mf = (deg - d) * 60, m = Math.floor(mf), s = Math.round((mf - m) * 60 * 10000);
  return [[d, 1], [m, 1], [s, 10000]];
}
function buildExif(base, meta) {
  const ex = base || { '0th': {}, Exif: {}, GPS: {}, '1st': {}, thumbnail: null };
  ex['0th'] = ex['0th'] || {}; ex.Exif = ex.Exif || {}; ex.GPS = {};
  const I = piexif.ImageIFD, E = piexif.ExifIFD, G = piexif.GPSIFD;
  const d = new Date(meta.t);
  const prof = activeProfile(), lens = meta.lens || {};
  ex['0th'][I.Make] = ex['0th'][I.Make] || (prof ? prof.make : 'Topofoto');
  ex['0th'][I.Model] = ex['0th'][I.Model] || devModel.model || (prof ? prof.model : 'Smartphone');
  ex['0th'][I.Software] = 'Topofoto PWA';
  ex['0th'][I.DateTime] = exifDate(d);
  ex['0th'][I.ImageDescription] = `Topofoto #${meta.seq} est.${meta.station} dir=${fmt(meta.heading)} incl=${fmt(meta.pitch)} rol=${fmt(meta.roll)}`;
  ex.Exif[E.DateTimeOriginal] = exifDate(d);
  ex.Exif[E.DateTimeDigitized] = exifDate(d);
  ex.Exif[E.FocalLengthIn35mmFilm] = Math.round(meta.focal);
  if (lens.f) ex.Exif[E.FocalLength] = [Math.round(lens.f * 100), 100];
  if (lens.fn) ex.Exif[E.FNumber] = [Math.round(lens.fn * 10), 10];
  if (prof && lens.name) { ex.Exif[E.LensMake] = prof.make; ex.Exif[E.LensModel] = `${prof.name} ${lens.name}`; }
  const comment = JSON.stringify({ app: 'topofoto', seq: meta.seq, station: meta.station, lens: lens.short || null, heading: r2(meta.heading), pitch: r2(meta.pitch), roll: r2(meta.roll), acc: r2(meta.acc), session: st.session.name });
  ex.Exif[E.UserComment] = 'ASCII\0\0\0' + comment;
  if (meta.lat != null) {
    ex.GPS[G.GPSVersionID] = [2, 3, 0, 0];
    ex.GPS[G.GPSLatitudeRef] = meta.lat >= 0 ? 'N' : 'S'; ex.GPS[G.GPSLatitude] = dms(meta.lat);
    ex.GPS[G.GPSLongitudeRef] = meta.lon >= 0 ? 'E' : 'W'; ex.GPS[G.GPSLongitude] = dms(meta.lon);
    if (meta.alt != null) { ex.GPS[G.GPSAltitudeRef] = meta.alt < 0 ? 1 : 0; ex.GPS[G.GPSAltitude] = [Math.round(Math.abs(meta.alt) * 100), 100]; }
    if (meta.acc != null) {
      ex.GPS[G.GPSHPositioningError] = [Math.round(meta.acc * 100), 100];
      ex.GPS[G.GPSDOP] = [Math.round(meta.acc * 100), 100]; // OpenSfM/ODM lê o GPSDOP como precisão em metros
    }
    ex.GPS[G.GPSMapDatum] = 'WGS-84';
    const u = new Date(meta.geoT || meta.t);
    ex.GPS[G.GPSDateStamp] = `${u.getUTCFullYear()}:${pad(u.getUTCMonth() + 1)}:${pad(u.getUTCDate())}`;
    ex.GPS[G.GPSTimeStamp] = [[u.getUTCHours(), 1], [u.getUTCMinutes(), 1], [u.getUTCSeconds(), 1]];
  }
  if (meta.heading != null) { ex.GPS[G.GPSImgDirectionRef] = 'M'; ex.GPS[G.GPSImgDirection] = [Math.round(meta.heading * 100), 100]; }
  ex['1st'] = {}; ex.thumbnail = null;
  return ex;
}
const fmt = (v) => (v == null ? 'NA' : v.toFixed(1));
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

async function capture() {
  if (st.busy || !st.stream) return;
  st.busy = true; $('#shutter').classList.add('busy');
  try {
    const v = $('#video');
    const f = currentFov();
    const meta = {
      id: uid(), session: st.session.id, seq: (st.photos.length ? st.photos[st.photos.length - 1].seq : 0) + 1,
      station: st.session.station, t: Date.now(),
      lat: st.geo?.lat ?? null, lon: st.geo?.lon ?? null, alt: st.geo?.alt ?? null, acc: st.geo?.acc ?? null, altAcc: st.geo?.altAcc ?? null, geoT: st.geo?.t ?? null,
      heading: st.ori.heading, pitch: st.ori.pitch, roll: st.ori.roll, orisrc: st.ori.src,
      focal: curF35(), lens: currentLens(), landscape: f.landscape, dir: cfg.dir,
    };
    // prévia (também vira o fantasma) — sempre do quadro da prévia, alinha exatamente com o vídeo
    const vw = v.videoWidth, vh = v.videoHeight, ps = Math.min(1, 1280 / Math.max(vw, vh));
    const pc = document.createElement('canvas'); pc.width = Math.round(vw * ps); pc.height = Math.round(vh * ps);
    pc.getContext('2d').drawImage(v, 0, 0, pc.width, pc.height);
    $('#flash').classList.add('on'); setTimeout(() => $('#flash').classList.remove('on'), 60);
    if (cfg.vibrate && navigator.vibrate) navigator.vibrate(40);
    const preview = await canvasBlob(pc, 0.75);

    let full = null;
    const photoBetter = !st.photoMax || st.photoMax.w * st.photoMax.h > vw * vh; // só usa takePhoto se render mais pixels que a prévia
    if (cfg.hires && st.imageCapture && photoBetter) {
      try { full = await st.imageCapture.takePhoto(st.photoMax ? { imageWidth: st.photoMax.w, imageHeight: st.photoMax.h } : undefined); } catch (e) { console.warn('takePhoto falhou', e); }
    }
    if (full && full.type !== 'image/jpeg') { // alguns aparelhos devolvem PNG: converte para JPEG
      try {
        const bmp = await createImageBitmap(full), fc = document.createElement('canvas');
        fc.width = bmp.width; fc.height = bmp.height; fc.getContext('2d').drawImage(bmp, 0, 0);
        full = await canvasBlob(fc, cfg.quality / 100);
      } catch (e) { full = null; }
    }
    if (!full) {
      const fc = document.createElement('canvas'); fc.width = vw; fc.height = vh;
      fc.getContext('2d').drawImage(v, 0, 0); full = await canvasBlob(fc, cfg.quality / 100);
    }
    // dimensões reais
    try { const bmp = await createImageBitmap(full); meta.w = bmp.width; meta.h = bmp.height; bmp.close && bmp.close(); } catch (e) { meta.w = vw; meta.h = vh; }
    // a foto em resolução máxima pode vir em outra orientação que a prévia; a prévia define retrato/paisagem
    meta.landscape = f.landscape;
    // EXIF (preserva o que o navegador já gravou, ex.: orientação)
    let url = await blobToDataURL(full), base = null;
    try { base = piexif.load(url); } catch (e) {}
    try { url = piexif.insert(piexif.dump(buildExif(base, meta)), url); }
    catch (e) { console.warn('EXIF com dados do aparelho falhou, regravando limpo', e); url = piexif.insert(piexif.dump(buildExif(null, meta)), piexif.remove(url)); }
    const fullBlob = dataURLToBlob(url);
    meta.size = fullBlob.size;
    await savePhoto(meta, { full: fullBlob, preview });
    st.photos.push(meta); st.lastShot = Date.now();
    setGhost(preview); updateCount(); updateGuide(); addPhotoToMap(meta);
    if (meta.lat == null) toast('Foto salva sem GPS (sem sinal ainda)');
  } catch (e) {
    console.error(e); toast('Erro ao fotografar: ' + e.message, 4000);
  } finally { st.busy = false; $('#shutter').classList.remove('busy'); }
}
$('#shutter').onclick = capture;
document.addEventListener('keydown', (e) => { if ($('#cam').classList.contains('active') && (e.key === 'AudioVolumeUp' || e.key === 'VolumeUp' || e.key === ' ')) { e.preventDefault(); capture(); } });

/* ---------------- Mapa de cobertura ---------------- */
let map, layers = {}, photoLayer, posMarker, accCircle, liveWedge, pathLine;
const TILES = {
  sat: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 19, maxZoom: 23, attribution: 'Imagem © Esri' }),
  osm: () => L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxNativeZoom: 19, maxZoom: 23, attribution: '© OpenStreetMap' }),
};
function destPoint(lat, lon, brg, dist) {
  const R = 6371008.8, d = dist / R, b = brg * D2R, p1 = lat * D2R, l1 = lon * D2R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 * R2D, l2 * R2D];
}
function wedge(lat, lon, heading, hfov, r) {
  const pts = [[lat, lon]];
  for (let i = 0; i <= 8; i++) pts.push(destPoint(lat, lon, heading - hfov / 2 + (hfov * i) / 8, r));
  return pts;
}
function tiltColor(p) { return p == null ? '#aaa' : p > 30 ? '#3fe0f5' : p < -30 ? '#c77dff' : '#ffb300'; }
function initMap() {
  if (map) return;
  map = L.map('map', { zoomControl: true, attributionControl: true }).setView([-15.78, -47.93], 4);
  layers.sat = TILES.sat(); layers.osm = TILES.osm();
  layers[cfg.base].addTo(map); $('#baseBtn').textContent = cfg.base === 'sat' ? 'Mapa' : 'Satélite';
  photoLayer = L.layerGroup().addTo(map);
  $('#baseBtn').onclick = () => { map.removeLayer(layers[cfg.base]); cfg.base = cfg.base === 'sat' ? 'osm' : 'sat'; layers[cfg.base].addTo(map); $('#baseBtn').textContent = cfg.base === 'sat' ? 'Mapa' : 'Satélite'; saveCfg(); };
  $('#centerBtn').onclick = () => { if (st.geo) map.setView([st.geo.lat, st.geo.lon], 20); };
}
function addPhotoToMap(p) {
  if (!map || p.lat == null) return;
  const f = photoFov(p), r = 2.5;
  const poly = L.polygon(p.heading == null ? wedge(p.lat, p.lon, 0, 359, 0.6) : wedge(p.lat, p.lon, p.heading, f.h, r),
    { color: tiltColor(p.pitch), weight: 1, fillOpacity: 0.18 });
  poly.bindPopup(() => {
    const div = document.createElement('div'); div.style.width = '200px';
    div.innerHTML = `<b>#${p.seq}</b> · est. ${p.station}<br>dir ${fmt(p.heading)}° · incl ${fmt(p.pitch)}°<br>GPS ±${p.acc ? p.acc.toFixed(1) : '?'} m<br>`;
    const img = document.createElement('img'); img.style.width = '100%'; img.style.marginTop = '4px'; div.appendChild(img);
    getBlobs(p.id).then((b) => { if (b) img.src = URL.createObjectURL(b.preview); });
    return div;
  });
  poly.addTo(photoLayer);
  L.circleMarker([p.lat, p.lon], { radius: 3, color: '#fff', weight: 1, fillColor: tiltColor(p.pitch), fillOpacity: 1 }).addTo(photoLayer);
  redrawPath();
}
function redrawPath() {
  if (!map) return;
  const pts = st.photos.filter((p) => p.lat != null).map((p) => [p.lat, p.lon]);
  if (pathLine) pathLine.remove();
  pathLine = L.polyline(pts, { color: '#fff', weight: 1, opacity: 0.5, dashArray: '3 4' }).addTo(map);
}
function renderMap() {
  initMap(); photoLayer.clearLayers();
  st.photos.forEach(addPhotoToMap);
  setTimeout(() => {
    map.invalidateSize();
    const pts = st.photos.filter((p) => p.lat != null).map((p) => [p.lat, p.lon]);
    if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.3), { maxZoom: 21 });
    else if (st.geo) map.setView([st.geo.lat, st.geo.lon], 19);
  }, 50);
  onGeoMap();
}
function onGeoMap() {
  if (!map || !st.geo) return;
  const ll = [st.geo.lat, st.geo.lon];
  if (!posMarker) { posMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="pos-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) }).addTo(map); accCircle = L.circle(ll, { radius: st.geo.acc, color: '#3fa9f5', weight: 1, fillOpacity: 0.08 }).addTo(map); }
  posMarker.setLatLng(ll); accCircle.setLatLng(ll); accCircle.setRadius(st.geo.acc);
  liveMapHeading();
}
let lastWedge = 0;
function liveMapHeading() {
  if (!map || !st.geo || st.ori.heading == null || !$('#coverage').classList.contains('active')) return;
  if (Date.now() - lastWedge < 150) return; lastWedge = Date.now();
  const pts = wedge(st.geo.lat, st.geo.lon, st.ori.heading, currentFov().h, 4);
  if (!liveWedge) liveWedge = L.polygon(pts, { color: '#3fa9f5', weight: 2, fillOpacity: 0.25, interactive: false }).addTo(map);
  else liveWedge.setLatLngs(pts);
}

/* ---------------- Esfera de direções (por estação) ---------------- */
function fillStationSel() {
  const sel = $('#stationSel'); const cur = sel.value;
  const stations = [...new Set(st.photos.map((p) => p.station).concat([st.session.station]))].sort((a, b) => a - b);
  sel.innerHTML = stations.map((s) => `<option value="${s}">${s}${s === st.session.station ? ' (atual)' : ''}</option>`).join('');
  sel.value = cur && stations.includes(+cur) ? cur : st.session.station;
}
$('#stationSel').onchange = drawSphere;
function drawSphere() {
  const c = $('#sphere'), dpr = window.devicePixelRatio || 1, W = c.clientWidth, H = c.clientHeight;
  if (!W || !H) return;
  if (c.width !== W * dpr || c.height !== H * dpr) { c.width = W * dpr; c.height = H * dpr; }
  const x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0);
  const m = { l: 34, r: 8, t: 10, b: 24 }, w = W - m.l - m.r, h = H - m.t - m.b;
  const X = (hd) => m.l + (hd / 360) * w, Y = (p) => m.t + ((90 - p) / 180) * h;
  x.fillStyle = '#05080c'; x.fillRect(0, 0, W, H);
  x.fillStyle = '#1a0f12'; x.fillRect(m.l, m.t, w, h);
  const station = +$('#stationSel').value || st.session.station;
  const ps = st.photos.filter((p) => p.station === station && p.heading != null);
  x.save(); x.beginPath(); x.rect(m.l, m.t, w, h); x.clip();
  for (const p of ps) {
    const f = photoFov(p);
    const top = Math.min(90, p.pitch + f.v / 2), bot = Math.max(-90, p.pitch - f.v / 2);
    const nearPole = top >= 89 || bot <= -89;
    const cosLat = Math.max(0.15, Math.cos(Math.min(Math.abs(top), Math.abs(bot), Math.abs(p.pitch)) * D2R));
    const hw = nearPole ? 360 : Math.min(360, f.h / cosLat);
    x.fillStyle = 'rgba(46,204,113,0.28)'; x.strokeStyle = 'rgba(46,204,113,0.8)';
    for (const off of [-360, 0, 360]) {
      const x0 = X(p.heading - hw / 2 + off), x1 = X(p.heading + hw / 2 + off);
      x.fillRect(x0, Y(top), x1 - x0, Y(bot) - Y(top)); x.strokeRect(x0, Y(top), x1 - x0, Y(bot) - Y(top));
    }
  }
  x.restore();
  // grade
  x.strokeStyle = 'rgba(255,255,255,.15)'; x.fillStyle = '#8fa3b8'; x.font = '11px system-ui'; x.lineWidth = 1;
  for (let hd = 0; hd <= 360; hd += 45) { x.beginPath(); x.moveTo(X(hd), m.t); x.lineTo(X(hd), m.t + h); x.stroke(); x.fillText({ 0: 'N', 90: 'L', 180: 'S', 270: 'O', 360: 'N' }[hd] ?? hd, X(hd) - 4, H - 8); }
  for (let p = -90; p <= 90; p += 30) { x.beginPath(); x.moveTo(m.l, Y(p)); x.lineTo(m.l + w, Y(p)); x.stroke(); x.fillText((p > 0 ? '+' : '') + p + '°', 2, Y(p) + 4); }
  // mira atual
  if (st.ori.heading != null && station === st.session.station) {
    const f = currentFov(), cx = X(st.ori.heading), cy = Y(st.ori.pitch);
    x.strokeStyle = '#3fa9f5'; x.lineWidth = 2;
    x.strokeRect(cx - (f.h / 360) * w / 2, cy - (f.v / 180) * h / 2, (f.h / 360) * w, (f.v / 180) * h);
    x.beginPath(); x.arc(cx, cy, 4, 0, 7); x.stroke();
  }
  x.fillStyle = '#e8eef5'; x.font = '12px system-ui';
  x.fillText(`${ps.length} fotos nesta estação`, m.l + 6, m.t + 14);
}

/* ---------------- Galeria ---------------- */
let galleryUrls = [];
async function renderGallery() {
  galleryUrls.forEach(URL.revokeObjectURL); galleryUrls = [];
  const g = $('#gallery'); g.innerHTML = '';
  if (!st.photos.length) g.innerHTML = '<p class="empty">Nenhuma foto neste levantamento ainda. Volte e abra a câmera.</p>';
  let lastSt = null;
  for (const p of [...st.photos].reverse()) {
    if (p.station !== lastSt) { const h = document.createElement('div'); h.className = 'gal-station'; h.textContent = 'Estação ' + p.station; g.appendChild(h); lastSt = p.station; }
    const fig = document.createElement('figure');
    fig.innerHTML = `<img alt=""><figcaption>#${p.seq} · ${p.lat != null ? '±' + (p.acc || 0).toFixed(0) + ' m' : 'sem GPS'}</figcaption>`;
    g.appendChild(fig);
    getBlobs(p.id).then((b) => { if (b) { const u = URL.createObjectURL(b.preview); galleryUrls.push(u); fig.querySelector('img').src = u; } });
    fig.onclick = () => openViewer(p);
  }
  const total = st.photos.reduce((s, p) => s + (p.size || 0), 0);
  let info = `${st.photos.length} fotos · ${(total / 1048576).toFixed(1)} MB neste levantamento`;
  if (navigator.storage?.estimate) { const e = await navigator.storage.estimate(); info += ` · espaço livre do app ≈ ${((e.quota - e.usage) / 1073741824).toFixed(1)} GB`; }
  $('#storageInfo').textContent = info;
}
let viewerUrl = null, viewerPhoto = null;
async function openViewer(p) {
  viewerPhoto = p; const b = await getBlobs(p.id); if (!b) return;
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = URL.createObjectURL(b.full); $('#viewerImg').src = viewerUrl;
  $('#viewerInfo').textContent = `#${p.seq} · est. ${p.station} · ${p.w}×${p.h} · dir ${fmt(p.heading)}° · incl ${fmt(p.pitch)}° · ${p.lat != null ? p.lat.toFixed(6) + ', ' + p.lon.toFixed(6) + ' ±' + p.acc.toFixed(1) + ' m' : 'sem GPS'}`;
  $('#viewer').classList.remove('hidden');
  $('#viewerImg').onload = renderMarks; renderMarks();
}
$('#viewerClose').onclick = () => { setMarking(false); $('#viewer').classList.add('hidden'); };
window.addEventListener('resize', () => { if (!$('#viewer').classList.contains('hidden')) renderMarks(); });

/* ---------------- Pontos de controle (GCP) ---------------- */
const putPhotoMeta = (m) => tx('photos', 'readwrite', (t) => t.objectStore('photos').put(m));
const gcps = () => (st.session.gcps = st.session.gcps || []);
const saveSession = () => putSession(st.session);
function imgRect(img) { // área exibida da imagem (object-fit: contain)
  const W = img.clientWidth, H = img.clientHeight, w0 = img.naturalWidth || 1, h0 = img.naturalHeight || 1;
  const k = Math.min(W / w0, H / h0); return { x: (W - w0 * k) / 2, y: (H - h0 * k) / 2, k };
}
function renderMarks() {
  const img = $('#viewerImg'), box = $('#marks'), list = $('#markList'); box.innerHTML = ''; list.innerHTML = '';
  if (!viewerPhoto || !img.naturalWidth) return;
  const r = imgRect(img);
  (viewerPhoto.marks || []).forEach((m, i) => {
    const d = document.createElement('div'); d.className = 'mark'; d.dataset.name = m.gcp;
    d.style.left = r.x + m.x * r.k + 'px'; d.style.top = r.y + m.y * r.k + 'px'; box.appendChild(d);
    const c = document.createElement('button'); c.className = 'chip'; c.textContent = `${m.gcp} (${m.x.toFixed(0)}, ${m.y.toFixed(0)}) ✕`;
    c.onclick = async () => { if (!confirm(`Remover a marcação de ${m.gcp} nesta foto?`)) return; viewerPhoto.marks.splice(i, 1); await putPhotoMeta(viewerPhoto); renderMarks(); };
    list.appendChild(c);
  });
}
let marking = false;
function setMarking(on) { marking = on; $('#viewer').classList.toggle('marking', on); $('#markHint').classList.toggle('hidden', !on); $('#markBtn').textContent = on ? 'Cancelar' : '📍 Marcar alvo'; }
$('#markBtn').onclick = () => setMarking(!marking);
$('#viewerStage').addEventListener('click', (e) => {
  if (!marking) return;
  const img = $('#viewerImg'), r = imgRect(img), b = img.getBoundingClientRect();
  const x = (e.clientX - b.left - r.x) / r.k, y = (e.clientY - b.top - r.y) / r.k;
  if (x < 0 || y < 0 || x > img.naturalWidth || y > img.naturalHeight) return;
  setMarking(false); openLoupe(x, y);
});
const loupe = { x: 0, y: 0, zoom: 4 };
function openLoupe(x, y) {
  Object.assign(loupe, { x, y });
  const sel = $('#gcpPick'), names = gcps().map((g) => g.name);
  const used = new Set((viewerPhoto.marks || []).map((m) => m.gcp));
  const suggestion = names.find((n) => !used.has(n));
  sel.innerHTML = names.map((n) => `<option value="${n}">${n}${used.has(n) ? ' (já marcado nesta foto)' : ''}</option>`).join('') + '<option value="__new">+ Novo ponto…</option>';
  sel.value = localStorage.getItem('tf.lastGcp') && names.includes(localStorage.getItem('tf.lastGcp')) && !used.has(localStorage.getItem('tf.lastGcp')) ? localStorage.getItem('tf.lastGcp') : (suggestion || '__new');
  $('#loupe').classList.remove('hidden'); drawLoupe();
}
function drawLoupe() {
  const c = $('#loupeCanvas'), x = c.getContext('2d'), img = $('#viewerImg'), S = c.width, half = S / 2 / loupe.zoom;
  x.imageSmoothingEnabled = loupe.zoom < 3; x.fillStyle = '#000'; x.fillRect(0, 0, S, S);
  x.drawImage(img, loupe.x - half, loupe.y - half, half * 2, half * 2, 0, 0, S, S);
  x.strokeStyle = '#ffb300'; x.lineWidth = 1.5;
  x.beginPath(); x.moveTo(S / 2, 0); x.lineTo(S / 2, S / 2 - 8); x.moveTo(S / 2, S / 2 + 8); x.lineTo(S / 2, S);
  x.moveTo(0, S / 2); x.lineTo(S / 2 - 8, S / 2); x.moveTo(S / 2 + 8, S / 2); x.lineTo(S, S / 2); x.stroke();
  x.beginPath(); x.arc(S / 2, S / 2, 14, 0, 7); x.stroke();
  $('#zoomVal').textContent = loupe.zoom + '×';
}
$('#loupeCanvas').addEventListener('click', (e) => {
  const c = e.currentTarget, b = c.getBoundingClientRect(), sc = c.width / b.width;
  const dx = ((e.clientX - b.left) * sc - c.width / 2) / loupe.zoom, dy = ((e.clientY - b.top) * sc - c.height / 2) / loupe.zoom;
  const img = $('#viewerImg');
  loupe.x = Math.min(img.naturalWidth, Math.max(0, loupe.x + dx)); loupe.y = Math.min(img.naturalHeight, Math.max(0, loupe.y + dy));
  drawLoupe();
});
$('#zoomIn').onclick = () => { loupe.zoom = Math.min(16, loupe.zoom * 2); drawLoupe(); };
$('#zoomOut').onclick = () => { loupe.zoom = Math.max(1, loupe.zoom / 2); drawLoupe(); };
$('#loupeCancel').onclick = () => $('#loupe').classList.add('hidden');
$('#loupeOk').onclick = async () => {
  let name = $('#gcpPick').value;
  if (name === '__new') {
    name = (prompt('Nome do ponto de controle (ex.: P1, GCP03):', 'P' + (gcps().length + 1)) || '').trim().replace(/\s+/g, '_');
    if (!name) return;
    if (!gcps().some((g) => g.name === name)) { gcps().push({ name, x: null, y: null, z: null }); await saveSession(); }
  }
  viewerPhoto.marks = (viewerPhoto.marks || []).filter((m) => m.gcp !== name);
  viewerPhoto.marks.push({ gcp: name, x: Math.round(loupe.x * 100) / 100, y: Math.round(loupe.y * 100) / 100 });
  await putPhotoMeta(viewerPhoto); localStorage.setItem('tf.lastGcp', name);
  $('#loupe').classList.add('hidden'); renderMarks();
  const n = marksOf(name).length; toast(`${name} marcado (${n} foto${n === 1 ? '' : 's'}${n < 3 ? ', marque em pelo menos 3' : ''})`, 3000);
};
const marksOf = (name) => st.photos.flatMap((p) => (p.marks || []).filter((m) => m.gcp === name).map((m) => ({ p, m })));

function renderGcpTable() {
  $('#gcpProj').value = st.session.proj || 'EPSG:31982';
  const t = $('#gcpTable'); t.innerHTML = '';
  if (!gcps().length) { t.innerHTML = '<p class="hint">Nenhum ponto ainda. Importe as coordenadas do RTK ou marque um alvo numa foto (Fotos → abrir foto → 📍).</p>'; return; }
  gcps().forEach((g, i) => {
    const n = marksOf(g.name).length, row = document.createElement('div'); row.className = 'gcp-row';
    const hasXYZ = [g.x, g.y, g.z].every((v) => v != null && v !== '');
    row.innerHTML = `<input data-k="name" value="${g.name}" aria-label="Nome"><input data-k="x" inputmode="decimal" placeholder="X / Este" value="${g.x ?? ''}"><input data-k="y" inputmode="decimal" placeholder="Y / Norte" value="${g.y ?? ''}"><input data-k="z" inputmode="decimal" placeholder="Z" value="${g.z ?? ''}"><button class="del" title="Apagar ponto">🗑️</button>
      <div class="cnt ${n >= 3 && hasXYZ ? 'ok' : 'bad'}">${n} foto${n === 1 ? '' : 's'} marcada${n === 1 ? '' : 's'}${n < 3 ? ' · mínimo 3' : ''}${hasXYZ ? '' : ' · sem coordenadas'}</div>`;
    row.querySelectorAll('input').forEach((inp) => (inp.onchange = async () => {
      const k = inp.dataset.k;
      if (k === 'name') {
        const nv = inp.value.trim().replace(/\s+/g, '_'); if (!nv) { inp.value = g.name; return; }
        for (const { p, m } of marksOf(g.name)) { m.gcp = nv; await putPhotoMeta(p); }
        g.name = nv;
      } else { const v = inp.value.trim().replace(',', '.'); g[k] = v === '' ? null : parseFloat(v); }
      await saveSession(); renderGcpTable();
    }));
    row.querySelector('.del').onclick = async () => {
      if (!confirm(`Apagar o ponto ${g.name}${n ? ` e suas ${n} marcações` : ''}?`)) return;
      for (const { p } of marksOf(g.name)) { p.marks = p.marks.filter((m) => m.gcp !== g.name); await putPhotoMeta(p); }
      gcps().splice(i, 1); await saveSession(); renderGcpTable();
    };
    t.appendChild(row);
  });
}
$('#gcpProj').onchange = async (e) => { st.session.proj = e.target.value.trim() || 'EPSG:31982'; await saveSession(); };
$('#gcpAdd').onclick = async () => {
  const name = (prompt('Nome do ponto:', 'P' + (gcps().length + 1)) || '').trim().replace(/\s+/g, '_'); if (!name) return;
  if (gcps().some((g) => g.name === name)) return toast('Já existe um ponto com esse nome');
  gcps().push({ name, x: null, y: null, z: null }); await saveSession(); renderGcpTable();
};
$('#gcpImport').onclick = () => $('#gcpFile').click();
$('#gcpFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return; const txt = await f.text(); e.target.value = '';
  let added = 0, updated = 0;
  for (const line of txt.split(/\r?\n/)) {
    const raw = line.trim(); if (!raw || raw.startsWith('#')) continue;
    if (/^(EPSG:|WGS84 UTM|\+proj)/i.test(raw)) { st.session.proj = raw; continue; }
    let parts = (/[;\t]/.test(raw) ? raw.split(/[;\t]/) : raw.split(/[,\s]+/)).map((v) => v.trim()).filter(Boolean);
    if (parts.length < 3) continue;
    const num = (v) => parseFloat(String(v).replace(',', '.'));
    let name, x, y, z;
    if (isNaN(num(parts[0]))) { name = parts[0]; x = num(parts[1]); y = num(parts[2]); z = parts[3] != null ? num(parts[3]) : 0; }
    else if (parts.length >= 4 && isNaN(num(parts[parts.length - 1]))) { name = parts[parts.length - 1]; x = num(parts[0]); y = num(parts[1]); z = num(parts[2]); }
    else { name = 'P' + (gcps().length + 1); x = num(parts[0]); y = num(parts[1]); z = parts[2] != null ? num(parts[2]) : 0; }
    if ([x, y].some(isNaN)) continue; // cabeçalho
    if (isNaN(z)) z = 0;
    const ex = gcps().find((g) => g.name === name);
    if (ex) { Object.assign(ex, { x, y, z }); updated++; } else { gcps().push({ name, x, y, z }); added++; }
  }
  await saveSession(); renderGcpTable();
  const warn = checkGcpZone();
  toast(`${added} pontos importados, ${updated} atualizados` + (warn ? ' · ' + warn : ''), warn ? 7000 : 3000);
};
// Lat/lon (WGS84 ≈ SIRGAS 2000) → UTM sul, para conferir se os pontos importados estão perto das fotos
function toUtmSouth(lat, lon, zone) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const phi = lat * D2R, lam = lon * D2R, lam0 = (zone * 6 - 183) * D2R;
  const N = a / Math.sqrt(1 - e2 * Math.sin(phi) ** 2), T = Math.tan(phi) ** 2, C = ep2 * Math.cos(phi) ** 2, A = Math.cos(phi) * (lam - lam0);
  const M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * phi - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * phi) + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * phi) - (35 * e2 ** 3 / 3072) * Math.sin(6 * phi));
  const E = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000;
  const Nn = k0 * (M + N * Math.tan(phi) * (A ** 2 / 2 + (5 - T + 9 * C + 4 * C ** 2) * A ** 4 / 24 + (61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6 / 720)) + 10000000;
  return [E, Nn];
}
function checkGcpZone() {
  const m = /^EPSG:319(7[89]|8\d)$/.exec(st.session.proj || 'EPSG:31982'); if (!m) return '';
  const zone = +(st.session.proj || 'EPSG:31982').slice(-2) - 60; // 31982 → 22
  const ph = st.photos.find((p) => p.lat != null), g = gcps().find((q) => q.x != null && q.y != null);
  if (!ph || !g) return '';
  const [E, N] = toUtmSouth(ph.lat, ph.lon, zone), d = Math.hypot(g.x - E, g.y - N);
  if (d < 5000) return '';
  if (Math.hypot(g.y - E, g.x - N) < 5000) return 'Atenção: parece que E e N estão trocados no arquivo.';
  return `Atenção: os pontos estão a ${(d / 1000).toFixed(0)} km das fotos. Confira o sistema (${st.session.proj || 'EPSG:31982'}, fuso ${zone}S).`;
}
function gcpListTxt() {
  const lines = [];
  for (const g of gcps()) {
    if ([g.x, g.y].some((v) => v == null || isNaN(v))) continue;
    for (const { p, m } of marksOf(g.name)) lines.push([g.x, g.y, g.z ?? 0, m.x.toFixed(2), m.y.toFixed(2), fileName(p), g.name].join(' '));
  }
  return lines.length ? [st.session.proj || 'EPSG:31982', ...lines].join('\n') + '\n' : null;
}
function marksCsv() {
  const rows = st.photos.flatMap((p) => (p.marks || []).map((m) => [m.gcp, fileName(p), m.x.toFixed(2), m.y.toFixed(2)].join(',')));
  return rows.length ? ['ponto,imagem,pixel_x,pixel_y', ...rows].join('\n') + '\n' : null;
}
$('#gcpExport').onclick = () => {
  const t = gcpListTxt(); if (!t) return toast('Falta marcar alvos em fotos e/ou informar as coordenadas X, Y dos pontos', 3500);
  download(new Blob([t], { type: 'text/plain' }), 'gcp_list.txt');
};
$('#viewerDel').onclick = async () => {
  if (!viewerPhoto || !confirm(`Apagar a foto #${viewerPhoto.seq}?`)) return;
  await deletePhoto(viewerPhoto.id); st.photos = st.photos.filter((p) => p.id !== viewerPhoto.id);
  $('#viewer').classList.add('hidden'); updateCount(); renderGallery(); if (map) renderMap();
  const last = st.photos[st.photos.length - 1]; if (last) getBlobs(last.id).then((b) => b && setGhost(b.preview)); else setGhost(null);
};

/* ---------------- Exportação ---------------- */
function fileName(p) { const l = p.lens && p.lens.key && p.lens.key !== 'custom' ? '_' + p.lens.key : ''; return `${safeName(st.session.name)}_${pad(p.seq, 4)}${l}.jpg`; }
function csv() {
  const head = 'label,latitude,longitude,altitude_m,h_acc_m,v_acc_m,heading_deg,tilt_deg,roll_deg,station,seq,datetime_utc,focal35_mm,lens,width,height,orientation_src';
  const rows = st.photos.map((p) => [fileName(p), p.lat ?? '', p.lon ?? '', p.alt ?? '', p.acc != null ? p.acc.toFixed(2) : '', p.altAcc != null ? p.altAcc.toFixed(2) : '',
    p.heading != null ? p.heading.toFixed(2) : '', p.pitch != null ? p.pitch.toFixed(2) : '', p.roll != null ? p.roll.toFixed(2) : '',
    p.station, p.seq, new Date(p.t).toISOString(), p.focal, p.lens ? p.lens.key : '', p.w || '', p.h || '', `"${p.orisrc || ''}"`].join(','));
  return [head, ...rows].join('\n');
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}
/* geo.txt do ODM: imagem lon lat alt yaw pitch roll prec_h prec_v (ângulos só p/ radiometria no ODM → 0) */
const NOFIX_ACC = 50;
const WEAK_H = 30, WEAK_V = 60; // modo "fraco": o drone RTK (cm) manda, o celular só ajuda a achar vizinhos
const GPS_MODES = {
  weak: 'Fraco – drone RTK manda (recomendado)',
  normal: 'Normal – precisão do celular',
  none: 'Não usar – fotos sem GPS',
};
function geoRows() {
  const withFix = st.photos.filter((p) => p.lat != null);
  return st.photos.map((p) => {
    let src = p, hacc = p.acc, vacc = p.altAcc, estimated = false;
    if (p.lat == null) { // sem GPS (área interna): usa a posição conhecida mais próxima no tempo, com precisão baixa
      if (!withFix.length) return null;
      src = withFix.reduce((a, b) => (Math.abs(b.t - p.t) < Math.abs(a.t - p.t) ? b : a));
      hacc = Math.max(NOFIX_ACC, src.acc || 0); vacc = null; estimated = true;
    }
    hacc = Math.max(0.5, hacc || 10);
    vacc = Math.max(1, vacc || hacc * 1.5);
    if (cfg.gpsMode === 'weak') { hacc = Math.max(hacc, WEAK_H); vacc = Math.max(vacc, WEAK_V); }
    let alt = src.alt;
    if (alt == null) { // sem altitude: pega a mais próxima no tempo; se não houver, 0 com precisão vertical muito baixa
      const wa = st.photos.filter((q) => q.alt != null);
      if (wa.length) { alt = wa.reduce((a, b) => (Math.abs(b.t - p.t) < Math.abs(a.t - p.t) ? b : a)).alt; vacc = Math.max(vacc, 30); }
      else { alt = 0; vacc = 1000; }
    }
    return { p, lon: src.lon, lat: src.lat, alt, hacc, vacc, estimated };
  }).filter(Boolean);
}
function geoTxt() {
  if (cfg.gpsMode === 'none') return null;
  return ['EPSG:4326', ...geoRows().map((r) => [fileName(r.p), r.lon.toFixed(8), r.lat.toFixed(8), (+r.alt).toFixed(3), 0, 0, 0, r.hacc.toFixed(2), r.vacc.toFixed(2), r.estimated ? 'sem_gps_estimado' : `est${r.p.station}`].join(' '))].join('\n') + '\n';
}
function gcpReadme() {
  if (!gcps().length) return '';
  const st_ = gcps().map((g) => `    ${g.name}: ${marksOf(g.name).length} foto(s)${g.x == null ? ' · SEM COORDENADAS (fora do gcp_list.txt)' : ''}`).join('\n');
  return `
PONTOS DE CONTROLE MARCADOS NO TOPOFOTO (${st.session.proj || 'EPSG:31982'})
${st_}
  - gcp_list.txt já traz os pixels marcados nas fotos de chão. Quando há gcp_list.txt, o ODM georreferencia pelos
    pontos e ignora o GPS das fotos. Com drone RTK use --force-gps para combinar GCPs + RTK.
  - Para amarrar o drone, marque os MESMOS pontos também nas fotos do drone: abra este gcp_list.txt no GCP Editor Pro
    ou no GCP Interface do WebODM, carregue as fotos do drone e acrescente as marcações (mesmo nome de ponto).
  - gcp_marcacoes.csv lista todas as marcações, inclusive de pontos ainda sem coordenadas.
`;
}
function odmReadme() {
  const n = st.photos.length, noFix = st.photos.filter((p) => p.lat == null).length;
  const lenses = [...new Set(st.photos.map((p) => (p.lens && p.lens.name) || `${p.focal} mm`))].join(', ');
  const mode = cfg.gpsMode;
  const gpsTxt = mode === 'weak'
    ? `FRACO: geo.txt com precisão mínima de ${WEAK_H} m (horizontal) e ${WEAK_V} m (vertical) para TODAS as fotos do celular.
  O ODM usa a precisão de cada foto como peso: o drone RTK (centímetros, lido do XMP da DJI) domina o
  georreferenciamento e o GPS do celular só ajuda a escolher quais fotos comparar.`
    : mode === 'none'
    ? `NÃO USAR: as fotos saem sem GPS no EXIF e não há geo.txt. O ODM aceita (avisa "GPS position not available")
  e o posicionamento das fotos do celular vem só da correspondência de imagem com as fotos do drone.
  Use este modo só se o modo FRACO der problema: sem posição aproximada, a busca de pares fica mais difícil.`
    : `NORMAL: geo.txt com a precisão que o celular informou (3–10 m ao ar livre). Use só sem drone RTK.`;
  return `TOPOFOTO → OpenDroneMap (ODM / WebODM)
Levantamento: ${st.session.name}
Exportado: ${new Date().toLocaleString('pt-BR')}
Fotos: ${n}  (sem GPS próprio: ${noFix})   Lentes: ${lenses}

METODOLOGIA: drone RTK georreferencia, celular só amarra
  O georreferenciamento vem das fotos do drone com RTK. As fotos do celular entram no mesmo
  processamento e se ligam ao bloco do drone pela correspondência de imagem (pontos homólogos).
  GPS do celular nesta exportação: ${gpsTxt}

ESTRUTURA
  images/        fotos JPG (EXIF: Make/Model, focal real e 35 mm, direção${mode === 'none' ? '' : ', GPS WGS84 e GPSDOP'})
${mode === 'none' ? '' : '  geo.txt        posição + precisão horizontal/vertical por foto do celular (EPSG:4326)\n'}  posicoes.csv   direção (azimute magnético), inclinação, rolagem, estação e lente de cada foto
  metadados.json

MONTAR O PROJETO
  projeto/images/   fotos do drone RTK + fotos do celular, todas juntas (nomes não colidem)
  projeto/geo.txt   este geo.txt (só lista as fotos do celular; o drone usa o próprio EXIF/XMP RTK)
  WebODM: "Select Images and GCP" → selecione todas as fotos + geo.txt juntos.

OPÇÕES DO ODM (ponto de partida)
  --feature-quality ultra --min-num-features 16000 --matcher-neighbors 40
  --pc-quality high --mesh-size 1000000 --use-3dmesh
  NÃO use --gps-accuracy: ele força o mesmo valor para TODAS as fotos e apaga o peso alto do RTK do drone.
  Se o bloco do celular sair separado do drone: aumente --matcher-neighbors (60–80) e confira as fotos de transição.

CAPTURA DE TRANSIÇÃO (o que realmente amarra o celular ao drone)
  - Drone: além do mapeamento, voe órbitas oblíquas baixas em volta da construção (10–15 m, gimbal −30° a −45°)
    e, onde for seguro, uma passada a 3–5 m com gimbal quase horizontal, olhando para as fachadas.
  - Celular: comece de longe, mostrando fachada + telhado + terreno, e vá se aproximando. Fotografe para cima os
    beirais e o topo das paredes, que também aparecem nas oblíquas do drone.
  - Evite saltos de escala: a distância (e o tamanho do pixel no objeto) deve diminuir aos poucos do drone ao chão.
  - Entre em casa fotografando a porta de fora para dentro e de dentro para fora.

PLANO B: pontos naturais tirados do modelo do drone
  Se mesmo assim o celular não se ligar, processe primeiro só o drone RTK, meça no ortomosaico/MDS (QGIS) ou na
  nuvem de pontos as coordenadas de 5+ detalhes nítidos visíveis do chão (quinas, tampas, cantos de soleira),
  importe-os na aba Pontos do Topofoto (EPSG:31982), marque-os nas fotos do celular e nas do drone e processe tudo
  com gcp_list.txt + --force-gps (para o ODM continuar usando também o RTK do drone).

LIMITES (sinceramente)
  - O ODM não tem "pontos de amarração sem coordenada" nem opção de usar uma câmera só para textura.
  - Mistura de fotos com e sem georreferência é delicada no ODM (há relatos de modelo inclinado); por isso o
    padrão é manter o GPS do celular com peso muito baixo em vez de removê-lo.
  - Altitude do celular é elipsoidal; com ${WEAK_V} m de precisão vertical ela praticamente não influencia.
${gcpReadme()}`;
}
$('#geoBtn').onclick = () => { const g = geoTxt(); if (!g) return toast('Modo "Não usar GPS" ativo em ⚙️: não há geo.txt'); download(new Blob([g], { type: 'text/plain' }), 'geo.txt'); };
// Ajusta o EXIF na exportação conforme o modo de GPS
async function exportBlob(blob) {
  if (cfg.gpsMode === 'normal') return blob;
  try {
    const url = await blobToDataURL(blob), ex = piexif.load(url), G = piexif.GPSIFD;
    if (cfg.gpsMode === 'none') { ex.GPS = {}; }
    else if (ex.GPS && ex.GPS[G.GPSLatitude]) {
      const cur = ex.GPS[G.GPSDOP] ? ex.GPS[G.GPSDOP][0] / ex.GPS[G.GPSDOP][1] : 0;
      ex.GPS[G.GPSDOP] = [Math.round(Math.max(cur, WEAK_H) * 100), 100];
    }
    ex.thumbnail = null; ex['1st'] = {};
    return dataURLToBlob(piexif.insert(piexif.dump(ex), url));
  } catch (e) { console.warn('EXIF na exportação', e); return blob; }
}
$('#csvBtn').onclick = () => download(new Blob([csv()], { type: 'text/csv' }), `${safeName(st.session.name)}_posicoes.csv`);
$('#exportBtn').onclick = async () => {
  if (!st.photos.length) return toast('Nenhuma foto ainda');
  const PART = 120, parts = Math.ceil(st.photos.length / PART), btn = $('#exportBtn');
  btn.disabled = true;
  try {
    for (let k = 0; k < parts; k++) {
      const zip = new JSZip(), chunk = st.photos.slice(k * PART, (k + 1) * PART);
      for (let i = 0; i < chunk.length; i++) {
        btn.textContent = `Preparando ${k * PART + i + 1}/${st.photos.length}…`;
        const b = await getBlobs(chunk[i].id); if (b) zip.file('images/' + fileName(chunk[i]), await exportBlob(b.full));
      }
      if (k === 0) {
        const gt = geoTxt(); if (gt) zip.file('geo.txt', gt);
        zip.file('LEIA-ME_ODM.txt', odmReadme());
        const gl = gcpListTxt(), mc = marksCsv();
        if (gl) zip.file('gcp_list.txt', gl);
        if (mc) zip.file('gcp_marcacoes.csv', mc);
        zip.file('posicoes.csv', csv());
        zip.file('metadados.json', JSON.stringify({ levantamento: st.session.name, exportado: new Date().toISOString(), convencoes: { heading_deg: 'azimute magnético da câmera (0=N, horário)', tilt_deg: '0=horizonte, positivo para cima', roll_deg: 'giro em torno do eixo da câmera' }, fotos: st.photos }, null, 1));
      }
      btn.textContent = `Compactando parte ${k + 1}/${parts}…`;
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      download(blob, `${safeName(st.session.name)}${parts > 1 ? `_parte${k + 1}de${parts}` : ''}.zip`);
      await new Promise((r) => setTimeout(r, 1500));
    }
    const now = Date.now();
    for (const ph of st.photos) { ph.exported = now; await putPhotoMeta(ph); }
    st.session.lastExport = now; await putSession(st.session); updateCount();
    toast(`Exportação concluída (${st.photos.length} fotos): veja a pasta Downloads`, 4000);
  } catch (e) { toast('Erro na exportação: ' + e.message, 5000); }
  finally { btn.disabled = false; btn.textContent = 'Exportar projeto ODM (ZIP)'; }
};

/* ---------------- Navegação ---------------- */
$('#toSettings').onclick = () => show('settings');
$('#toCoverage').onclick = () => { show('coverage'); fillStationSel(); activateTab(document.querySelector('.tab.active').dataset.tab); };
$$('.back').forEach((b) => (b.onclick = () => { if (st.stream) { show('cam'); layout(); updateCount(); } else { show('start'); loadSessions(st.session && st.session.id); } }));
function activateTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.tabpane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'map') renderMap();
  if (name === 'sphere') { fillStationSel(); setTimeout(drawSphere, 30); }
  if (name === 'list') renderGallery();
  if (name === 'gcp') renderGcpTable();
}
$$('.tab').forEach((t) => (t.onclick = () => activateTab(t.dataset.tab)));
window.addEventListener('resize', () => { if ($('#tab-sphere').classList.contains('active')) drawSphere(); });

/* ---------------- Ajustes (UI) ---------------- */
function bindRange(id, key, label, suffix) {
  const el = $('#' + id); el.value = cfg[key]; $('#' + label).textContent = cfg[key] + suffix;
  el.oninput = () => { cfg[key] = +el.value; $('#' + label).textContent = cfg[key] + suffix; saveCfg(); applyGhostShift(); updateGuide(); };
}
bindRange('overlap', 'overlap', 'ovVal', '%');
$('#gpsModeSel').innerHTML = Object.entries(GPS_MODES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
$('#gpsModeSel').value = cfg.gpsMode;
$('#gpsModeSel').onchange = (e) => { cfg.gpsMode = e.target.value; saveCfg(); };
bindRange('focal', 'focal', 'focalVal', ' mm');
$('#focal').addEventListener('input', updateLensUI);
bindRange('quality', 'quality', 'qVal', '');
for (const [id, key] of [['gridChk', 'grid'], ['hiresChk', 'hires'], ['beepChk', 'vibrate']]) {
  const el = $('#' + id); el.checked = cfg[key]; el.onchange = () => { cfg[key] = el.checked; saveCfg(); layout(); };
}

/* ---------------- Tela ligada ---------------- */
async function keepAwake() { try { if ('wakeLock' in navigator) st.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {} }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && st.session) {
    keepAwake();
    if (!st.track || st.track.readyState === 'ended') startCamera().catch(() => {});
  }
});

/* ---------------- Início ---------------- */
$('#startBtn').onclick = async () => {
  $('#startErr').textContent = '';
  try {
    await startSensors();             // precisa do toque do usuário no iPhone
    await openSession($('#sessionSelect').value);
    show('cam');
    await startCamera();
    startGeo(); keepAwake(); updateGuide(); applyGhostShift();
    if (navigator.storage?.persist) navigator.storage.persist();
    layout();
  } catch (e) {
    show('start');
    $('#startErr').textContent = e.name === 'NotAllowedError' ? 'Permissão da câmera negada. Libere nas configurações do navegador para este site.' : 'Não foi possível abrir a câmera: ' + e.message;
  }
};

document.querySelectorAll('.app-version').forEach((e) => (e.textContent = 'Topofoto v' + APP_VERSION));
detectModel().then(updateLensUI);
loadSessions().catch((e) => ($('#startErr').textContent = 'Erro no armazenamento local: ' + e.message));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
