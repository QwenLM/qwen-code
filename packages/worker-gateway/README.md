# `@qwen-code/worker-gateway`

Standalone Node.js/TypeScript NAT Worker Gateway bridging Java `managed-agent-server` external runtime contracts with Personal NAT Workers (`qwen worker`) over outbound WSS multiplexing and HTTPS long-poll fallback.

## Surfaces

1. **Public / Management Server** (`publicHost:publicPort`, default `127.0.0.1:8780`)
   - Outbound worker endpoints (`/v1/worker/v1/**`): `pairing/start`, `pairing/poll`, `enroll`, `runner-report`, `poll`, `requests/:id:reply`, `token:rotate`, and `WS /v1/worker/v1/stream`.
   - Management endpoints (`/v1/personal-workers/**`, actor-isolated by `X-Qwen-Tenant-Id` + `X-Qwen-Actor-Id`): `device-codes`, `device-codes/approve` (alias `pairings/approve`), `device-codes/deny` (alias `pairings/deny`), `device-codes/poll`, `enrollment-tokens`, `nodes`, `nodes/:id`, `nodes/:id/runner`, `nodes/:id/revoke`, `nodes/:id/rotate-token`, `probe-directory`, and `workspaces`.
   - **Management Authentication (Fail-Closed on Non-Loopback):** set `WORKER_GATEWAY_MANAGEMENT_TOKEN` (sent by trusted control-plane callers as `X-Qwen-Management-Token`). Starting with a non-loopback `WORKER_GATEWAY_PUBLIC_HOST` (anything other than `127.x.y.z`, `::1`, or `localhost`) without `WORKER_GATEWAY_MANAGEMENT_TOKEN` fails closed at startup. Only trusted operator/control-plane proxies holding the management token may assert `X-Qwen-Tenant-Id` and `X-Qwen-Actor-Id`.
2. **External Provider Server** (`providerHost:providerPort`, default `127.0.0.1:8781`)
   - Authenticated with `Authorization: Bearer <providerToken>` (constant-time compare).
   - Serves `POST /provision`, `POST /observe`, and `POST /reattach` matching Java `ExternalHttpRuntimeClient` + `ExternalWorkspaceProvisioner` (`protocolVersion: 1`, canonical `storageRef`, synthetic `/personal/<workspaceId>` <-> canonical host path translation).
3. **Single-Port HTTP + WebSocket Lease Proxy** (`proxyHost:proxyPort`, default `127.0.0.1:8782`)
   - Advertised to Java as a strict HTTP(S) origin (`WORKER_GATEWAY_PROXY_PUBLIC_ORIGIN`, validated by `requireStrictOrigin` with no path prefix, query, fragment, credentials, or trailing slash).
   - Routes both HTTP runtime calls (including `/internal/managed-runtime/v3/attest` bidirectional `mountRoot` translation and `/internal/managed-runtime/v2/publication:*` pull endpoints) and WebSocket terminal upgrades (`GET /internal/managed-runtime/v3/terminal`) strictly by `(X-Qwen-Managed-Lease-Id, Authorization, X-Qwen-Managed-Lease-Epoch)` (plus optional `X-Qwen-Managed-Runtime-Incarnation` / `X-Qwen-Managed-Storage-Revision`). Note that browser-side WebSocket origin/ticket authentication is enforced by Java `TerminalRelayHandshakeInterceptor`; the gateway authenticates the server-to-gateway upgrade via lease headers.

## Verification

```bash
cd packages/worker-gateway
npx tsc --noEmit
npx vitest run
```
