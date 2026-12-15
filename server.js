import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { initializeApp, applicationDefault, cert } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { WebSocketServer, WebSocket } from 'ws';
import { nextSessionStatus, validateLocation } from './lib/session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 3000);
const collectionName = 'locationSessions';
const configuredMaxHours = Number(process.env.SESSION_MAX_HOURS || 24);
const maxHours = Number.isFinite(configuredMaxHours) ? Math.max(1, Math.min(configuredMaxHours, 168)) : 24;
const firebaseConfig = { projectId: process.env.FIREBASE_PROJECT_ID };
if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  const credentials = JSON.parse(fs.readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
  firebaseConfig.credential = cert(credentials);
} else if (!process.env.FIRESTORE_EMULATOR_HOST) {
  firebaseConfig.credential = applicationDefault();
}
initializeApp(firebaseConfig);
const db = getFirestore();

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(self)');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://maps.googleapis.com https://maps.gstatic.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.googleusercontent.com https://maps.gstatic.com; connect-src 'self' https://maps.googleapis.com https://firestore.googleapis.com wss: ws:; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: 0 }));

const createRate = new Map();
function limitSessionCreation(req, res, next) {
  const now = Date.now();
  const key = req.ip;
  const window = createRate.get(key);
  if (window && now < window.until && window.count >= 10) return fail(res, 429, 'Too many requests. Please try again later.');
  if (!window || now >= window.until) createRate.set(key, { count: 1, until: now + 60 * 60 * 1000 });
  else window.count += 1;
  next();
}

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const cleanSession = (doc) => {
  const { ownerTokenHash, recipientTokenHash, ...safe } = doc;
  return safe;
};
const sessionRef = (id) => db.collection(collectionName).doc(id);
const tokenMatch = (stored, supplied) => {
  if (!stored || !supplied) return false;
  const actual = Buffer.from(hash(supplied), 'hex');
  const expected = Buffer.from(stored, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};
const fail = (res, status, message) => res.status(status).json({ error: message });
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

async function loadAuthorized(req, res, role) {
  const id = req.params.id;
  if (!/^[\da-f-]{36}$/i.test(id)) {
    fail(res, 404, 'Sharing session not found.');
    return null;
  }
  const snapshot = await sessionRef(id).get();
  if (!snapshot.exists) {
    fail(res, 404, 'Sharing session not found.');
    return null;
  }
  const session = snapshot.data();
  const bearer = req.get('authorization')?.replace(/^Bearer\s+/i, '');
  const tokenHash = role === 'owner' ? session.ownerTokenHash : session.recipientTokenHash;
  if (!tokenMatch(tokenHash, bearer)) {
    fail(res, 401, 'This link is invalid or has expired.');
    return null;
  }
  if (Date.now() >= session.expiresAt) {
    await expireSession(id);
    fail(res, 410, 'This sharing request has expired.');
    return null;
  }
  return session;
}

const watchers = new Map();
const expirationTimers = new Map();
function broadcast(id, event) {
  for (const ws of watchers.get(id) || []) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  }
}
async function expireSession(id) {
  const ref = sessionRef(id);
  const updated = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;
    const current = snapshot.data();
    if (Date.now() < current.expiresAt || !['pending', 'active', 'paused'].includes(current.status)) return null;
    const updatedAt = Date.now();
    transaction.update(ref, { status: 'expired', updatedAt });
    return { ...cleanSession(current), status: 'expired', updatedAt };
  });
  if (updated) broadcast(id, { type: 'session', session: updated });
  expirationTimers.delete(id);
}
function scheduleExpiration(id, expiresAt) {
  clearTimeout(expirationTimers.get(id));
  const timer = setTimeout(() => {
    expireSession(id).catch((error) => console.error(`Could not expire sharing session ${id}:`, error));
  }, Math.max(0, expiresAt - Date.now()));
  timer.unref();
  expirationTimers.set(id, timer);
}

app.get('/api/config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    mapsKey: process.env.GOOGLE_MAPS_API_KEY || '',
    mapId: process.env.GOOGLE_MAPS_MAP_ID || 'DEMO_MAP_ID',
    baseUrl: process.env.BASE_URL || `${_req.protocol}://${_req.get('host')}`
  });
});

