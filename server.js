'use strict';
// Soft Skills Live — zero-dependency Node server.
// Persistence: SQLite (node:sqlite). Real-time: Server-Sent Events.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, tx } = require('./server/db');
const L = require('./server/logic');
const A = require('./server/actions');

const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'softskills.db');
const PUBLIC = path.join(__dirname, 'public');

const db = openDb(DB_FILE);

// ---- auth -------------------------------------------------------------------

function sessionByCode(code) {
  const s = db.prepare('SELECT id, code, host_hash, cohost_hash, cohost_name FROM sessions WHERE code = ?').get(String(code || '').toUpperCase());
  if (!s) throw new L.ApiError(404, 'We couldn’t find that session. Check the link with your host.');
  return s;
}

// Resolve a token to a role for this session. Unknown/missing tokens are public.
function resolveActor(s, token) {
  if (!token) return { role: 'public', label: 'public' };
  const h = A.hashToken(token);
  if (h === s.host_hash) return { role: 'host', label: 'host' };
  if (s.cohost_hash && h === s.cohost_hash) return { role: 'cohost', label: `co-host (${s.cohost_name || 'co-host'})` };
  const p = db.prepare('SELECT id, name FROM participants WHERE session_id = ? AND token_hash = ?').get(s.id, h);
  if (p) return { role: 'participant', pid: p.id, label: `participant: ${p.name}` };
  return { role: 'invalid', label: 'invalid' };
}

// ---- real-time (SSE) -------------------------------------------------------------

const clients = new Map(); // sessionId -> Set<client>

function onlineInfo(sessionId) {
  const ids = new Set();
  let cohost = false;
  let screens = 0;
  for (const c of clients.get(sessionId) || []) {
    if (c.actor.role === 'participant') ids.add(c.actor.pid);
    if (c.actor.role === 'cohost') cohost = true;
    if (c.actor.role === 'public') screens++;
  }
  return { ids, cohost, screens };
}

function viewFor(ctx, actor, online) {
  if (actor.role === 'host' || actor.role === 'cohost') return L.staffView(ctx, actor.role, online);
  if (actor.role === 'participant') {
    const me = ctx.pById.get(actor.pid);
    if (!me || me.availability === 'removed') return null;
    return L.participantView(ctx, actor.pid);
  }
  return L.publicView(ctx);
}

const pending = new Set();
function broadcast(sessionId) {
  if (pending.has(sessionId)) return;
  pending.add(sessionId);
  setImmediate(() => {
    pending.delete(sessionId);
    const set = clients.get(sessionId);
    if (!set || !set.size) return;
    let ctx;
    try { ctx = L.load(db, sessionId); } catch { return; }
    const online = onlineInfo(sessionId);
    const s = db.prepare('SELECT host_hash, cohost_hash FROM sessions WHERE id = ?').get(sessionId);
    for (const c of set) {
      // A revoked co-host link loses access immediately.
      if (c.actor.role === 'cohost' && c.tokenHash !== s.cohost_hash) { c.res.write('event: revoked\ndata: {}\n\n'); c.res.end(); continue; }
      if (c.actor.role === 'participant') {
        // Link replaced (re-entry link issued) or participant removed: this screen loses access.
        const p = ctx.pById.get(c.actor.pid);
        if (!p || p.token_hash !== c.tokenHash) {
          const why = p && p.availability === 'removed' ? 'removed' : 'replaced';
          c.res.write(`event: revoked\ndata: ${JSON.stringify({ why })}\n\n`);
          c.res.end();
          continue;
        }
      }
      const v = viewFor(ctx, c.actor, online);
      if (v) c.res.write(`event: state\ndata: ${JSON.stringify(v)}\n\n`);
    }
  });
}

setInterval(() => {
  for (const set of clients.values()) for (const c of set) c.res.write(`event: ping\ndata: ${Date.now()}\n\n`);
}, 15000).unref();

// ---- http helpers -----------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new L.ApiError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new L.ApiError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
  // Stops other websites from embedding the dashboards (clickjacking).
  'X-Frame-Options': 'SAMEORIGIN',
};

function serveFile(res, file) {
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC)) return send(res, 404, 'Not found');
  fs.readFile(full, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
    res.end(data);
  });
}

// Small in-memory rate limiter for unauthenticated create/join endpoints.
const hits = new Map();
function rateLimit(req, key, max, windowMs) {
  const ip = req.socket.remoteAddress || 'x';
  const k = `${key}:${ip}`;
  const t = Date.now();
  const arr = (hits.get(k) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  hits.set(k, arr);
  if (arr.length > max) throw new L.ApiError(429, 'Too many requests — please wait a moment.');
}

function limitKey(k, max, windowMs) {
  const t = Date.now();
  const arr = (hits.get(k) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  hits.set(k, arr);
  if (arr.length > max) throw new L.ApiError(429, 'Slow down a little — too many actions at once.');
}
setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] > 3600000) hits.delete(k); }, 600000).unref();

