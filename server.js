'use strict';
// Luxur.win backend: virtual coins only. Zero dependencies (Node 18+).
// Every draw is made by the server with crypto.randomInt. Nobody, admins included, can pick results.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const ROUND = +process.env.ROUND_SECONDS || 30;      // seconds per round
const LOCK = +process.env.LOCK_SECONDS || 5;         // betting closes this many seconds before the draw
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex'); // set SECRET so logins survive restarts
const ADMIN_KEY = process.env.ADMIN_KEY || '';       // empty = admin disabled
const ORIGIN = process.env.ALLOWED_ORIGIN || '*';    // set to your site URL in production
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const START_COINS = 1000, STAKES = [10, 50, 100, 500];

let db = { users: {}, bets: [], results: [], round: null, announcement: '', seq: 0, codes: {}, requests: [], aviHist: [], aviMine: [], aviOpen: {}, aviSeq: 0 };
// Storage: if UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set, everything is saved permanently in Upstash (free tier).
// Otherwise it falls back to a local file, which on Render's free plan is wiped on restart.
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, KEY = 'luxur:db';
const USE_UP = !!(UP_URL && UP_TOKEN);
const SAVE_MS = +process.env.SAVE_MS || (USE_UP ? 15000 : 2000); // 15 s keeps us far below Upstash's free 500K commands/month
const upstash = async cmd => {
  const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (!r.ok || j.error) throw new Error(j.error || 'Upstash HTTP ' + r.status); return j.result;
};
async function loadDb() {
  if (USE_UP) { const raw = await upstash(['GET', KEY]); if (raw) db = { ...db, ...JSON.parse(raw) }; }
  else { try { db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) {} }
}
let dirty = false, saving = false, ready = false; const save = () => { dirty = true; };
async function flush() {
  if (!dirty || saving) return; dirty = false; saving = true;
  try {
    const data = JSON.stringify(db);
    if (USE_UP) await upstash(['SET', KEY, data]); else { const t = FILE + '.tmp'; fs.writeFileSync(t, data); fs.renameSync(t, FILE); }
  } catch (e) { dirty = true; console.error('Save failed:', e.message); }
  saving = false;
}
setInterval(() => { if (ready) flush(); }, SAVE_MS);
async function shutdown() { for (let i = 0; i < 50 && saving; i++) await new Promise(r => setTimeout(r, 100)); if (ready) await flush(); process.exit(0); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

/* ---------- rounds ---------- */
const now = () => Date.now();
const startRound = n => { db.round = { n, endsAt: now() + ROUND * 1000 }; save(); };
function draw() {
  const r = db.round.n, num = crypto.randomInt(0, 10);
  db.results.unshift({ r, n: num, t: now() }); db.results = db.results.slice(0, 200);
  for (const b of db.bets) {
    if (b.r !== r || b.done) continue;
    b.done = true;
    const hit = b.kind === 'num' ? b.pick === num : b.kind === 'S' ? num <= 4 : num >= 5;
    b.win = hit ? Math.floor(b.stake * (b.kind === 'num' ? 8.5 : 2)) : 0;
    if (b.win && db.users[b.uid]) db.users[b.uid].coins += b.win;
  }
  db.bets = db.bets.slice(-2000);
  startRound(r + 1);
}
setInterval(() => {
  if (!ready) return;
  if (!db.round) startRound((db.results[0] ? db.results[0].r : 0) + 1);
  else if (now() >= db.round.endsAt) draw();
}, 500);

/* ---------- Aviator (crash game, virtual coins) ---------- */
// The crash point is drawn with crypto.randomInt at the start of every flight and is never sent to anyone until the flight is over.
// Same odds as a classic crash game: P(crash point >= x) = 0.97 / x. No admin or API route can read or change it.
const AVI_BET = (+process.env.AVIATOR_BET_SECONDS || 8) * 1000, AVI_RATE = +process.env.AVIATOR_RATE || 0.00009, AVI_PAUSE = 3500;
const avi = { r: 0, phase: 'bet', betEnds: 0, flyStart: 0, crashUntil: 0, cp: 1, tCrash: 0, bets: new Map() };
const aviMult = t => Math.floor(Math.exp(AVI_RATE * t) * 100) / 100;
const aviCrashPoint = () => Math.min(1000, Math.max(1, Math.floor(97 / (1 - crypto.randomInt(0, 1e9) / 1e9)) / 100));
function aviNew() {
  db.aviSeq = (db.aviSeq || 0) + 1; avi.r = db.aviSeq; avi.phase = 'bet'; avi.betEnds = now() + AVI_BET;
  avi.cp = aviCrashPoint(); avi.tCrash = Math.log(avi.cp) / AVI_RATE;
  // commit-reveal: this hash locks in the crash point BEFORE the flight; the salt is revealed after it, so anyone can verify
  avi.salt = crypto.randomBytes(16).toString('hex'); avi.commit = crypto.createHash('sha256').update(avi.cp.toFixed(2) + ':' + avi.salt).digest('hex'); avi.bets.clear(); save();
}
function aviCash(uid, b, mult) {
  b.cash = mult; b.win = Math.floor(b.stake * mult); if (db.users[uid]) db.users[uid].coins += b.win; delete db.aviOpen[uid]; save();
}
function aviCrash(t) {
  avi.phase = 'crash'; avi.crashUntil = t + AVI_PAUSE;
  db.aviHist.unshift({ r: avi.r, cp: avi.cp, salt: avi.salt, commit: avi.commit }); db.aviHist = db.aviHist.slice(0, 50);
  for (const [uid, b] of avi.bets) { db.aviMine.push({ uid, r: avi.r, stake: b.stake, cash: b.cash || null, win: b.win || 0, cp: avi.cp }); delete db.aviOpen[uid]; }
  db.aviMine = db.aviMine.slice(-1500); save();
}
setInterval(() => {
  if (!ready) return; const t = now();
  if (!avi.betEnds) return aviNew();
  if (avi.phase === 'bet' && t >= avi.betEnds) { avi.phase = 'fly'; avi.flyStart = t; }
  if (avi.phase === 'fly') {
    const el = t - avi.flyStart;
    for (const [uid, b] of avi.bets) if (!b.cash && b.auto && b.auto <= aviMult(el) && b.auto <= avi.cp) aviCash(uid, b, b.auto); // auto cash-out at its exact target
    if (el >= avi.tCrash) aviCrash(t);
  }
  if (avi.phase === 'crash' && t >= avi.crashUntil) aviNew();
}, 100);

/* ---------- auth ---------- */
const hmac = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
const sign = uid => { const p = uid + '.' + (now() + 30 * 864e5); return Buffer.from(p).toString('base64url') + '.' + hmac(p); };
function verify(tok) {
  try {
    const [a, s] = String(tok).split('.'); const p = Buffer.from(a, 'base64url').toString();
    if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(hmac(p)))) return null;
    const i = p.lastIndexOf('.'); if (+p.slice(i + 1) < now()) return null;
    const uid = p.slice(0, i); return db.users[uid] ? uid : null;
  } catch (e) { return null; }
}
const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => ({ salt, h: crypto.scryptSync(pw, salt, 32).toString('hex') });
const normId = s => { s = String(s || '').trim().toLowerCase(); return /^[6-9]\d{9}$/.test(s) || /^\S+@\S+\.\S+$/.test(s) ? s : null; };
const hits = new Map();
const limited = ip => { const t = now(), h = hits.get(ip) || { c: 0, r: t + 60000 }; if (t > h.r) { h.c = 0; h.r = t + 60000; } h.c++; hits.set(ip, h); return h.c > 20; };

