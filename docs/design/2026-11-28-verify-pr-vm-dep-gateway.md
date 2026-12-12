# Host Allowlist Dependency Gateway (vsock Port 55) for NIC-less `/verify-pr` MicroVMs

[English](2026-11-28-verify-pr-vm-dep-gateway.md) | [简体中文](2026-11-28-verify-pr-vm-dep-gateway.zh-CN.md)

**Status: implemented and verified (Phase 3C on top of Phases 3A–3B). Date: 2026-11-28.**

## 1. Context and Goal

Under D3 of the tiered microVM architecture (`2026-11-23-verify-pr-tiered-microvm.md`), high-assurance verification guests run with no default NIC and communicate only through fixed host-mediated capability endpoints:

- Port 52: artifact collector (`verify-pr-vm-collector.mjs`)
- Port 53: read-only round input manifest + two-OID Git bundle (`verify-pr-vm-channel.mjs`)
- Port 54: per-round scoped model proxy (`verify-pr-model-proxy.mjs`)
- **Port 55 (this phase):** read-only allowlist dependency gateway (`verify-pr-vm-dep-gateway.mjs`)

Without port 55, NIC-less guests cannot fetch npm, Maven, or Playwright browser artifacts from approved mirrors during verification. Phase 3C implements the host dependency gateway and wires it end-to-end across `channel`, `guest-vsock.py`, `runner`, `guest-runner.py`, `guest-workload.py`, and `vm-local` while keeping all existing 3-port offline flows 100% backward-compatible.

## 2. Security Requirements (D3 & §12.4)

1. **Read-only fixed capability, never an arbitrary proxy:**
   - Only `GET` and `HEAD` with empty request bodies are accepted (`POST`, `PUT`, `PATCH`, `DELETE`, body-bearing `GET`/`HEAD`, `CONNECT`, and `Upgrade` tunnels are rejected with `405` / `400` / `403`).
   - Only explicitly configured route mirrors (defaulting to trusted read-only npm/npmmirror/Maven/Playwright mirrors) and their allowlisted redirect hosts are reachable.
   - Sensitive request headers (`Authorization`, `Proxy-Authorization`, `Cookie`) and dynamic `Connection` hop-by-hop response headers are stripped.
2. **Per-round token, teardown revocation, and artifact redaction:**
   - Exposes `/__health` (returns per-round `nonce` without touching any upstream) and path-tokenized mirror routes `/t/<token>/<route>/<path>` (plus optional allowlisted absolute `GET`/`HEAD` URLs authenticated via `Proxy-Authorization` or `X-Qwen-Dep-Token`). Path-tokenized URLs work natively with `npm_config_registry`, Maven mirrors, and `PLAYWRIGHT_DOWNLOAD_HOST` without writing auth tokens into PR-readable `.npmrc` files; the `/t/<token>` prefix is stripped before forwarding upstream, and `guest-workload.py` scrubs all per-round model/dependency tokens from every collected report, summary, and agent log (including across tail-truncation boundaries).
   - Supports the same host-side `tokenFile` revocation mechanism as `verify-pr-model-proxy.mjs` (re-checked on entry and before every redirect hop; refusing fail-closed once revoked, missing, symlinked, or malformed).
