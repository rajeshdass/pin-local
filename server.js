'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = path.join(__dirname, 'data', 'sessions.json');
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const HEARTBEAT_MS = 25 * 1000;
const MAX_CREATES_PER_HOUR = 20;

const sessions = new Map();
const streams = new Map();
const createHits = new Map();
let saveTimer = null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function newId() {
  return crypto.randomBytes(12).toString('base64url');
}

function newKey() {
  return crypto.randomBytes(24).toString('base64url');
}

function cleanLabel(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40);
}

function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

function keyMatches(session, candidate) {
  const a = Buffer.from(String(session.key));
  const b = Buffer.from(String(candidate || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendText(res, status, text) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(text);
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(httpError(413, 'Request body too large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(httpError(400, 'Invalid JSON body'));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function publicState(session) {
  return {
    id: session.id,
    label: session.label,
    status: session.status,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    last: session.last || null
  };
}

function writeEvent(res, event, data) {
  try {
    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  } catch {
    /* client went away */
  }
}

function broadcast(id, event, data) {
  const set = streams.get(id);
  if (!set) return;
  for (const res of set) writeEvent(res, event, data);
}

function endSession(session, reason) {
  if (!sessions.has(session.id)) return;
  session.status = 'ended';
  broadcast(session.id, 'ended', { reason });
  const set = streams.get(session.id);
  if (set) {
    streams.delete(session.id);
    for (const res of set) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
  sessions.delete(session.id);
  scheduleSave();
}

function getSession(id) {
  const session = sessions.get(String(id || ''));
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    endSession(session, 'expired');
    return null;
  }
  return session;
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function allowCreate(ip) {
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  const hits = (createHits.get(ip) || []).filter((t) => t > hourAgo);
  if (hits.length >= MAX_CREATES_PER_HOUR) {
    createHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  createHits.set(ip, hits);
  return true;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 500);
  if (saveTimer.unref) saveTimer.unref();
}

function saveNow() {
  const data = {};
  for (const [id, session] of sessions) {
    if (session.status === 'ended') continue;
    data[id] = {
      id: session.id,
      key: session.key,
      label: session.label,
      status: session.status,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      last: session.last || null
    };
  }
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('Could not persist sessions:', err.message);
  }
}

function loadSessions() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return;
  }
  const now = Date.now();
  for (const s of Object.values(raw || {})) {
    if (!s || typeof s.id !== 'string' || typeof s.key !== 'string') continue;
    if (!(Number(s.expiresAt) > now)) continue;
    const last = s.last && Number.isFinite(s.last.lat) && Number.isFinite(s.last.lng)
      ? {
          lat: s.last.lat,
          lng: s.last.lng,
          accuracy: Number.isFinite(s.last.accuracy) ? s.last.accuracy : 0,
          ts: Number(s.last.ts) || now
        }
      : null;
    const status = s.status === 'sharing' || s.status === 'stopped' ? s.status : 'waiting';
    sessions.set(s.id, {
      id: s.id,
      key: s.key,
      label: cleanLabel(s.label) || 'Someone',
      status: last ? status : 'waiting',
      createdAt: Number(s.createdAt) || now,
      expiresAt: Number(s.expiresAt),
      last
    });
  }
}

function handleStream(req, res, url, id) {
  const session = getSession(id);
  if (!session) return sendJson(res, 404, { error: 'Session not found or expired' });
  if (!keyMatches(session, url.searchParams.get('key'))) {
    return sendJson(res, 403, { error: 'Invalid key' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  writeEvent(res, 'init', publicState(session));

  let set = streams.get(id);
  if (!set) {
    set = new Set();
    streams.set(id, set);
  }
  set.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, HEARTBEAT_MS);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    const current = streams.get(id);
    if (current) {
      current.delete(res);
      if (!current.size) streams.delete(id);
    }
  };

  res.on('close', cleanup);
  req.on('close', cleanup);
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method || 'GET';

  if (parts[1] === 'sessions' && parts.length === 2 && method === 'POST') {
    if (!allowCreate(clientIp(req))) {
      return sendJson(res, 429, { error: 'Too many sessions created. Try again later.' });
    }
    const body = await readJson(req);
    const now = Date.now();
    const session = {
      id: newId(),
      key: newKey(),
      label: cleanLabel(body.label) || 'Someone',
      status: 'waiting',
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      last: null
    };
    sessions.set(session.id, session);
    scheduleSave();
    return sendJson(res, 201, {
      id: session.id,
      key: session.key,
      label: session.label,
      expiresAt: session.expiresAt
    });
  }

  if (parts[1] === 'sessions' && parts.length === 3 && parts[2] === 'state' && method === 'POST') {
    const body = await readJson(req);
    const list = Array.isArray(body.sessions) ? body.sessions : [];
    if (list.length > 100) return sendJson(res, 400, { error: 'Too many sessions in one request' });
    const found = [];
    for (const item of list) {
      if (!item || typeof item.id !== 'string' || typeof item.key !== 'string') continue;
      const session = getSession(item.id);
      if (session && keyMatches(session, item.key)) found.push(publicState(session));
    }
    return sendJson(res, 200, { sessions: found });
  }

  if (parts[1] !== 'sessions' || !parts[2]) return sendJson(res, 404, { error: 'Not found' });

  const id = parts[2];
  const action = parts[3] || '';

  if (parts.length === 4 && action === 'meta' && method === 'GET') {
    const session = getSession(id);
    if (!session) return sendJson(res, 404, { error: 'This link is invalid or has expired' });
    return sendJson(res, 200, { label: session.label, createdAt: session.createdAt });
  }

  if (parts.length === 4 && action === 'stream' && method === 'GET') {
    return handleStream(req, res, url, id);
  }

  if (parts.length === 3 && method === 'GET') {
    const session = getSession(id);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired' });
    if (!keyMatches(session, url.searchParams.get('key'))) {
      return sendJson(res, 403, { error: 'Invalid key' });
    }
    return sendJson(res, 200, publicState(session));
  }

  if (parts.length === 4 && action === 'location' && method === 'POST') {
    const session = getSession(id);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired' });
    const body = await readJson(req);
    const lat = toNumber(body.lat);
    const lng = toNumber(body.lng);
    const accuracy = toNumber(body.accuracy);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return sendJson(res, 400, { error: 'Invalid coordinates' });
    }
    const acc = Number.isFinite(accuracy) && accuracy >= 0 ? Math.min(accuracy, 20_000_000) : 0;
    session.last = { lat, lng, accuracy: acc, ts: Date.now() };
    session.status = 'sharing';
    broadcast(session.id, 'location', session.last);
    scheduleSave();
    return sendJson(res, 200, { ok: true });
  }

  if (parts.length === 4 && action === 'stop' && method === 'POST') {
    const session = getSession(id);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired' });
    if (session.status !== 'stopped') {
      session.status = 'stopped';
      broadcast(session.id, 'stopped', { ts: Date.now() });
      scheduleSave();
    }
    return sendJson(res, 200, { ok: true });
  }

  if (parts.length === 4 && action === 'end' && method === 'POST') {
    const session = getSession(id);
    if (!session) return sendJson(res, 404, { error: 'Session not found or expired' });
    if (!keyMatches(session, url.searchParams.get('key'))) {
      return sendJson(res, 403, { error: 'Invalid key' });
    }
    endSession(session, 'ended');
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

function resolveStatic(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded === '/' ? '/index.html' : decoded;
  const full = path.join(PUBLIC_DIR, path.normalize(rel));
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) return null;
  return full;
}

function serveFile(req, res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) return sendText(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': buf.length
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;

  if (pathname.startsWith('/api/')) return handleApi(req, res, url);

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }

  if (/^\/s\/[A-Za-z0-9_-]+\/?$/.test(pathname)) {
    return serveFile(req, res, path.join(PUBLIC_DIR, 'share.html'));
  }
  if (pathname === '/track' || pathname === '/track/') {
    return serveFile(req, res, path.join(PUBLIC_DIR, 'track.html'));
  }

  const filePath = resolveStatic(pathname);
  if (!filePath) return sendText(res, 400, 'Bad request');
  return serveFile(req, res, filePath);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (!err.statusCode) console.error('Request error:', err);
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    sendJson(res, err.statusCode || 500, { error: err.statusCode ? err.message : 'Server error' });
  });
});

loadSessions();

setInterval(() => {
  const now = Date.now();
  for (const session of [...sessions.values()]) {
    if (session.expiresAt <= now) endSession(session, 'expired');
  }
}, 10 * 60 * 1000).unref();

function shutdown() {
  saveNow();
  for (const set of streams.values()) {
    for (const res of set) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log('Live Pin running at http://localhost:' + PORT);
  console.log('Serve it over HTTPS (or localhost) so browsers allow geolocation.');
});
