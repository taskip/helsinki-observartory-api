export const worldId = 'helsinki-transportation-observatory';
export const leaseSeconds = 30;
export const idleGraceSeconds = Number(process.env.OBS_IDLE_GRACE_SECONDS ?? 60);
if (!Number.isInteger(idleGraceSeconds) || idleGraceSeconds < 0 || idleGraceSeconds > 3600) {
  throw new Error('Invalid OBS_IDLE_GRACE_SECONDS');
}

export const content = { delivery: 'preinstalled', packageId: worldId, packageVersion: '0.1.0' };
export const manifest = {
  protocolVersion: '0.1', worldId, operator: 'Helsinki Transportation Observatory',
  content, entryPoints: [{ id: 'main' }],
  services: { sessions: '/v1/sessions', capabilities: '/v1/capabilities', events: '/v1/events', agentTurns: '/v1/agent/turns' },
  intelligence: { provider: 'world-hosted', agentId: 'transport-specialist' },
  activation: { mode: 'on-demand', idleGraceSeconds },
  billing: { mode: 'free' }
};

export const shape = {
  id: 'demo-journey', datasetVersion: 'fixture-1', source: 'fixture', status: 'scheduled',
  coordinates: [[24.941, 60.170], [24.943, 60.171]]
};
export function fixture(tick: number) {
  const now = new Date().toISOString();
  return {
    id: 'demo-tram', source: 'fixture', mode: 'tram', routeId: 'demo-route', publicLine: 'Demo',
    tripId: shape.id, lat: 60.170 + tick % 10 / 10000, lon: 24.942,
    observedAt: now, receivedAt: now, matchConfidence: 'fixture', quality: 'fixture'
  };
}
