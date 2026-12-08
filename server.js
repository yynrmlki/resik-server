/* RESIK server — satu server untuk semua akun & perangkat.
 * Tanpa dependency (hanya Node.js >= 18). Jalankan: node server.js
 *
 *  - Autentikasi akun (password di-hash scrypt, token bertanda tangan HMAC)
 *  - Data bersama: bins, tasks, reports, notifications, schedules
 *  - Realtime ke semua perangkat lewat Server-Sent Events (SSE)
 *  - Lokasi GPS petugas (hanya terlihat oleh Dinas)
 *  - Hasil scan kamera (webcam) dibagikan ke semua dashboard
 *  - Penyimpanan ke data/db.json (atomic write)
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKEN_TTL = 1000 * 60 * 60 * 24 * 7; // 7 hari
const LOC_TTL = 1000 * 120; // lokasi petugas kedaluwarsa 2 menit
const MAX_BODY = 2 * 1024 * 1024;

/* ---------- Database sederhana (JSON) ---------- */
const COLLS = ['bins', 'tasks', 'reports', 'notifications', 'schedules'];
const PREPEND = new Set(['tasks', 'reports', 'notifications']); // item baru di depan (sama seperti di klien)

const seedBins = [
  { id: 'PAS-001', name: 'Smart Bin Prototipe', type: 'Tong tunggal', volume: 0, weight: 0, online: false, lat: -7.6452, lng: 112.9065, updated: 'Menunggu data ESP32' }
];
const seedSchedules = [
  { id: 'SCH-1', day: 'Senin', time: '07.00–10.00', area: 'Kecamatan Panggungrejo' },
  { id: 'SCH-2', day: 'Rabu', time: '07.00–10.00', area: 'Kecamatan Purworejo' },
  { id: 'SCH-3', day: 'Jumat', time: '07.00–10.00', area: 'Kecamatan Bugul Kidul' }
];

function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function mkUser(id, email, name, role, pw) {
  return { id, email, name, role, photo: '', ...hashPw(pw), created: Date.now() };
}

let db;
function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    db = null;
  }
  if (db && !db.devices) db.devices = {};
  if (!db) {
    db = {
      secret: crypto.randomBytes(32).toString('hex'),
      users: [
        mkUser('u-dinas', 'dinas@pasca.local', 'Admin Dinas', 'dinas', 'Dinas#2026'),
        mkUser('p1', 'petugas@pasca.local', 'Budi Santoso', 'petugas', 'Petugas#2026'),
        mkUser('p2', 'sri@pasca.local', 'Sri Wahyuni', 'petugas', 'Petugas#2026'),
        mkUser('p3', 'dedi@pasca.local', 'Dedi Kurniawan', 'petugas', 'Petugas#2026'),
        mkUser('u-warga', 'warga@pasca.local', 'Siti Aminah', 'warga', 'Warga#2026')
      ],
      devices: {},
      store: { seeded: false, bins: [], tasks: [], reports: [], notifications: [], schedules: seedSchedules },
      scan: { total: 0, organik: 0, anorganik: 0, persenOrganik: 0, persenAnorganik: 0 }
    };
    saveNow();
  }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}
function saveNow() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });

/* ---------- Auth ---------- */
const b64u = (b) => Buffer.from(b).toString('base64url');
function signToken(user) {
  const body = b64u(JSON.stringify({ id: user.id, exp: Date.now() + TOKEN_TTL }));
  const sig = crypto.createHmac('sha256', db.secret).update(body).digest('base64url');
  return body + '.' + sig;
}
function verifyToken(tok) {
  if (!tok || typeof tok !== 'string') return null;
  const [body, sig] = tok.split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', db.secret).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!p.exp || p.exp < Date.now()) return null;
    return db.users.find((u) => u.id === p.id) || null;
  } catch (e) {
    return null;
  }
}
function checkPw(user, pw) {
  const h = crypto.scryptSync(String(pw), user.salt, 64);
  const g = Buffer.from(user.hash, 'hex');
  return h.length === g.length && crypto.timingSafeEqual(h, g);
}
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, photo: u.photo || '' });
const authUser = (req, url) => {
  const h = req.headers.authorization || '';
  return verifyToken(h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token'));
};

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const lastIngest = new Map();
const OFFLINE_MS = +process.env.OFFLINE_MS || 90000; // tanpa data selama ini = offline
const attempts = new Map(); // pembatas percobaan login per IP
function tooMany(ip, max = 10) {
  const now = Date.now();
  const a = (attempts.get(ip) || []).filter((t) => now - t < 5 * 60 * 1000);
  attempts.set(ip, a);
  return a.length >= max;
}
const noteAttempt = (ip) => attempts.set(ip, [...(attempts.get(ip) || []), Date.now()]);

/* ---------- Rute jalan (proxy ke OSRM, dipanggil dari server supaya tidak kena CORS di browser) ---------- */
const routeCache = new Map(); // "lat1,lng1,lat2,lng2" -> {t,data}
const ROUTE_CACHE_MS = 5 * 60 * 1000;
async function fetchOsrmRoute(lat1, lng1, lat2, lng2) {
  const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${lng1},${lat1};${lng2},${lat2}?overview=full&geometries=geojson`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(osrmUrl, { signal: ctrl.signal, headers: { 'User-Agent': 'RESIK-SmartWasteManagement/1.0 (+https://github.com/yynrmlki/resik-server)' } });
    if (!r.ok) return null;
    const j = await r.json();
    if (j.code !== 'Ok' || !j.routes || !j.routes[0]) return null;
    const rt = j.routes[0];
    return { coords: rt.geometry.coordinates.map((c) => [c[1], c[0]]), distanceM: rt.distance, durationS: rt.duration };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Realtime (SSE) ---------- */
const clients = new Set(); // {res, user, cid}
function broadcast(event, data, { except, only } = {}) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (except && c.cid === except) continue;
    if (only && !only(c.user)) continue;
    try { c.res.write(msg); } catch (e) { /* koneksi putus, dibersihkan di 'close' */ }
  }
}
setInterval(() => { for (const c of clients) try { c.res.write(': ping\n\n'); } catch (e) {} }, 25000);

/* ---------- Lokasi petugas (memori saja) ---------- */
const locations = new Map(); // userId -> {id,name,lat,lng,acc,ts}
const freshLocations = () => {
  const now = Date.now();
  for (const [k, v] of locations) if (now - v.ts > LOC_TTL) locations.delete(k);
  return [...locations.values()];
};
setInterval(() => {
  const before = locations.size;
  freshLocations();
  if (locations.size !== before) broadcast('loc', { list: freshLocations() }, { only: (u) => u.role === 'dinas' });
}, 15000);

/* ---------- Izin sinkronisasi per peran ---------- */
function canWrite(user, coll, op, item) {
  if (user.role === 'dinas') return true;
  if (user.role === 'petugas') {
    if (coll === 'tasks') return op === 'upsert' && item && item.assignee === user.name;
    if (coll === 'reports') { // petugas hanya boleh ubah laporan yang ditugaskan kepadanya (mis. status), bukan menugaskan diri sendiri / orang lain
      if (op !== 'upsert' || !item) return false;
      const old = db.store.reports.find((r) => r.id === item.id);
      if (!old) return false; // petugas tidak boleh membuat laporan baru
      return old.assignee === user.name && item.assignee === old.assignee && item.reporter === old.reporter;
    }
    if (coll === 'bins') return op === 'upsert';
    if (coll === 'notifications') return true;
    return false;
  }
  if (user.role === 'warga') {
    if (coll === 'reports') {
      if (op !== 'upsert' || !item) return false;
      if (item.reporter !== user.name) return false;
      const old = db.store.reports.find((r) => r.id === item.id);
      return !old || old.reporter === user.name; // warga tidak boleh menimpa laporan orang lain
    }
    return coll === 'notifications';
  }
  return false;
}
const validItem = (it) => it && typeof it === 'object' && !Array.isArray(it) && typeof it.id === 'string' && it.id.length > 0 && it.id.length <= 64;

function applyPatch(coll, upsert, remove) {
  const arr = db.store[coll];
  for (const it of upsert) {
    const i = arr.findIndex((x) => x.id === it.id);
    if (i >= 0) arr[i] = it;
    else if (PREPEND.has(coll)) arr.unshift(it);
    else arr.push(it);
  }
  if (remove.length) {
    db.store[coll] = arr.filter((x) => !remove.includes(x.id));
    if (coll === 'bins') remove.forEach((id) => delete db.devices[id]);
  }
}

/* ---------- Helper HTTP ---------- */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Payload terlalu besar'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
      catch (e) { reject(Object.assign(new Error('JSON tidak valid'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}
const petugasList = () => db.users.filter((u) => u.role === 'petugas').map((u) => ({ id: u.id, name: u.name, email: u.email }));
const accountList = () => db.users.filter((u) => u.role !== 'petugas').map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role }));
const emailOk = (e) => typeof e === 'string' && /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 80;
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 40);

function renamePetugasInTasks(oldName, newName) {
  if (oldName === newName) return;
  const changed = [];
  db.store.tasks.forEach((t) => { if (t.assignee === oldName) { t.assignee = newName; changed.push(t); } });
  if (changed.length) broadcast('patch', { from: null, coll: 'tasks', upsert: changed, remove: [] });
}
function broadcastPeople() {
  broadcast('people', { petugas: petugasList() });
  broadcast('accounts', { accounts: accountList() }, { only: (u) => u.role === 'dinas' });
}

/* ---------- API ---------- */
async function api(req, res, url) {
  const route = req.method + ' ' + url.pathname;
  const ip = req.socket.remoteAddress;

  if (route === 'POST /api/login') {
    if (tooMany(ip)) return send(res, 429, { error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
    const b = await readBody(req);
    const u = db.users.find((x) => x.email === String(b.email || '').trim().toLowerCase());
    if (!u || !checkPw(u, b.password || '')) { noteAttempt(ip); return send(res, 401, { error: 'Email atau password tidak sesuai.' }); }
    return send(res, 200, { token: signToken(u), user: publicUser(u) });
  }

  if (route === 'POST /api/register') { // pendaftaran akun warga
    if (tooMany(ip)) return send(res, 429, { error: 'Terlalu banyak percobaan. Coba lagi nanti.' });
    noteAttempt(ip);
    const b = await readBody(req);
    const email = String(b.email || '').trim().toLowerCase(), name = cleanName(b.name), pw = String(b.password || '');
    if (!name) return send(res, 400, { error: 'Nama wajib diisi.' });
    if (!emailOk(email)) return send(res, 400, { error: 'Format email tidak valid.' });
    if (pw.length < 8) return send(res, 400, { error: 'Password minimal 8 karakter.' });
    if (db.users.some((x) => x.email === email)) return send(res, 409, { error: 'Email sudah terdaftar.' });
    const u = mkUser('w-' + crypto.randomBytes(5).toString('hex'), email, name, 'warga', pw);
    db.users.push(u); save();
    broadcast('accounts', { accounts: accountList() }, { only: (x) => x.role === 'dinas' });
    return send(res, 201, { token: signToken(u), user: publicUser(u) });
  }

  if (route === 'POST /api/device/ingest') { // ESP32 mengirim data langsung (tanpa login akun, pakai kunci perangkat)
    if (tooMany(ip, 60)) return send(res, 429, { error: 'Terlalu banyak percobaan dengan kunci salah.' });
    const key = String(req.headers['x-device-key'] || '');
    const hash = sha(key);
    const binId = key && Object.keys(db.devices).find((id) => db.devices[id].hash === hash);
    if (!binId) { noteAttempt(ip); return send(res, 401, { error: 'Kunci perangkat tidak valid.' }); }
    const now = Date.now();
    if (now - (lastIngest.get(binId) || 0) < 800) return send(res, 429, { error: 'Terlalu sering. Kirim maksimal 1x per detik.' });
    lastIngest.set(binId, now);
    const bin = db.store.bins.find((x) => x.id === binId);
    if (!bin) return send(res, 404, { error: 'Smart Bin belum terdaftar di server.' });
    const b = await readBody(req);
    const clamp = (v) => Math.max(0, Math.min(100, Math.round(v)));
    const hgt = Math.max(10, +bin.fillHeight || 60);
    const before = JSON.stringify([bin.volume, bin.weight, bin.lat, bin.lng, bin.online]);
    if (b.volume != null && isFinite(+b.volume)) bin.volume = clamp(+b.volume);
    else if (b.distance != null && isFinite(+b.distance) && +b.distance >= 0) bin.volume = clamp((1 - +b.distance / hgt) * 100);
    if (b.weight != null && isFinite(+b.weight) && +b.weight >= 0) bin.weight = +(+b.weight).toFixed(1);
    if (b.lat != null && b.lng != null && Math.abs(+b.lat) <= 90 && Math.abs(+b.lng) <= 180 && isFinite(+b.lat) && isFinite(+b.lng)) { bin.lat = +b.lat; bin.lng = +b.lng; }
    const wasFresh = bin.online && bin.updated === 'Baru saja';
    bin.online = true; bin.seen = now; bin.updated = 'Baru saja';
    db.devices[binId].lastSeen = now;
    save();
    if (!wasFresh || before !== JSON.stringify([bin.volume, bin.weight, bin.lat, bin.lng, bin.online])) {
      broadcast('patch', { from: null, coll: 'bins', upsert: [bin], remove: [] });
    }
    return send(res, 200, { ok: true, volume: bin.volume, serverTime: now });
  }

  const user = authUser(req, url);
  if (!user) return send(res, 401, { error: 'Sesi berakhir. Silakan masuk lagi.' });

  if (route === 'GET /api/state') {
    return send(res, 200, {
      user: publicUser(user),
      store: db.store,
      petugas: petugasList(),
      accounts: user.role === 'dinas' ? accountList() : [],
      scan: db.scan,
      locations: user.role === 'dinas' ? freshLocations() : [],
      serverTime: Date.now()
    });
  }

  if (route === 'GET /api/route') { // rute jalan (petugas -> Smart Bin), di-proxy lewat server supaya tidak kena CORS
    const lat1 = +url.searchParams.get('lat1'), lng1 = +url.searchParams.get('lng1');
    const lat2 = +url.searchParams.get('lat2'), lng2 = +url.searchParams.get('lng2');
    const valid = [lat1, lng1, lat2, lng2].every(isFinite) && Math.abs(lat1) <= 90 && Math.abs(lat2) <= 90 && Math.abs(lng1) <= 180 && Math.abs(lng2) <= 180;
    if (!valid) return send(res, 400, { error: 'Koordinat tidak valid.' });
    const key = [lat1, lng1, lat2, lng2].map((v) => v.toFixed(4)).join(',');
    const now = Date.now();
    const cached = routeCache.get(key);
    if (cached && now - cached.t < ROUTE_CACHE_MS) return send(res, 200, cached.data);
    const data = await fetchOsrmRoute(lat1, lng1, lat2, lng2);
    if (!data) return send(res, 502, { error: 'Layanan rute sedang tidak tersedia, pakai garis lurus sementara.' });
    routeCache.set(key, { t: now, data });
    return send(res, 200, data);
  }

  if (route === 'GET /api/stream') { // SSE
    const cid = url.searchParams.get('cid') || '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const c = { res, user, cid };
    clients.add(c);
    res.write(`event: hello\ndata: ${JSON.stringify({ online: clients.size })}\n\n`);
    req.on('close', () => clients.delete(c));
    return;
  }

  if (req.method === 'POST' && /^\/api\/bins\/[^/]+\/key$/.test(url.pathname)) { // buat / ganti kunci perangkat ESP32
    if (user.role !== 'dinas') return send(res, 403, { error: 'Hanya Dinas.' });
    const id = decodeURIComponent(url.pathname.split('/')[3]);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return send(res, 400, { error: 'ID Smart Bin tidak valid.' });
    const key = 'rk_' + crypto.randomBytes(24).toString('base64url');
    db.devices[id] = { hash: sha(key), created: Date.now() };
    save();
    return send(res, 200, { id, key });
  }

  if (route === 'POST /api/seed') { // isi data awal sekali saja (klien mengirim bin yang sudah dimigrasi)
    if (!db.store.seeded) {
      const b = await readBody(req);
      const bins = (Array.isArray(b.bins) ? b.bins : seedBins).filter(validItem);
      db.store.bins = bins.length ? bins : seedBins;
      db.store.seeded = true; save();
      broadcast('patch', { from: null, coll: 'bins', upsert: db.store.bins, remove: [] });
    }
    return send(res, 200, { bins: db.store.bins });
  }

  if (route === 'POST /api/sync') {
    const b = await readBody(req);
    const { cid, coll } = b;
    if (!COLLS.includes(coll)) return send(res, 400, { error: 'Koleksi tidak dikenal.' });
    const upsert = (Array.isArray(b.upsert) ? b.upsert : []).slice(0, 500);
    const remove = (Array.isArray(b.remove) ? b.remove : []).filter((x) => typeof x === 'string').slice(0, 500);
    if (!upsert.every(validItem)) return send(res, 400, { error: 'Data tidak valid.' });
    if (!upsert.every((it) => canWrite(user, coll, 'upsert', it)) || (remove.length && !canWrite(user, coll, 'remove', null))) {
      return send(res, 403, { error: 'Anda tidak berwenang mengubah data ini.' });
    }
    if (coll === 'bins') { // jam browser bisa beda dengan server: 'seen' selalu distempel ulang oleh server
      upsert.forEach((it) => { const o = db.store.bins.find((x) => x.id === it.id); if (it.seen && (!o || o.seen !== it.seen)) it.seen = Date.now(); });
    }
    applyPatch(coll, upsert, remove); save();
    broadcast('patch', { from: cid || null, coll, upsert, remove }, { except: cid });
    return send(res, 200, { ok: true });
  }

  if (route === 'POST /api/location') {
    if (user.role !== 'petugas') return send(res, 403, { error: 'Hanya petugas.' });
    const b = await readBody(req);
    const lat = +b.lat, lng = +b.lng;
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return send(res, 400, { error: 'Koordinat tidak valid.' });
    locations.set(user.id, { id: user.id, name: user.name, lat, lng, acc: Math.round(+b.acc || 0), ts: Date.now() });
    broadcast('loc', { list: freshLocations() }, { only: (u) => u.role === 'dinas' });
    return send(res, 200, { ok: true });
  }
  if (route === 'DELETE /api/location') {
    if (locations.delete(user.id)) broadcast('loc', { list: freshLocations() }, { only: (u) => u.role === 'dinas' });
    return send(res, 200, { ok: true });
  }

  if (route === 'POST /api/scan') { // dari halaman webcam (dinas / petugas)
    if (user.role === 'warga') return send(res, 403, { error: 'Tidak berwenang.' });
    const b = await readBody(req);
    const n = (v) => Math.max(0, Math.min(1e9, Math.floor(+v || 0)));
    const organik = n(b.organik), anorganik = n(b.anorganik), total = organik + anorganik;
    db.scan = {
      source: 'RESIK webcam', total, organik, anorganik,
      persenOrganik: total ? +(organik / total * 100).toFixed(1) : 0,
      persenAnorganik: total ? +(anorganik / total * 100).toFixed(1) : 0,
      classes: b.classes && typeof b.classes === 'object' ? b.classes : {},
      updatedAt: new Date().toISOString()
    };
    save(); broadcast('scan', db.scan);
    return send(res, 200, { ok: true });
  }

  if (route === 'PUT /api/profile') {
    const b = await readBody(req);
    const name = cleanName(b.name);
    if (!name) return send(res, 400, { error: 'Nama tidak boleh kosong.' });
    if (typeof b.photo === 'string' && b.photo.length > 600000) return send(res, 413, { error: 'Foto terlalu besar.' });
    if (user.role === 'petugas' && db.users.some((x) => x.id !== user.id && x.role === 'petugas' && x.name.toLowerCase() === name.toLowerCase())) {
      return send(res, 409, { error: 'Nama petugas sudah dipakai.' });
    }
    const old = user.name;
    user.name = name;
    if (typeof b.photo === 'string') user.photo = b.photo;
    if (user.role === 'petugas') renamePetugasInTasks(old, name);
    save(); broadcastPeople();
    return send(res, 200, { user: publicUser(user) });
  }

  if (route === 'POST /api/password') {
    const b = await readBody(req);
    if (!checkPw(user, b.current || '')) return send(res, 400, { error: 'Password saat ini salah.' });
    if (String(b.password || '').length < 8) return send(res, 400, { error: 'Password baru minimal 8 karakter.' });
    Object.assign(user, hashPw(String(b.password)));
    save();
    return send(res, 200, { ok: true });
  }

  /* --- manajemen petugas (khusus Dinas) --- */
  if (url.pathname.startsWith('/api/petugas')) {
    if (user.role !== 'dinas') return send(res, 403, { error: 'Hanya Dinas.' });
    const id = url.pathname.split('/')[3];
    if (req.method === 'POST' && !id) {
      const b = await readBody(req);
      const name = cleanName(b.name), email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
      if (!name) return send(res, 400, { error: 'Nama petugas tidak boleh kosong.' });
      if (!emailOk(email)) return send(res, 400, { error: 'Email akun wajib diisi dengan format benar.' });
      if (pw.length < 8) return send(res, 400, { error: 'Password minimal 8 karakter.' });
      if (db.users.some((x) => x.role === 'petugas' && x.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'Nama petugas sudah dipakai.' });
      if (db.users.some((x) => x.email === email)) return send(res, 409, { error: 'Email sudah terdaftar.' });
      db.users.push(mkUser('p' + Date.now().toString(36), email, name, 'petugas', pw));
      save(); broadcastPeople();
      return send(res, 201, { petugas: petugasList() });
    }
    const t = db.users.find((x) => x.id === id && x.role === 'petugas');
    if (!t) return send(res, 404, { error: 'Petugas tidak ditemukan.' });
    if (req.method === 'PUT') {
      const b = await readBody(req);
      const name = cleanName(b.name), email = String(b.email || '').trim().toLowerCase();
      if (!name) return send(res, 400, { error: 'Nama petugas tidak boleh kosong.' });
      if (!emailOk(email)) return send(res, 400, { error: 'Format email tidak valid.' });
      if (db.users.some((x) => x.id !== t.id && x.role === 'petugas' && x.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'Nama petugas sudah dipakai.' });
      if (db.users.some((x) => x.id !== t.id && x.email === email)) return send(res, 409, { error: 'Email sudah dipakai akun lain.' });
      const old = t.name;
      t.name = name; t.email = email;
      if (b.password) { if (String(b.password).length < 8) return send(res, 400, { error: 'Password minimal 8 karakter.' }); Object.assign(t, hashPw(String(b.password))); }
      renamePetugasInTasks(old, name);
      save(); broadcastPeople();
      return send(res, 200, { petugas: petugasList() });
    }
    if (req.method === 'DELETE') {
      if (db.store.tasks.some((x) => x.assignee === t.name && x.status !== 'Selesai')) return send(res, 409, { error: 'Petugas masih punya tugas aktif. Ubah penugasannya dulu.' });
      db.users = db.users.filter((x) => x.id !== t.id);
      locations.delete(t.id);
      save(); broadcastPeople();
      return send(res, 200, { petugas: petugasList() });
    }
  }

  return send(res, 404, { error: 'Endpoint tidak ditemukan.' });
}

/* ---------- File statis ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.onnx': 'application/octet-stream', '.wasm': 'application/wasm' };
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Tidak ditemukan'); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(file).pipe(res);
  });
}

loadDb();
const ageText = (dt) => (dt < 30000 ? 'Baru saja' : Math.max(1, Math.round(dt / 60000)) + ' menit lalu');
setInterval(() => { // tandai Smart Bin offline bila ESP32 berhenti mengirim data
  const now = Date.now(), changed = [];
  for (const b of db.store.bins) {
    if (!b.seen) continue;
    const dt = now - b.seen, online = dt < OFFLINE_MS, text = ageText(dt);
    if (b.online !== online || b.updated !== text) { b.online = online; b.updated = text; changed.push(b); }
  }
  if (changed.length) { save(); broadcast('patch', { from: null, coll: 'bins', upsert: changed, remove: [] }); }
}, +process.env.WATCHDOG_MS || 10000);
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
    else { res.writeHead(405); res.end(); }
  } catch (e) {
    if (!res.headersSent) send(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.code ? e.message : 'Kesalahan server.' });
    if (!e.code) console.error(e);
  }
}).listen(PORT, HOST, () => {
  console.log(`\nRESIK server berjalan di port ${PORT}`);
  console.log(`  Lokal   : http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log(`  Jaringan: http://${i.address}:${PORT}   (buka dari HP/laptop lain di Wi-Fi yang sama)`);
  console.log(`  Data    : ${DB_FILE}\n`);
});