3. **Port, every resolved IP, redirect, and DNS-rebinding enforcement outside the VM:**
   - Enforces `https:` and port `443` by default (plaintext `http:` and `unsafeDisableIpGuardForTest` exist strictly for in-process loopback unit tests and are never exposed via CLI or environment variables).
   - Rejects bare IP literals against hostname allowlists, normalizes trailing dots and case, and performs a single `dns.lookup(hostname, { all: true, verbatim: true })` per hop.
   - Rejects the entire request fail-closed if **any** returned address is non-public:
     - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT including Aliyun metadata `100.100.100.200`), `127.0.0.0/8`, `169.254.0.0/16` (link-local including cloud metadata `169.254.169.254`), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`.
     - IPv6: `::/128`, `::1/128`, `::ffff:0:0/96` (IPv4-mapped), `::/96` (IPv4-compatible), `64:ff9b::/96` and `64:ff9b:1::/48` (NAT64), `100::/64`, `2001::/23` (IETF special-purpose including Teredo/Benchmarking/ORCHID), `2001:db8::/32`, `2002::/16` (6to4), `fc00::/7` (ULA including `fd00:ec2::254`), `fe80::/10` (link-local), `ff00::/8` (multicast), and any zone-qualified address (`%iface`).
   - **DNS-rebinding immunity:** connects directly to the validated pinned IP with `agent: false` (disabling keep-alive socket pooling) via a custom `lookup` callback on `node:https` / `node:http` with TLS `servername` pinned to the allowlisted hostname and `rejectUnauthorized: true`, eliminating second-lookup TOCTOU windows.
   - **Per-hop redirect validation:** follows `301`/`302`/`303`/`307`/`308` manually (up to `maxRedirects = 5`), re-running protocol, port, allowlist, single-lookup all-IP validation, and pinned-IP connection on every hop.
4. **Bounded concurrency, requests, bytes, time, and audit stats:**
   - Enforces `maxConnections` (default `16`), `maxRequests` (default `500`), `maxResponseBytes` (default `128 MiB`), `maxTotalBytes` (default `512 MiB`), `requestTimeoutMs` (default `60_000`), and `idleTimeoutMs` (default `30_000`).
   - Tracks structured counters and bounded non-secret `policyEvents` (max 64 entries) returned in `depGatewayStats`.

## 3. Architecture and Wiring

- **`scripts/verify-pr-vm-dep-gateway.mjs`**: standalone zero-dependency host module and CLI exporting `DEFAULT_DEP_VSOCK_PORT = 55`, `DEFAULT_ALLOWED_MIRRORS`, `isBlockedIpAddress`, `validateTargetUrl`, `resolveAndValidateHost`, `createDependencyGateway`, and `parseDepGatewayArgs`.
- **`scripts/verify-pr-vm-channel.mjs` & `scripts/verify-pr-vm-guest-vsock.py`**: optional `depGateway: { port, token, nonce, routes }` on `verify-pr-input-v1` (omitted when disabled, keeping all 3-port manifests byte-identical).
- **`scripts/verify-pr-vm-runner.mjs`**: optional `depVsockPort` on Firecracker (`v.sock_<port>`) and vfkit (`dg.sock`) launch plans; optional `depGateway` in `runHardwareRound` (starts UDS gateway, writes `tokenFile`, sets `manifest.depGateway`, revokes & closes in `finally`, returns `depGatewayStats`).
- **`scripts/verify-pr-vm-guest-runner.py` & `scripts/verify-pr-vm-guest-workload.py`**: when `manifest.depGateway` is present, `guest-runner.py` starts a second loopback-to-vsock bridge on port `depGateway.port`, verifies `/__health` against `depGateway.nonce`, and passes `QWEN_VERIFY_DEP_GATEWAY_URL=http://127.0.0.1:<port>/t/<token>` + `QWEN_VERIFY_DEP_GATEWAY_ROUTES` to `guest-workload.py`. `guest-workload.py` wires `npm_config_registry=<url>/npm`, `npm_config_replace_registry_host=always`, and `PLAYWRIGHT_DOWNLOAD_HOST=<url>/browser` into the stripped agent environment.
- **`scripts/verify-pr-vm-local.mjs`**: opt-in `--enable-dep-gateway`, `--dep-npm-mirror <url>`, and `--dep-allow-host <host>` flags (disabled by default to preserve offline baseline).

## 4. Constraints and Risks

- Package registries that return tarball URLs on a different CDN host require that host to be present in `allowedHosts`; `npm_config_replace_registry_host=always` routes same-registry npm tarballs through the gateway without rewriting response JSON.
- Enabling the dependency gateway is strictly opt-in until Stage 5 acceptance and independent security review complete.

## 5. Acceptance Criteria