app.post('/api/sessions', limitSessionCreation, asyncRoute(async (req, res) => {
  const { phone, requesterName, purpose, durationHours } = req.body || {};
  const hours = Number(durationHours);
  if (typeof phone !== 'string' || phone.replace(/\D/g, '').length < 7 || phone.length > 32) {
    return fail(res, 400, 'Enter a valid recipient mobile number.');
  }
  if (typeof requesterName !== 'string' || requesterName.trim().length < 1 || requesterName.trim().length > 80) {
    return fail(res, 400, 'Enter your name (up to 80 characters).');
  }
  if (typeof purpose !== 'string' || purpose.trim().length < 2 || purpose.trim().length > 160) {
    return fail(res, 400, 'Enter a sharing purpose (2–160 characters).');
  }
  if (!Number.isFinite(hours) || hours < 1 || hours > maxHours) {
    return fail(res, 400, `Choose a duration between 1 and ${maxHours} hours.`);
  }

  const id = crypto.randomUUID();
  const ownerToken = token();
  const recipientToken = token();
  const now = Date.now();
  const session = {
    id,
    requesterName: requesterName.trim(),
    purpose: purpose.trim(),
    recipientPhone: phone.trim(),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + hours * 60 * 60 * 1000,
    expireAt: Timestamp.fromMillis(now + hours * 60 * 60 * 1000),
    durationHours: hours,
    location: null,
    ownerTokenHash: hash(ownerToken),
    recipientTokenHash: hash(recipientToken)
  };
  await sessionRef(id).set(session);
  scheduleExpiration(id, session.expiresAt);
  const base = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(201).json({
    id,
    ownerUrl: `${base}/#owner=${ownerToken}&id=${id}`,
    recipientUrl: `${base}/#share=${recipientToken}&id=${id}`,
    expiresAt: session.expiresAt
  });
}));

app.get('/api/sessions/:id', asyncRoute(async (req, res) => {
  if (!/^[\da-f-]{36}$/i.test(req.params.id)) return fail(res, 404, 'Sharing session not found.');
  const snapshot = await sessionRef(req.params.id).get();
  if (!snapshot.exists) return fail(res, 404, 'Sharing session not found.');
  const session = snapshot.data();
  const bearer = req.get('authorization')?.replace(/^Bearer\s+/i, '');
  const isOwner = tokenMatch(session.ownerTokenHash, bearer);
  const isRecipient = tokenMatch(session.recipientTokenHash, bearer);
  if (!isOwner && !isRecipient) return fail(res, 401, 'This link is invalid or has expired.');
  if (Date.now() >= session.expiresAt) {
    await expireSession(req.params.id);
    return fail(res, 410, 'This sharing request has expired.');
  }
  const safe = cleanSession(session);
  if (isOwner) return res.json(safe);
  const { recipientPhone, ...recipientSafe } = safe;
  return res.json(recipientSafe);
}));

app.get('/api/sessions/:id/history', asyncRoute(async (req, res) => {
  const session = await loadAuthorized(req, res, 'owner');
  if (!session) return;
  const snapshot = await sessionRef(req.params.id).collection('history').orderBy('timestamp', 'desc').limit(100).get();
  res.json(snapshot.docs.map((entry) => entry.data()));
}));

app.post('/api/sessions/:id/authorize', asyncRoute(async (req, res) => {
  const session = await loadAuthorized(req, res, 'recipient');
  if (!session) return;
  if (session.status !== 'pending') return fail(res, 409, 'This request is no longer waiting for approval.');
  const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 80) : '';
  const updatedAt = Date.now();
  const ref = sessionRef(req.params.id);
  const nextStatus = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;
    const current = snapshot.data();
    if (Date.now() >= current.expiresAt) return 'expired';
    if (current.status !== 'pending') return null;
    transaction.update(ref, { status: 'active', displayName: displayName || 'Recipient', authorizedAt: updatedAt, updatedAt });
    return 'active';
  });
  if (nextStatus === 'expired') {
    await expireSession(req.params.id);
    return fail(res, 410, 'This sharing request has expired.');
  }
  if (!nextStatus) return fail(res, 409, 'This request is no longer waiting for approval.');
  const updated = { ...session, status: 'active', displayName: displayName || 'Recipient', updatedAt };
  broadcast(req.params.id, { type: 'session', session: cleanSession(updated) });
  res.json({ status: 'active' });
}));