// Caps on live connections: per session, per access link, and for anonymous viewers per IP.
function streamAllowed(sessionId, client, ip) {
  const set = clients.get(sessionId) || new Set();
  if (set.size >= 1500) return false;
  let sameToken = 0;
  let sameIpPublic = 0;
  for (const c of set) {
    if (client.tokenHash && c.tokenHash === client.tokenHash) sameToken++;
    if (!client.tokenHash && !c.tokenHash && c.ip === ip) sameIpPublic++;
  }
  return client.tokenHash ? sameToken < 6 : sameIpPublic < 20;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s;
}

function exportCsv(ctx) {
  const scores = new Map(db.prepare('SELECT * FROM scores WHERE session_id = ?').all(ctx.s.id).map((r) => [r.participant_id, r]));
  const winners = db.prepare('SELECT participant_id, activity, name FROM winners WHERE session_id = ?').all(ctx.s.id);
  const acts = ['icebreaker', 'story', 'challenge', 'final'];
  const head = ['Name', 'Joined during', 'Availability', 'Nominator group', 'Volunteered (Icebreakers)', ...acts.map((a) => `Spoke: ${L.title(a)}`), ...acts.map((a) => `Skipped: ${L.title(a)}`), 'Times nominated', 'Nominations made', 'Total turns completed', 'Scores', 'Judge notes', 'Won'];
  const rows = [head];
  for (const p of ctx.everyone) {
    const t = ctx.turns.filter((x) => x.participant_id === p.id);
    const sc = scores.get(p.id);
    rows.push([
      p.name,
      L.title(p.joined_during),
      p.availability,
      p.grp || '',
      ctx.vols.some((v) => v.participant_id === p.id && v.status !== 'withdrawn') ? 'yes' : '',
      ...acts.map((a) => (t.some((x) => x.activity === a && x.status === 'done') ? 'yes' : '')),
      ...acts.map((a) => t.filter((x) => x.activity === a && x.status === 'skipped').length || ''),
      ctx.noms.filter((n) => n.nominee_id === p.id).length,
      ctx.noms.filter((n) => n.nominator_id === p.id).length,
      t.filter((x) => x.status === 'done').length,
      sc ? Object.entries(L.parseJson(sc.scores, {})).map(([k, v]) => `${k}: ${v}`).join('; ') : '',
      sc ? sc.notes || '' : '',
      winners.filter((w) => w.participant_id === p.id).map((w) => L.title(w.activity)).join('; '),
    ]);
  }
  // Winners the host typed by hand who never joined the site.
  for (const w of winners.filter((x) => !x.participant_id)) rows.push([w.name, ...Array(head.length - 2).fill(''), L.title(w.activity)]);
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
}

function exportJson(ctx) {
  const nameOf = (id) => (ctx.pById.get(id) || {}).name || null;
  return {
    session: { code: ctx.s.code, title: ctx.s.title, status: ctx.s.status, createdAt: ctx.s.created_at, endedAt: ctx.s.ended_at },
    activities: ctx.acts,
    participants: ctx.everyone.map((p) => ({ id: p.id, name: p.name, availability: p.availability, group: p.grp, joinedDuring: p.joined_during, joinedAt: p.joined_at })),
    turns: ctx.turns.map((t) => ({ ...t, name: nameOf(t.participant_id) })),
    nominations: ctx.noms.map((n) => ({ ...n, nominator: nameOf(n.nominator_id), nominee: nameOf(n.nominee_id) })),
    volunteers: ctx.vols.map((v) => ({ ...v, name: nameOf(v.participant_id) })),
    scores: db.prepare('SELECT * FROM scores WHERE session_id = ?').all(ctx.s.id),
    winners: db.prepare('SELECT * FROM winners WHERE session_id = ?').all(ctx.s.id),
    audit: db.prepare('SELECT actor, action, detail, created_at FROM audit WHERE session_id = ? ORDER BY id').all(ctx.s.id),
  };
}

