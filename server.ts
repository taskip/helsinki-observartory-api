import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { answer, provider, type Message } from './brain.ts';
import { content, fixture, idleGraceSeconds, leaseSeconds, manifest, shape, worldId } from './world.ts';

const admission = process.env.OBS_ADMISSION_TOKEN || '';
if (admission.length < 24) throw new Error('Set OBS_ADMISSION_TOKEN to a random secret of at least 24 characters');

type Session = {
  id: string;
  token: string;
  state: 'pending' | 'active' | 'left';
  expires: number;
  seq: number;
  socket?: WebSocket;
  history: Message[];
  turn?: { id: string; abort: AbortController };
  nextTurn: number;
};
const sessions = new Map<string, Session>();
const leaseMs = leaseSeconds * 1000;
let state = 'DORMANT';
let stateSince = new Date().toISOString();
let epoch = 0;
let transportSeq = 0;
let inferenceCount = 0;
let vehicle: ReturnType<typeof fixture> | undefined;
let feed: NodeJS.Timeout | undefined;
let drain: NodeJS.Timeout | undefined;
let closing = false;
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });

function activeCount() {
  return [...sessions.values()].filter(session => session.state === 'active').length;
}

function sendEvent(session: Session, type: string, payload: unknown) {
  const socket = session.socket;
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 64_000) {
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify({
    version: '0.1', worldId, sessionId: session.id, seq: ++session.seq,
    type, timestamp: new Date().toISOString(), payload
  }));
}

function transition(next: string) {
  state = next;
  stateSince = new Date().toISOString();
  for (const session of sessions.values()) sendEvent(session, 'runtime.state', { state, stateSince });
}

function updateFeed() {
  vehicle = fixture(++transportSeq);
  const payload = { epoch, transportSeq, upserts: [vehicle], removals: [] };
  for (const session of sessions.values()) sendEvent(session, 'transport.delta', payload);
}

function activate() {
  clearTimeout(drain);
  drain = undefined;
  if (feed) {
    if (state === 'DRAINING') transition('ACTIVE');
    return;
  }
  transition('STARTING');
  epoch++;
  transportSeq = 0;
  updateFeed();
  feed = setInterval(updateFeed, 2000);
  transition('ACTIVE');
}

function stopFeed() {
  clearTimeout(drain);
  clearInterval(feed);
  drain = feed = undefined;
  if (state !== 'DORMANT') transition('STOPPING');
  vehicle = undefined;
  if (state !== 'DORMANT') transition('DORMANT');
}

function leave(session: Session) {
  if (session.state === 'left') return;
  const wasActive = session.state === 'active';
  session.state = 'left';
  session.expires = Date.now() + leaseMs;
  session.turn?.abort.abort();
  session.history = [];
  session.socket?.terminate();
  if (wasActive && !activeCount() && !closing) {
    transition('DRAINING');
    drain = setTimeout(stopFeed, idleGraceSeconds * 1000);
  }
}