app.post('/api/sessions/:id/location', asyncRoute(async (req, res) => {
  const session = await loadAuthorized(req, res, 'recipient');
  if (!session) return;
  if (session.status !== 'active') return fail(res, 409, 'Sharing is not active.');
  const location = validateLocation(req.body || {});
  if (!location) return fail(res, 400, 'Location coordinates or accuracy are invalid.');
  const ref = sessionRef(req.params.id);
  const historyRef = ref.collection('history').doc();
  const updatedAt = Date.now();
  const outcome = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return 'missing';
    const current = snapshot.data();
    if (Date.now() >= current.expiresAt) return 'expired';
    if (current.status !== 'active') return 'inactive';
    if (current.location && current.location.timestamp > location.timestamp) return 'stale';
    transaction.update(ref, { location, updatedAt });
    transaction.create(historyRef, { ...location, expireAt: Timestamp.fromMillis(current.expiresAt) });
    return 'saved';
  });
  if (outcome === 'inactive' || outcome === 'missing') return fail(res, 409, 'Sharing is no longer active.');
  if (outcome === 'expired') {
    await expireSession(req.params.id);
    return fail(res, 410, 'This sharing request has expired.');
  }
  if (outcome === 'stale') return res.status(204).end();
  broadcast(req.params.id, { type: 'location', location });
  res.status(204).end();
}));

app.post('/api/sessions/:id/control/:action', asyncRoute(async (req, res) => {
  const { action } = req.params;
  if (!['pause', 'resume', 'stop', 'deny'].includes(action)) return fail(res, 404, 'Unknown sharing control.');
  const role = action === 'deny' ? 'recipient' : (req.body?.role === 'recipient' ? 'recipient' : 'owner');
  const session = await loadAuthorized(req, res, role);
  if (!session) return;
  const updatedAt = Date.now();
  const ref = sessionRef(req.params.id);
  const updated = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return null;
    const current = snapshot.data();
    if (Date.now() >= current.expiresAt) return 'expired';
    const nextStatus = nextSessionStatus(current.status, action);
    if (!nextStatus) return null;
    transaction.update(ref, { status: nextStatus, updatedAt });
    return { ...cleanSession(current), status: nextStatus, updatedAt };
  });
  if (updated === 'expired') {
    await expireSession(req.params.id);
    return fail(res, 410, 'This sharing request has expired.');
  }
  if (!updated) return fail(res, 409, 'That action is not available in the current sharing state.');
  const nextStatus = updated.status;
  broadcast(req.params.id, { type: 'session', session: updated });
  res.json({ status: nextStatus });
}));

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const server = app.listen(port, () => {
  console.log(`Live Location Tracker listening on port ${port}`);
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/live') return socket.destroy();
  wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws));
});
wss.on('connection', (ws) => {
  let attachedId;
  const authTimer = setTimeout(() => ws.close(4401, 'Authentication required'), 5000);
  ws.on('message', async (raw) => {
    if (attachedId) return;
    try {
      const { id, token: supplied } = JSON.parse(raw.toString());
      if (!/^[\da-f-]{36}$/i.test(id) || typeof supplied !== 'string') throw new Error('Invalid credentials');
      const snapshot = await sessionRef(id).get();
      if (!snapshot.exists) throw new Error('Not found');
      const session = snapshot.data();
      if (!tokenMatch(session.ownerTokenHash, supplied) && !tokenMatch(session.recipientTokenHash, supplied)) {
        throw new Error('Invalid credentials');
      }
      if (Date.now() >= session.expiresAt) throw new Error('Expired');
      attachedId = id;
      clearTimeout(authTimer);
      scheduleExpiration(id, session.expiresAt);
      if (!watchers.has(id)) watchers.set(id, new Set());
      watchers.get(id).add(ws);
      ws.send(JSON.stringify({ type: 'session', session: cleanSession(session) }));
    } catch {
      ws.close(4401, 'Invalid or expired sharing link');
    }
  });
  ws.on('close', () => {
    if (!attachedId) return;
    const clients = watchers.get(attachedId);
    clients?.delete(ws);
    if (clients?.size === 0) watchers.delete(attachedId);
  });
});

app.use((error, _req, res, _next) => {
  console.error('Request failed:', error);
  if (res.headersSent) return;
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body must be valid JSON.' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large.' });
  res.status(500).json({ error: 'The request could not be completed. Please try again.' });
});

server.on('error', (error) => {
  console.error('HTTP server error:', error);
  process.exitCode = 1;
});