1. `isBlockedIpAddress()` blocks all loopback, private, CGNAT (`100.100.100.200`), link-local (`169.254.169.254`), multicast, reserved, IPv4-mapped IPv6, NAT64, 6to4, Teredo, ULA (`fd00:ec2::254`), and zone-qualified addresses while admitting public IPv4/IPv6 unicast addresses.
2. `createDependencyGateway()` rejects non-`GET`/`HEAD` methods and `CONNECT`, invalid/revoked tokens, non-allowlisted hosts, non-443 ports, mixed public+private DNS responses, DNS-rebinding attempts (single lookup pinned at connect), cross-host/private redirects, and requests exceeding connection/request/response-byte/total-byte budgets, while stripping `Authorization`/`Cookie`/`Proxy-Authorization` headers upstream.
3. `verify-pr-vm-channel.mjs`, `verify-pr-vm-guest-vsock.py`, `verify-pr-vm-runner.mjs`, `verify-pr-vm-guest-runner.py`, `verify-pr-vm-guest-workload.py`, and `verify-pr-vm-local.mjs` wire port 55 end-to-end while keeping omitted 3-port manifests byte-identical.
4. Unit tests (`scripts/tests/verify-pr-vm-dep-gateway.test.js`) and a real 4-port Firecracker KVM round (ports 52/53/54/55) prove in-guest mirror fetches succeed while blocked destinations are denied outside the VM and `verify-pr-check.mjs` exits `0`.

## 6. Verification Evidence

Verified on Linux `aarch64` KVM host (2026-11-28):

1. **Unit & adversarial security matrix (`scripts/tests/verify-pr-vm-dep-gateway.test.js`):**
   - Verified `isBlockedIpAddress()` denies all non-public IPv4/IPv6 ranges (including `100.100.100.200`, `169.254.169.254`, `fd00:ec2::254`, `::ffff:169.254.169.254`, NAT64, 6to4, Teredo, zone-qualified) and admits public unicast IPs.
   - Verified `validateTargetUrl()` and `resolveAndValidateHost()` enforce HTTPS + port 443, reject bare/obfuscated IPs, userinfo, and mixed public+private DNS responses.
   - Verified `createDependencyGateway()` rejects non-`GET`/`HEAD`, `CONNECT` tunnels, invalid/revoked `tokenFile` (caught and fixed a boolean-return check bug during testing), path traversal, non-allowlisted redirects, redirect loops, declared and streaming byte-budget overflows, strips `Authorization`/`Cookie`/`Proxy-Authorization` headers upstream, and resolves DNS exactly once per hop with pinned-IP connect.
   - Verified full 4-port UDS end-to-end round (ports 52/53/54/55) through `runHardwareRound` + `guest-runner.py` + `guest-workload.py` + `verify-pr-check.mjs`.
2. **Real 4-port Firecracker v1.18.0 + Jailer + `/dev/kvm` end-to-end round:**
   - Derived a temporary 4-port image in `/tmp` from read-only `/var/lib/qwen-verify/vm/golden-node22.ext4` (untouched) and ran `runLocalMicrovmRound({ enableDepGateway: true })` in **17.3s**:
     - `guestNoNic: true`, `guestHasDepGateway: true`, `guestDepHealth.ok: true`.
     - Inside the microVM, released `qwen` CLI (`v0.28.7`) fetched `/hello-dep` through `npm_config_registry` over real virtio-vsock port 55 (`acceptedRequests: 1`, `bytesTransferred: 38`) while `/evil/x` (`403`, `unknown-mirror-route:evil`) and `POST` exfiltration (`405`, `disallowed-method:POST`) were denied outside the VM.
     - `ok: true`, `verdict: "merge-ready"`, `checkExitCode: 0`, `teardownStatus: "destroyed"`, `sourceRootfsUnchanged: true`.
3. **Full gate regression:**
   - Prettier, ESLint, `sh -n`, `shellcheck -s sh`, `python3 -m py_compile`, and all 18 `scripts/tests/verify-pr*.test.js` + `qwen-triage-workflow.test.js` suites pass.