function expire() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expires > now) continue;
    if (session.state === 'left') sessions.delete(id);
    else leave(session);
  }
}
const sweeper = setInterval(expire, 250);

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
function auth(req: IncomingMessage, secret: string) {
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function getSession(req: IncomingMessage, id: string | undefined, active = true) {
  const session = id && sessions.get(id);
  if (!session || !auth(req, session.token)) throw new HttpError(401, 'unauthorized');
  if (active && session.state !== 'active') throw new HttpError(409, 'session_inactive');
  return session;
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpError(415, 'json_required');
  const length = Number(req.headers['content-length']);
  if (!Number.isInteger(length) || length < 1 || length > 8192) throw new HttpError(413, 'invalid_body_size');
  const bytes: Buffer[] = [];
  for await (const chunk of req) bytes.push(chunk);
  try {
    const value = JSON.parse(Buffer.concat(bytes).toString());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new HttpError(400, 'invalid_json');
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function route(req: IncomingMessage, res: ServerResponse) {
  expire();
  if (closing) throw new HttpError(503, 'shutting_down');
  if (req.headers.origin) throw new HttpError(403, 'origin_not_supported');
  const path = req.url?.split('?')[0];
  const method = req.method;
  if (method === 'GET' && path === '/.well-known/spatial-world.json') return json(res, 200, manifest);
  if (method === 'GET' && path === '/health') return json(res, 200, {
    state, stateSince, activeSessions: activeCount(), feedConnections: Number(Boolean(feed)),
    eventConnections: sockets.clients.size, brainProvider: provider, inferenceCount,
    lastObservation: vehicle?.observedAt ?? null, epoch
  });
  if (method === 'GET' && path === '/v1/capabilities') return json(res, 200, {
    transport: ['transport.get_vehicle', 'transport.get_journey'], presentation: [],
    agent: { input: 'transcript', output: 'text', provider }, transportSource: 'fixture'
  });
  if (method === 'POST' && path === '/v1/sessions') {
    if (!auth(req, admission)) throw new HttpError(401, 'unauthorized');
    const input = await body(req);
    if (closing) throw new HttpError(503, 'shutting_down');
    if (input.packageId !== content.packageId || input.packageVersion !== content.packageVersion || input.entryPoint !== 'main') {
      throw new HttpError(409, 'incompatible_entry');
    }
    if (sessions.size >= 128 || [...sessions.values()].filter(session => session.state !== 'left').length >= 4) {
      throw new HttpError(429, 'session_limit');
    }
    const session: Session = {
      id: randomUUID(), token: randomBytes(32).toString('base64url'), state: 'pending',
      expires: Date.now() + leaseMs, seq: 0, history: [], nextTurn: 0
    };
    sessions.set(session.id, session);
    return json(res, 201, { sessionId: session.id, token: session.token, leaseSeconds, heartbeatSeconds: 10 });
  }
  const lease = path?.match(/^\/v1\/sessions\/([a-f0-9-]+)(?:\/(commit|heartbeat))?$/);
  if (lease) {
    const session = getSession(req, lease[1], false);
    if (method === 'DELETE' && !lease[2]) {
      leave(session);
      return json(res, 200, { state: session.state });
    }
    if (method === 'POST' && lease[2] === 'commit' && session.state !== 'left') {
      if (session.state === 'pending') {
        session.state = 'active';
        session.expires = Date.now() + leaseMs;
        activate();
      }
      return json(res, 200, { state: session.state, leaseSeconds });
    }
    if (method === 'POST' && lease[2] === 'heartbeat' && session.state === 'active') {
      session.expires = Date.now() + leaseMs;
      return json(res, 200, { leaseSeconds });
    }
    throw new HttpError(409, 'invalid_session_transition');
  }
  const session = getSession(req, typeof req.headers['x-session-id'] === 'string' ? req.headers['x-session-id'] : undefined);
  if (method === 'GET' && path === '/v1/vehicles/demo-tram' && vehicle) return json(res, 200, vehicle);
  if (method === 'GET' && path === '/v1/journeys/' + shape.id + '/shape') return json(res, 200, shape);
  if (method === 'POST' && path === '/v1/agent/turns') {
    const { text, selectedVehicleId } = await body(req);
    expire();
    getSession(req, session.id);
    if (closing) throw new HttpError(503, 'shutting_down');
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
        (selectedVehicleId !== undefined && selectedVehicleId !== vehicle?.id)) {
      throw new HttpError(400, 'invalid_turn');
    }
    if (session.turn || Date.now() < session.nextTurn) throw new HttpError(429, 'turn_limit');
    if (session.socket?.readyState !== WebSocket.OPEN) throw new HttpError(409, 'events_required');
    const turn = { id: randomUUID(), abort: new AbortController() };
    session.turn = turn;
    session.nextTurn = Date.now() + 2000;
    json(res, 202, { turnId: turn.id });
    sendEvent(session, 'agent.started', { turnId: turn.id });
    if (provider === 'api') inferenceCount++;
    const deadline = AbortSignal.timeout(20_000);
    const signal = AbortSignal.any([deadline, turn.abort.signal]);
    try {
      const reply = await answer(session.history, text, { source: 'fixture', vehicle: selectedVehicleId ? vehicle : undefined, shape: selectedVehicleId ? shape : undefined }, signal);
      signal.throwIfAborted();
      session.history = [...session.history, { role: 'user', content: text }, { role: 'assistant', content: reply }].slice(-6) as Message[];
      sendEvent(session, 'agent.completed', { turnId: turn.id, text: reply });
    } catch {
      if (!turn.abort.signal.aborted) sendEvent(session, 'agent.failed', { turnId: turn.id, code: deadline.aborted ? 'deadline' : 'provider_failed' });
    } finally {
      if (session.turn === turn) session.turn = undefined;
    }
    return;
  }
  if (method === 'POST' && path === '/v1/agent/turns/' + session.turn?.id + '/cancel' && session.turn) {
    session.turn.abort.abort();
    sendEvent(session, 'agent.cancelled', { turnId: session.turn.id });
    return json(res, 200, { cancelled: true });
  }
  throw new HttpError(404, 'not_found');
}

const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, (req, res) => {
  route(req, res).catch(error => {
    if (res.headersSent) return;
    if (!req.complete) res.setHeader('connection', 'close');
    json(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.code : 'internal' });
  });
});
server.maxConnections = 64;
server.on('upgrade', (req, socket, head) => {
  expire();
  try {
    if (closing || req.url !== '/v1/events' || req.headers.origin) throw new HttpError(403, 'upgrade_denied');
    const id = req.headers['x-session-id'];
    const session = getSession(req, typeof id === 'string' ? id : undefined);
    sockets.handleUpgrade(req, socket, head, ws => {
      session.turn?.abort.abort();
      session.socket?.terminate();
      session.socket = ws;
      ws.on('error', () => ws.terminate());
      ws.on('message', () => ws.close(1008, 'receive only'));
      ws.on('close', () => {
        if (session.socket !== ws) return;
        session.socket = undefined;
        session.turn?.abort.abort();
      });
      sendEvent(session, 'transport.snapshot', {
        state, stateSince, epoch, transportSeq, datasetVersion: shape.datasetVersion,
        source: 'fixture', vehicles: vehicle ? [vehicle] : []
      });
    });
  } catch {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }
});

server.listen(Number(process.env.OBS_PORT || 8820), process.env.OBS_BIND || '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log('Observatory listening on port ' + address.port);
});
function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(sweeper);
  for (const session of sessions.values()) leave(session);
  stopFeed();
  sockets.close();
  server.close();
  server.closeAllConnections();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