// ---- router -------------------------------------------------------------------------

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  const token = req.headers['x-token'] || url.searchParams.get('t') || null;

  // Pages
  if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
    if (url.pathname === '/') return serveFile(res, 'index.html');
    const pages = { host: 'host.html', cohost: 'host.html', join: 'join.html', present: 'present.html' };
    if (parts.length === 2 && pages[parts[0]]) return serveFile(res, pages[parts[0]]);
    if (parts[0] === 'static') return serveFile(res, parts.slice(1).join('/'));
    return send(res, 404, 'Not found');
  }

  if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, now: Date.now() });

  if (req.method === 'POST' && url.pathname === '/api/sessions') {
    rateLimit(req, 'create', 20, 60 * 60 * 1000);
    const body = await readBody(req);
    const out = tx(db, () => A.createSession(db, body.title));
    return send(res, 201, { code: out.code, hostToken: out.hostToken });
  }

  if (parts[0] === 'api' && parts[1] === 's' && parts[2]) {
    const s = sessionByCode(parts[2]);
    const sub = parts[3];
    const actor = resolveActor(s, token);
    if (actor.role === 'invalid') throw new L.ApiError(401, 'Your access link is no longer valid for this session.', { invalidToken: true });

    if (req.method === 'POST' && sub === 'join') {
      // Generous: a whole class may share one campus IP address.
      rateLimit(req, 'join', 1000, 10 * 60 * 1000);
      const body = await readBody(req);
      const out = tx(db, () => A.joinSession(L.load(db, s.id), body.name));
      db.prepare('INSERT INTO audit (session_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(s.id, 'system', 'join', out.name, Date.now());
      broadcast(s.id);
      return send(res, 201, out);
    }

    if (req.method === 'GET' && sub === 'state') {
      const ctx = L.load(db, s.id);
      return send(res, 200, viewFor(ctx, actor, onlineInfo(s.id)));
    }

    if (req.method === 'GET' && sub === 'stream') {
      const client = { res, actor, tokenHash: token ? A.hashToken(token) : null, ip: req.socket.remoteAddress };
      if (!streamAllowed(s.id, client, client.ip)) throw new L.ApiError(429, 'Too many open screens for this link. Close a few tabs and reload.');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      if (!clients.has(s.id)) clients.set(s.id, new Set());
      clients.get(s.id).add(client);
      req.on('close', () => {
        const set = clients.get(s.id);
        if (set) { set.delete(client); if (!set.size) clients.delete(s.id); }
        broadcast(s.id); // update online / screen indicators
      });
      // Send this client its view now, and refresh others' online indicators.
      const ctx = L.load(db, s.id);
      const v = viewFor(ctx, actor, onlineInfo(s.id));
      if (v) res.write(`event: state\ndata: ${JSON.stringify(v)}\n\n`);
      broadcast(s.id);
      return undefined;
    }

    if (req.method === 'POST' && sub === 'action') {
      const body = await readBody(req);
      const type = String(body.type || '');
      // Per-person limits: stops a script (or a stuck finger) flooding every screen with updates.
      if (actor.role === 'participant') limitKey(`act:p:${actor.pid}`, 20, 10000);
      else if (actor.role === 'host' || actor.role === 'cohost') limitKey(`act:${actor.role}:${s.id}`, 120, 10000);
      const allowed = A.PERMISSIONS[type];
      if (!allowed || !A.H[type]) throw new L.ApiError(400, 'Unknown action.');
      if (!allowed.includes(actor.role)) {
        throw new L.ApiError(actor.role === 'public' ? 401 : 403, actor.role === 'participant' ? 'Only the host or co-host can do that.' : 'You don’t have permission to do that.');
      }
      const out = tx(db, () => {
        const ctx = L.load(db, s.id);
        const r = A.H[type](ctx, actor, body) || {};
        db.prepare('UPDATE sessions SET version = version + 1 WHERE id = ?').run(s.id);
        return r;
      });
      broadcast(s.id);
      return send(res, 200, { ok: true, ...out });
    }

    if (req.method === 'GET' && sub === 'export') {
      if (actor.role !== 'host') throw new L.ApiError(403, 'Only the host can export session data.');
      const ctx = L.load(db, s.id);
      const fname = `session-${ctx.s.code}-${new Date().toISOString().slice(0, 10)}`;
      if (url.searchParams.get('format') === 'json') {
        return send(res, 200, JSON.stringify(exportJson(ctx), null, 2), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}.json"` });
      }
      return send(res, 200, '﻿' + exportCsv(ctx), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${fname}.csv"` });
    }
  }
  throw new L.ApiError(404, 'Not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
    if (err instanceof L.ApiError) return send(res, err.status, { error: err.message, ...err.extra });
    console.error(err);
    send(res, 500, { error: 'Something went wrong on the server. Please try again.' });
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Soft Skills Live running at http://localhost:${PORT}`);
    console.log(`Database: ${DB_FILE}`);
  });
}

module.exports = { server, db };
