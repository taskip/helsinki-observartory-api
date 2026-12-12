# Helsinki Transportation Observatory API

Independent TypeScript gateway and specialist brain for the mock transport world. The container runs both on one port. The default mock provider requires no model account. The runtime has no school service dependency.

## Run locally

Copy the sample configuration and add a local admission secret to the resulting file.

```sh
cp .env.example .env
openssl rand -hex 32
```

Set `OBS_ADMISSION_TOKEN` to the generated value. Run `docker compose up --build -d --wait`, or use Node 24 with `npm ci` and `npm start`. Run `npm test` for the HTTP/WebSocket integration test. Stop the container with `docker compose down`.

The gateway defaults to `http://127.0.0.1:8820`. Ports 8820–8829 were clear in the neighboring compose files and WSL listeners during setup. Only 8820 is published. For a connection beyond loopback use an authenticated HTTPS/WSS reverse proxy and a configured trusted manifest origin. Keep the admission secret in private development configuration. The static shared secret is intended for trusted development clients.

## Client handshake

1. GET `/.well-known/spatial-world.json`. Check the origin and protocol version, and look up the package ID/version and entry point in the local content registry.
2. POST `/v1/sessions` with the admission bearer and JSON `{"packageId":"helsinki-transportation-observatory","packageVersion":"0.1.0","entryPoint":"main"}`. Keep the returned token scoped to this world and session. Pending sessions expire after 30 seconds.
3. Load the local scene, then POST `/v1/sessions/{id}/commit` with the session bearer. Roll back failed entry with DELETE on the session URL. Send POST `/v1/sessions/{id}/heartbeat` every 10 seconds after arrival. The active lease expires 30 seconds after commit or the last heartbeat.
4. Open `/v1/events` as WS or WSS with `Authorization: Bearer <session token>` and `X-Session-Id`. Each connection starts with `transport.snapshot`. Apply following `transport.delta` events in order. The envelope sequence is session-specific. Transport epoch and sequence describe the shared feed. Reconnect for a fresh snapshot after a gap. Each session has one receiving socket.
5. On return DELETE the session and restore the local school context. The fixture feed shuts down after the last active lease ends and the grace period elapses. Reentry during grace reuses the feed.

Manifest, health and capabilities are public and passive. The vehicle and shape endpoints use the same session headers as the socket. Try GET `/v1/vehicles/demo-tram` and GET `/v1/journeys/demo-journey/shape`. The shape coordinates are longitude/latitude pairs. Native clients can send headers directly. JSON POST bodies require Content-Length and are limited to 8 KiB. Session tokens travel in headers.

## Brain

With the socket open, POST `/v1/agent/turns` using session headers and JSON `{"text":"What route is selected?","selectedVehicleId":"demo-tram"}`. Selection is optional. The response is 202 with a turn ID. Match it against the private `agent.started` and terminal `agent.completed`, `agent.failed`, or `agent.cancelled` events. If the event arrives before the POST response, correlate once both are available. Cancel an in-flight turn with POST `/v1/agent/turns/{id}/cancel`. Leaving or disconnecting aborts pending inference. The service keeps up to three completed exchanges per visitor in memory. A new lease starts a fresh conversation.

To enable real inference set `OBS_BRAIN_PROVIDER=api`, `OBS_MODEL`, and `OBS_MODEL_API_KEY` in the private .env. Use a dedicated API credential and a model that supports the Chat Completions protocol with `max_completion_tokens`. Optionally set `OBS_MODEL_URL` to a trusted HTTPS Chat Completions endpoint. Explicit turns can incur model usage charges. Restart the gateway after changing settings.

## VR School integration notes

The Windows checkout available from this workspace is `vr-tutor`. Its player scene is `scenes/xr_player.tscn`, teacher rig logic is in `scripts/teacher.gd`, and the existing classroom and conversation clients are in `scripts/classroom_client.gd` and `scripts/conversation_client.gd`. `conversation_player.gd` owns the existing reply playback path. The Linux `vrschool` brain accepts lesson packets and emits generation-tagged text and confirmed clauses. Its Codex app-server uses dedicated authentication, bounded work and cancellation. The observatory takes the same isolation approach with a simpler transcript/context input, direct API provider and plain-text replies. Its session IDs and turn IDs give Godot the correlation needed to reject output from a previous world.

This slice implements the server-side mock entry contract and lifecycle. The mock content package must be registered by the eventual Godot travel shell. Portal/XR changes, canonical audio and gesture events, live HSL and GTFS, and model-generated map actions are outside this slice. Capability discovery advertises fixture queries and text replies. The fixture has synchronous startup, so provider backoff and degraded recovery belong with the live adapter.