/* ---------- http helpers ---------- */
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'content-type,authorization,x-admin-key', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(r => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e4) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch (e) { r({}); } }); });
const isAdmin = req => { const k = String(req.headers['x-admin-key'] || ''); return !!ADMIN_KEY && k.length === ADMIN_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY)); };
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };

const PUB = path.join(__dirname, 'public'), ROOT_OK = ['index.html', 'admin.html'];
function findStatic(p) { // looks in public/, and falls back to ONLY index.html / admin.html next to server.js
  let name; try { name = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, ''); } catch (e) { return null; }
  const a = path.normalize(path.join(PUB, name));
  if (a.startsWith(PUB + path.sep) && fs.existsSync(a) && fs.statSync(a).isFile()) return a;
  if (ROOT_OK.includes(name)) { const b = path.join(__dirname, name); if (fs.existsSync(b)) return b; }
  return null;
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), route = req.method + ' ' + url.pathname, ip = req.socket.remoteAddress;
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (!url.pathname.startsWith('/api/')) { // static files: your website (index.html) and admin.html
    const f = findStatic(url.pathname);
    if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found. index.html and admin.html must be inside the "public" folder (or next to server.js) in your GitHub repository.'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); return fs.createReadStream(f).pipe(res);
  }
  const b = req.method === 'POST' ? await readBody(req) : {};
  const uid = verify((req.headers.authorization || '').replace('Bearer ', ''));

  if (route === 'POST /api/register' || route === 'POST /api/login') {
    if (limited(ip)) return send(res, 429, { error: 'Too many tries. Wait a minute.' });
    const id = normId(b.id), pw = String(b.password || '');
    if (!id) return send(res, 400, { error: 'Enter a valid 10-digit mobile number or email.' });
    if (pw.length < 6) return send(res, 400, { error: 'Password needs at least 6 characters.' });
    if (route.endsWith('register')) {
      if (db.users[id]) return send(res, 409, { error: 'That account already exists. Log in instead.' });
      db.users[id] = { ...hashPw(pw), coins: START_COINS, created: now() }; save();
    } else {
      const u = db.users[id];
      if (!u || hashPw(pw, u.salt).h !== u.h) return send(res, 401, { error: 'That doesn\u2019t match. Double-check and try again.' });
    }
    return send(res, 200, { token: sign(id), id, coins: db.users[id].coins });
  }
  if (route === 'GET /api/state') return send(res, 200, { round: db.round && db.round.n, endsAt: db.round && db.round.endsAt, serverTime: now(), lockSeconds: LOCK, roundSeconds: ROUND, results: db.results.slice(0, 20), announcement: db.announcement });

  if (route.startsWith('GET /api/admin/') || route.startsWith('POST /api/admin/')) {
    if (!isAdmin(req)) return send(res, 403, { error: 'Admin key required.' });
    if (route === 'GET /api/admin/stats') return send(res, 200, { users: Object.keys(db.users).length, coinsInPlay: Object.values(db.users).reduce((a, u) => a + u.coins, 0), roundsDrawn: db.results.length, round: db.round, betsStored: db.bets.length, storage: USE_UP ? 'permanent (Upstash)' : 'temporary (local file)', pendingRequests: db.requests.filter(x => x.status === 'pending').length, announcement: db.announcement });
    if (route === 'GET /api/admin/users') return send(res, 200, Object.entries(db.users).map(([id, u]) => ({ id, coins: u.coins, created: u.created })).sort((a, z) => z.coins - a.coins));
    if (route === 'GET /api/admin/live') { // aggregate bets for the open round. The result is NOT known until the draw.
      const r = db.round.n, cur = db.bets.filter(x => x.r === r && !x.done), by = {}; let total = 0;
      cur.forEach(x => { const k = x.kind === 'num' ? 'No. ' + x.pick : x.kind === 'S' ? 'Small' : 'Big'; by[k] = by[k] || { bets: 0, coins: 0 }; by[k].bets++; by[k].coins += x.stake; total += x.stake; });
      return send(res, 200, { round: r, endsAt: db.round.endsAt, serverTime: now(), bets: cur.length, players: new Set(cur.map(x => x.uid)).size, coinsStaked: total, byPick: by });
    }
    if (route === 'POST /api/admin/codes') { // create reward codes (free virtual coins)
      const coins = Math.trunc(+b.coins), n = Math.min(50, Math.max(1, Math.trunc(+b.count) || 1)), A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', out = [];
      if (!(coins >= 1 && coins <= 100000)) return send(res, 400, { error: 'Coins must be between 1 and 100000.' });
      for (let i = 0; i < n; i++) { let c; do { c = Array.from(crypto.randomBytes(8), x => A[x % A.length]).join(''); } while (db.codes[c]); db.codes[c] = { coins, status: 'free', created: now(), note: String(b.note || '').slice(0, 40) }; out.push(c); }
      save(); return send(res, 200, { codes: out, coins });
    }
    if (route === 'GET /api/admin/codes') return send(res, 200, Object.entries(db.codes).map(([code, c]) => ({ code, ...c })).sort((a, z) => z.created - a.created).slice(0, 200));
    if (route === 'GET /api/admin/requests') return send(res, 200, db.requests.slice(-100).reverse());
    if (route === 'POST /api/admin/request') { // approve or decline a player's code request
      const r = db.requests.find(x => x.id === Math.trunc(+b.id)), c = r && db.codes[r.code];
      if (!r || r.status !== 'pending') return send(res, 400, { error: 'Request not found or already handled.' });
      if (b.action === 'approve') { r.status = 'approved'; if (c) c.status = 'used'; if (db.users[r.uid]) db.users[r.uid].coins += r.coins; }
      else if (b.action === 'decline') { r.status = 'declined'; if (c) c.status = 'free'; }
      else return send(res, 400, { error: 'Action must be approve or decline.' });
      r.handled = now(); save(); return send(res, 200, { ok: true });
    }
    if (route === 'GET /api/admin/rounds') return send(res, 200, db.results.slice(0, 50));
    if (route === 'POST /api/admin/announce') { db.announcement = String(b.text || '').slice(0, 200); save(); return send(res, 200, { ok: true }); }
    if (route === 'POST /api/admin/grant') { // virtual coins only
      const u = db.users[normId(b.id)], amt = Math.trunc(+b.amount);
      if (!u || !amt || Math.abs(amt) > 100000) return send(res, 400, { error: 'Need a valid player id and an amount up to 100000.' });
      u.coins = Math.max(0, u.coins + amt); save(); return send(res, 200, { coins: u.coins });
    }
    return send(res, 404, { error: 'Unknown admin route.' }); // note: there is intentionally no route to set a result
  }

  if (!uid) return send(res, 401, { error: 'Please log in.' });
  const u = db.users[uid];
  if (route === 'GET /api/me') return send(res, 200, { id: uid, coins: u.coins });
  if (route === 'POST /api/topup') { if (u.coins >= 10) return send(res, 400, { error: 'You still have coins left.' }); u.coins = START_COINS; save(); return send(res, 200, { coins: u.coins }); }
  if (route === 'GET /api/my-bets') return send(res, 200, db.bets.filter(x => x.uid === uid).slice(-20).reverse().map(({ r, kind, pick, stake, done, win }) => ({ r, kind, pick, stake, done, win })));
  if (route === 'POST /api/bet') {
    const kind = b.kind, stake = Math.trunc(+b.stake), pick = kind === 'num' ? Math.trunc(+b.pick) : null;
    if (!['num', 'S', 'B'].includes(kind) || (kind === 'num' && !(pick >= 0 && pick <= 9))) return send(res, 400, { error: 'Pick a number, Big or Small.' });
    if (!STAKES.includes(stake)) return send(res, 400, { error: 'Choose a stake of ' + STAKES.join(', ') + '.' });
    if (now() > db.round.endsAt - LOCK * 1000) return send(res, 409, { error: 'Betting\u2019s closed. Jump in on the next round!' });
    if (u.coins < stake) return send(res, 400, { error: 'Not enough coins for that stake.' });
    u.coins -= stake; db.bets.push({ id: ++db.seq, uid, r: db.round.n, kind, pick, stake, t: now(), done: false }); save();
    return send(res, 200, { coins: u.coins, round: db.round.n });
  }
  if (route === 'GET /api/aviator/state') {
    const mb = avi.bets.get(uid);
    return send(res, 200, { serverTime: now(), round: avi.r, phase: avi.phase, betEnds: avi.betEnds, flyStart: avi.flyStart, rate: AVI_RATE, crashAt: avi.phase === 'crash' ? avi.cp : null, commit: avi.commit, salt: avi.phase === 'crash' ? avi.salt : null, players: avi.bets.size, history: db.aviHist.slice(0, 20), myBet: mb ? { stake: mb.stake, auto: mb.auto, cash: mb.cash || null, win: mb.win || 0 } : null });
  }
  if (route === 'GET /api/aviator/mine') return send(res, 200, db.aviMine.filter(x => x.uid === uid).slice(-20).reverse().map(({ r, stake, cash, win, cp }) => ({ r, stake, cash, win, cp })));
  if (route === 'POST /api/aviator/bet') {
    const stake = Math.trunc(+b.stake), a = +b.auto, auto = a >= 1.1 ? Math.min(1000, Math.floor(a * 100) / 100) : 0;
    if (avi.phase !== 'bet' || now() >= avi.betEnds) return send(res, 409, { error: 'Betting for this flight is closed. Bet on the next one!' });
    if (avi.bets.has(uid)) return send(res, 409, { error: 'You already have a bet in this flight.' });
    if (!(stake >= 1 && stake <= 1000)) return send(res, 400, { error: 'Stake must be between 1 and 1000.' });
    if (u.coins < stake) return send(res, 400, { error: 'Not enough coins for that stake.' });
    u.coins -= stake; avi.bets.set(uid, { stake, auto, cash: 0, win: 0 }); db.aviOpen[uid] = stake; save();
    return send(res, 200, { coins: u.coins, round: avi.r });
  }
  if (route === 'POST /api/aviator/cashout') {
    const mb = avi.bets.get(uid);
    if (!mb || mb.cash) return send(res, 400, { error: 'No open bet to cash out.' });
    const el = now() - avi.flyStart;
    if (avi.phase !== 'fly' || el >= avi.tCrash) return send(res, 409, { error: 'Too late, it already flew away!' });
    const m = Math.min(aviMult(el), avi.cp); aviCash(uid, mb, m);
    return send(res, 200, { mult: m, win: mb.win, coins: u.coins });
  }
  if (route === 'POST /api/redeem') { // player submits a reward code; the admin approves or declines
    if (limited(ip)) return send(res, 429, { error: 'Too many tries. Wait a minute.' });
    const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, ''), c = db.codes[code];
    if (db.requests.filter(x => x.uid === uid && x.status === 'pending').length >= 3) return send(res, 429, { error: 'You already have codes waiting for approval.' });
    if (!c || c.status !== 'free') return send(res, 400, { error: 'That code isn\u2019t valid or was already used.' });
    c.status = 'pending'; db.requests.push({ id: ++db.seq, uid, code, coins: c.coins, status: 'pending', t: now() }); save();
    return send(res, 200, { ok: true, coins: c.coins });
  }
  if (route === 'GET /api/my-requests') return send(res, 200, db.requests.filter(x => x.uid === uid).slice(-10).reverse().map(({ id, code, coins, status }) => ({ id, code, coins, status })));
  send(res, 404, { error: 'Not found.' });
});
(async () => {
  try { await loadDb(); } catch (e) { console.error('Could not load saved data, refusing to start so nothing gets overwritten:', e.message); process.exit(1); }
  for (const [u, stake] of Object.entries(db.aviOpen || {})) if (db.users[u]) db.users[u].coins += stake; // refund flights interrupted by a restart
  db.aviOpen = {}; save();
  ready = true;
  server.listen(PORT, () => console.log('Luxur backend on :' + PORT + ' | storage: ' + (USE_UP ? 'Upstash (permanent)' : 'local file (temporary on free hosting)') + (ADMIN_KEY ? '' : ' | ADMIN_KEY not set: admin disabled')));
})();
