import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { content } from './world.ts';

const admission = 'local-test-admission-token-only';
test('travel, shared transport, private specialist, and dormancy', { timeout: 15_000 }, async t => {
  const child = spawn(process.execPath, ['server.ts'], {
    env: { ...process.env, OBS_BIND: '127.0.0.1', OBS_PORT: '0',
      OBS_ADMISSION_TOKEN: admission, OBS_IDLE_GRACE_SECONDS: '1', OBS_BRAIN_PROVIDER: 'mock' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  const [line] = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(() => { throw new Error('Gateway exited before listening'); })
  ]);
  const port = String(line).match(/port (\d+)/)![1];
  async function request(path: string, method = 'GET', token?: string, data?: unknown, id?: string) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (id) headers['x-session-id'] = id;
    if (data) headers['content-type'] = 'application/json';
    const response = await fetch('http://127.0.0.1:' + port + path, { method, headers, body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, data: await response.json() };
  }
  const health = async () => (await request('/health')).data;
  const entry = { packageId: content.packageId, packageVersion: content.packageVersion, entryPoint: 'main' };
  const discover = await request('/.well-known/spatial-world.json');
  assert.equal(discover.data.content.packageVersion, content.packageVersion);
  assert.equal((await request('/v1/sessions', 'POST', admission, { ...entry, packageVersion: 'wrong' })).status, 409);
  assert.equal((await request('/v1/sessions', 'POST', undefined, entry)).status, 401);
  const prepare = async () => {
    const result = await request('/v1/sessions', 'POST', admission, entry);
    assert.equal(result.status, 201);
    return result.data;
  };
  const a = await prepare();
  const b = await prepare();
  const cancelled = await prepare();
  assert.equal((await request('/v1/sessions/' + cancelled.sessionId, 'DELETE', cancelled.token)).status, 200);
  assert.equal((await health()).state, 'DORMANT');
  const commit = (s: typeof a) => request('/v1/sessions/' + s.sessionId + '/commit', 'POST', s.token);
  assert.equal((await commit(cancelled)).status, 409);
  assert.equal((await commit(a)).status, 200);
  assert.equal((await commit(a)).status, 200);
  assert.equal((await commit(b)).status, 200);
  const shared = await health();
  assert.equal(shared.activeSessions, 2);
  assert.equal(shared.feedConnections, 1);
  assert.equal(shared.epoch, 1);
  async function connect(session: typeof a) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/events', {
      headers: { authorization: 'Bearer ' + session.token, 'x-session-id': session.sessionId }
    });
    t.after(() => ws.terminate());
    const events: any[] = [];
    ws.on('message', data => events.push(JSON.parse(data.toString())));
    await once(ws, 'message');
    assert.equal(events[0].type, 'transport.snapshot');
    assert.equal(events[0].sessionId, session.sessionId);
    return { ws, events };
  }
  const first = await connect(a);
  const second = await connect(b);
  assert.equal(first.events[0].payload.epoch, second.events[0].payload.epoch);
  const turn = await request('/v1/agent/turns', 'POST', a.token, { text: 'What is this?', selectedVehicleId: 'demo-tram' }, a.sessionId);
  assert.equal(turn.status, 202);
  for (let i = 0; i < 50 && !first.events.some(e => e.type === 'agent.completed'); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match(first.events.find(e => e.type === 'agent.completed').payload.text, /fixture/);
  assert.equal(second.events.some(e => e.type.startsWith('agent.')), false);
  assert.equal((await health()).inferenceCount, 0);
  assert.equal((await request('/v1/journeys/demo-journey/shape', 'GET', a.token, undefined, b.sessionId)).status, 401);
  assert.equal((await request('/v1/journeys/demo-journey/shape', 'GET', a.token, undefined, a.sessionId)).data.status, 'scheduled');
  const leave = (s: typeof a) => request('/v1/sessions/' + s.sessionId, 'DELETE', s.token);
  await leave(a);
  await leave(a);
  await leave(b);
  assert.equal((await health()).state, 'DRAINING');
  const c = await prepare();
  await commit(c);
  assert.equal((await health()).epoch, 1);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal((await health()).state, 'ACTIVE');
  await leave(c);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const dormant = await health();
  assert.equal(dormant.state, 'DORMANT');
  assert.equal(dormant.feedConnections, 0);
  assert.equal(dormant.lastObservation, null);
});
