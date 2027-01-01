# Access and security

[English](./qwen-serve-security.md) | [简体中文](./qwen-serve-security.zh-CN.md)

[Daemon mode](./qwen-serve.md) listens on `127.0.0.1:4170` without authentication by default. This page covers everything that changes who can reach the daemon: sharing it from the Web Shell, binding to a network interface, bearer tokens, HTTPS, OAuth sign-in, and the rules the daemon enforces in each mode.

## Allow remote connections from the Web Shell

To connect to a running local daemon from another machine, open its Web Shell
and go to **Settings → Connections → Allow remote connections**. Remote access
is off by default. Turn it on, choose a network interface if prompted, and copy
the displayed address and bearer token into the other Web Shell's connection
form. No extra terminal command or daemon restart is required.

The remote listener serves the same workspaces and sessions as the local
listener. It first uses the same numeric port on the selected interface. If
that address is occupied, choose a different port in advanced settings; Qwen
does not silently change ports or stop another service. HTTP pages on
`localhost` and `127.0.0.1` at any port are allowed. Advanced settings accept
additional exact browser origins, including HTTPS pages.

Turning access off or resetting the token revokes existing remote connections;
local clients and daemon-owned running tasks continue. Re-enabling generates a
new token. The setting is not persisted across daemon restarts. The token is
available only to the authorized local operator. A primary listener already
exposed by explicit startup/proxy configuration is labeled separately and is
not closed by this switch.

The address must be reachable through the network and firewall. HTTP does not
encrypt the token; use a trusted network or configure HTTPS. An HTTPS page
cannot connect to a remote HTTP endpoint. The UI distinguishes authentication,
policy, and mixed-content errors; a generic browser network error cannot
reliably distinguish CORS, certificate, and connectivity failures.

## Bind to a network interface

```bash
qwen serve --hostname 0.0.0.0
```

When neither `--token` nor `QWEN_SERVER_TOKEN` is supplied, a non-loopback listener generates a 128-bit ephemeral bearer (22 URL-safe characters) and prints it once at startup. Explicit flag values take precedence over the environment; on a non-loopback bind an explicitly empty value still fails closed and refuses to boot, while on loopback it shadows `QWEN_SERVER_TOKEN` and leaves the bind in the trusted token-less mode described under `--require-auth`. Default loopback behavior is unchanged.

On wildcard binds, startup lists token-free local/network URLs from actual interfaces and — for the generated token, or for your own token at an interactive terminal — a **secret-bearing QR code** for one labeled private-LAN address. Wildcard enumeration lists only the same private/link-local LAN population Local Control advertises automatically (RFC 1918 / RFC 3927 IPv4, plus fc00::/7 ULA IPv6 on dual-stack binds); `--local-control-address` can opt Local Control into an address outside that set, which this enumeration never prints; the software-interface filter that keeps VPN adapters and container bridges out is a **name heuristic** ([#9158](https://github.com/QwenLM/qwen-code/issues/9158)), not a guarantee, so k8s overlay names (`cbr0`, `cali*`, `vxlan.*`) can slip through. An explicit non-loopback bind instead prints and QRs exactly the address you chose — including a routable one. Inside a container the enumerated address is the container's own interface, so reaching a published port means substituting the host address; a pty-allocated container counts as an interactive terminal, so its logs stay secret-bearing. Scan the QR to open the built-in Web Shell with the bearer in the URL fragment. The browser removes the credential from the URL and keeps it in per-tab `sessionStorage`. Alternatively, open a printed URL and enter the token; missing or expired credentials show a retry form. Generated tokens rotate on restart. `--no-web` omits the QR, and a piped/redirected stdout never re-publishes a stable operator token inside a QR — that case prints a suppression hint naming `--token-qr` plus an address-only QR (the Web Shell asks for the token on arrival) instead; pass `--token-qr` or set `serve.tokenQr` in user, system, or system-defaults settings to print the full token-bearing QR anyway; `--no-token-qr` suppresses the startup quickstart token QR for that run on every quickstart path, including an interactive terminal and a generated token (which still prints as its own plain-text line); it does not govern the Local Control pairing QR, which `--local-control` prints by design. Requesting the QR where none can print — `--no-web`, unresolved Web Shell assets, or a loopback bind — says so on stderr instead of doing nothing silently. Addresses do not imply firewall or NAT reachability; no public IP is discovered automatically.

The built-in Web Shell's same-origin **HTTP** requests work without `--allow-origin`; other browser origins still need that allowlist, and `Origin: null` remains rejected. WebSocket-backed features (terminal, voice) and browsers reaching the daemon through a TLS-terminating reverse proxy still require an explicit `--allow-origin <origin>` entry — forwarded headers are never trusted to establish same-origin. So does any plain-HTTP intermediary that rewrites the `Host` header: nginx's default `proxy_set_header Host $proxy_host` and k8s Ingress both make the daemon see a `Host` that no longer matches the browser's `Origin`. Pass `--allow-origin <origin>` for the origin your browser actually sees, or configure the proxy to forward `Host` verbatim. On a **non-loopback** bind, port translation alone (`docker -p 8080:4170`) needs nothing — the same-origin check compares `Origin` against the forwarded `Host` and never consults the listening port. On the default **loopback** bind it does not: the DNS-rebinding Host allowlist only accepts the daemon's own port, so a port-translating tunnel (`ssh -L 8080:localhost:4170`) is rejected with `403 Invalid Host header` for every request including the shell document, and `--allow-origin` cannot override it — forward the same port (`ssh -L 4170:localhost:4170`) or bind non-loopback. The **Mobile access** pairing QR is built from the scheme and `Host` of the request that asks for it — never from forwarded headers — so behind a TLS-terminating proxy it keeps the daemon's own `http` scheme, and the exchange rejects the phone's `https` page because the invitation is bound to the origin it was issued for. Pair while browsing the daemon's direct address, or enter the token on the phone instead. With OAuth enabled and `allowBearer: false`, the Mobile access pairing QR is intentionally unavailable — open the daemon's `publicOrigin` in the phone browser and sign in with OAuth instead. The bearer grants full daemon API authority, including code execution. Treat terminal tokens and QR captures as secrets. HTTP is unencrypted; the existing `--tls-cert` and `--tls-key` options provide HTTPS with your own certificate.

## Connect to a remote daemon from your Web Shell

To use a remote daemon from the Web Shell on your own machine, enter the remote daemon's origin (for example `https://dev-box.example:4170`) and its bearer token in the connection screen or **Daemon Status**. The remote daemon must allow your local page's origin. A browser tab on a fixed port can list that origin, for example `qwen serve --hostname 0.0.0.0 --allow-origin http://localhost:4170`; the terminal's WebSocket needs that entry too. The **desktop client** is different: it loads its own shell from `http://127.0.0.1:<OS-assigned port>`, so its page origin changes on every launch and no fixed entry can match it. Opt that origin class in explicitly with `--allow-origin http://127.0.0.1:*`, which admits any port on exactly that loopback host for both the REST API and the terminal/voice WebSocket. Prefer it over `*`: `*` admits every browser origin and only covers REST, not the WebSocket gate. The token is kept per tab and per daemon origin and is never reused for another daemon. The sidebar lists workspaces from one selected daemon at a time; switching daemons reloads the page and does not combine local and remote project lists. Use the existing **Add workspace** form to register an absolute path on the selected daemon. A link whose `?daemon=` names an origin this browser has not connected to before is not contacted until you confirm it on the connection screen. Cross-origin connections do not offer the browser-local file bridge, in either standalone or embedded Web Shell. An HTTPS page cannot connect to an HTTP daemon, so serve both over HTTPS outside trusted networks.

Desktop keeps selected **This browser** settings in its local app configuration so that font size, chat width, theme, sidebar groups and panel layout survive port changes. The panel layout includes workspace paths and references to restorable tabs. Live preview URLs, remote connection details and daemon credentials stay outside this preference store. Browser tabs keep their own settings per origin.

## Authentication

For anything beyond loopback, every API request requires a bearer token. Supply a stable one for reusable clients, or start without one and use the ephemeral token the daemon generates and prints:

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
qwen serve --hostname 0.0.0.0 --port 4170
# → uses QWEN_SERVER_TOKEN; generates an ephemeral token if neither token source is supplied
```

Clients then send `Authorization: Bearer <token>` on normal API requests — `$QWEN_SERVER_TOKEN` when you exported one, or the bearer printed at startup when the daemon generated it (that path never sets the env var, so copy the value out of the startup output). `/health` is exempted **only on ordinary loopback binds** so k8s/Compose liveness probes inside the pod don't need credentials. On non-loopback binds (`--hostname 0.0.0.0` etc.) `/health` requires the token with the other normal API routes — otherwise an attacker can probe arbitrary addresses to confirm the daemon's existence. Channel webhook ingress is separate in every mode and uses its configured `x-qwen-webhook-secret` instead of the daemon bearer. Use `/capabilities` to verify your configured token is correct end-to-end:

> **Hardened loopback (`--require-auth`).** The default loopback no-token behavior is fine for a single-user laptop but unsafe on shared dev hosts, CI runners, or multi-tenant workstations where any local user can `curl 127.0.0.1:4170`. Pass `--require-auth` to make the bearer token mandatory on every normal API route — including `/health` and `/capabilities` — even when bound to `127.0.0.1`. Channel webhook ingress remains independently authenticated by `x-qwen-webhook-secret`. Web Shell document and asset routes remain pre-auth; use `--no-web` to remove them. Boot fails when no token source resolves, and on loopback that means `--token`, `QWEN_SERVER_TOKEN`, or `--open-with-auth` — the last installs its own generated token before boot, so `--require-auth --open-with-auth` starts. Generation keys on the `--hostname` spelling: loopback spellings (`127.0.0.0/8`, `localhost`, `::1`, `[::1]`) never generate, while any other spelling — including a DNS name that happens to resolve to loopback — generates an ephemeral bearer that satisfies `--require-auth` and is printed at startup (token-only when the socket bound loopback), rotating on every restart, so pin `--token` or `QWEN_SERVER_TOKEN` for reusable clients. With the flag on, an **unauthenticated** client can't read `/capabilities` to discover that auth is required; the discovery surface is the 401 response body itself. Once authenticated, the `caps.features.require_auth` tag is a post-auth confirmation that the deployment is hardened (useful for audit / compliance UIs):
>
> ```bash
> qwen serve --require-auth --token "$(openssl rand -hex 32)"
> # → /health, /capabilities, /session, … all require Authorization: Bearer …
> curl http://127.0.0.1:4170/health
> # → 401
> curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4170/capabilities | jq '.features | index("require_auth")'
> # → 13   (or whatever index — non-null after authenticating means the tag is present)
> ```

```bash
# Paste the bearer the daemon printed at startup, or your own QWEN_SERVER_TOKEN.
TOKEN='<printed bearer>'
curl -H "Authorization: Bearer $TOKEN" http://your-host:4170/capabilities
# → {"v":1,"mode":"http-bridge","features":[...],"modelServices":[],"workspaceCwd":"/path/to/your-project"}
# Wrong token → 401
```

The token comparison is constant-time (SHA-256 + `crypto.timingSafeEqual`); 401 responses are uniform across "missing header", "wrong scheme", and "wrong token" so a side-channel can't distinguish.

### Authenticated Web Shell launch

For an authenticated single-user launch without manually creating a token, opt in explicitly:

```bash
qwen serve --open-with-auth
```

This loopback-only mode generates a 256-bit bearer token when neither `--token` nor `QWEN_SERVER_TOKEN` supplies one, then gives it to the opened Web Shell as a `#token=` URL fragment. The shell removes the fragment and keeps the credential in that tab's `sessionStorage`; refresh works, but closing the tab or restarting the daemon loses the credential. In CI, SSH, or another environment where auto-open is unavailable, the daemon starts and prints the fragment URL for manual opening. The printed URL is secret-bearing.

The flag is default-off, includes the browser-opening behavior, and requires the Web Shell, built Web Shell assets, and a loopback bind. Bare `qwen serve --open` remains token-less on loopback. In authenticated-open mode, normal API routes reject other local clients without the bearer; static Web Shell assets and loopback `/health` keep their existing pre-authentication behavior unless `--require-auth` is also set. For multiple clients or a reopenable Web Shell, use a stable shared token instead:

```bash
export QWEN_SERVER_TOKEN="$(openssl rand -hex 32)"
qwen serve --open
```

`--open-with-auth` is a CLI-owned convenience, not another daemon token source: it selects `--token` when that option is defined (even if blank), otherwise `QWEN_SERVER_TOKEN`, then trims the selected value and generates only if the result is empty. The daemon does not persist the generated value or export it as `QWEN_SERVER_TOKEN`; the existing internal authenticated-child handoff remains unchanged. The Web Shell stores its browser copy only in the receiving tab's `sessionStorage`; this mode adds no cross-tab or external-client credential discovery mechanism. The token is not independently revocable or tied to a client identity. Possession grants the same daemon authority as any other bearer token. See the [authenticated Web Shell launch design](../design/2026-08-22-serve-open-with-auth.md) and related future work in [#4514](https://github.com/QwenLM/qwen-code/issues/4514).

## HTTPS / TLS

By default the daemon serves plain HTTP. That's fine on `localhost`, but a phone or tablet hitting a LAN IP (`https://192.168.x.x:4170`) is **not** a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts) over `http://` — so browsers block `getUserMedia` (voice input), WebRTC, and other secure-context-only APIs. Pass `--tls-cert` + `--tls-key` to serve the Web Shell over HTTPS and unlock them:

```bash
# 1. Install a local CA and trust it (one-time). The mobile device must
#    also trust this CA — mkcert prints where the root cert lives.
mkcert -install

# 2. Generate a cert for your machine's LAN IP. Add localhost / 127.0.0.1 to
#    the SANs too: with `--open`, the daemon rewrites the browser URL to
#    127.0.0.1, so a cert scoped to only the LAN IP would be rejected with
#    ERR_CERT_COMMON_NAME_INVALID. (mkcert names the output after all hosts.)
mkcert 192.168.1.100 localhost 127.0.0.1

# 3. Start the daemon over HTTPS. Non-loopback binds still require a token,
#    and the browser Origin must be allowed through CORS.
qwen serve \
  --hostname 0.0.0.0 \
  --token "$(openssl rand -hex 32)" \
  --tls-cert "./192.168.1.100+2.pem" \
  --tls-key "./192.168.1.100+2-key.pem" \
  --allow-origin "https://192.168.1.100:4170"
# → qwen serve listening on https://0.0.0.0:4170
```

Notes:

- **Both flags or neither** — boot fails if only one is given (a cert with no key can't start an HTTPS listener).
- **TLS is orthogonal to auth** — HTTPS encrypts the transport; when a bearer token is configured, it gates normal API routes except `/health` on an ordinary loopback bind. Pass `--require-auth` to gate loopback `/health` too. Channel webhook ingress always uses its own shared secret. Non-loopback binds always carry a token with or without TLS — the one you pass, or the ephemeral one the daemon generates and prints at startup.
- **Scope is TLS termination only** — no auto-generation, no ACME / Let's Encrypt. This is a LAN / dev convenience; for internet-facing deployments terminate TLS at a reverse proxy (see the [threat model](#default-deployment-threat-model) below).
- **Channel workers dial the daemon back over `https://`** — so they need to trust the serving certificate too. A self-signed cert (or a fullchain that carries its own root) needs nothing: the daemon injects it into each worker's `NODE_EXTRA_CA_CERTS`. The mkcert flow above is **CA-issued**, so the leaf alone cannot anchor the chain — export `NODE_EXTRA_CA_CERTS="$(mkcert -CAROOT)/rootCA.pem"` in the daemon's launch environment before starting with `--channel`. An operator-set value is _merged_ with the daemon cert, not replaced. Without it the daemon boots green while every channel worker restart-loops on `UNABLE_TO_VERIFY_LEAF_SIGNATURE`; the daemon log names the gap at boot.
- **An IPv6 wildcard bind is dialled back on the loopback this host actually assigns** — `--hostname ::` (or `[::]`) binds an IPv6 socket. (An empty `--hostname` never reaches the listener: boot refuses it as operator error before binding, so a compose file with an unset `HOSTNAME` fails loudly instead of silently wildcarding.) That socket is dual-stack (Node pins `IPV6_V6ONLY=0` on it, so the `net.ipv6.bindv6only` sysctl does not change this), and both loopbacks usually reach it — but a host with no IPv4 at all has only `::1`, while a host that binds `::` yet carries no `::1` on its loopback (for example `net.ipv6.conf.lo.disable_ipv6=1`) has only `127.0.0.1`. Workers are sent to `[::1]` when this host assigns it and to `127.0.0.1` otherwise. A serving certificate for an IPv6 wildcard bind should carry both loopbacks in its SANs (`mkcert localhost 127.0.0.1 ::1` covers it); the boot trust diagnostic inspects the exact URL workers will dial and names the gap. `--hostname 0.0.0.0` is unchanged and still needs `127.0.0.1`.
- **Rotating `--tls-cert` in place needs a daemon restart** — the daemon serves the bytes it read at boot, so until it restarts, respawned workers can load newer contents than the daemon presents and their handshakes fail.

## Built-in third-party OAuth login (GitHub / OIDC / DingTalk / WeChat)

To replace long-lived static bearer tokens in remote browsers with short-lived, revocable `HttpOnly` session cookies (`__Host-qwen_session` over HTTPS), configure built-in OAuth for **GitHub**, any standard **OpenID Connect (OIDC)** identity provider that supports Authorization Code + PKCE and asymmetric JWKS ID tokens, **DingTalk** Open Platform OAuth 2.0, and/or **WeChat** Open Platform Website App QR login.

Configure it either in operator-owned settings (`~/.qwen/settings.json`, under `serve.oauth` — workspace settings are ignored for security) or via a standalone JSON file passed to `--oauth-config <path>` (or `QWEN_SERVE_OAUTH_CONFIG`):

```json
{
  "enabled": true,
  "publicOrigin": "https://daemon.example.com",
  "allowBearer": true,
  "sessionTtlSeconds": 86400,
  "sessionIdleTtlSeconds": 28800,
  "providers": [
    {
      "id": "github",
      "type": "github",
      "label": "GitHub",
      "clientId": "Ov23li...",
      "clientSecretEnv": "QWEN_SERVE_GITHUB_CLIENT_SECRET",
      "allowedSubjects": ["123456"]
    },
    {
      "id": "corp",
      "type": "oidc",
      "label": "Company SSO",
      "issuer": "https://idp.example.com",
      "clientId": "qwen-daemon",
      "clientSecretEnv": "QWEN_SERVE_OIDC_CLIENT_SECRET",
      "allowedSubjects": ["user-sub-1"],
      "allowedEmails": ["alice@example.com"]
    },
    {
      "id": "dingtalk",
      "type": "dingtalk",
      "label": "DingTalk",
      "clientId": "dingxxxxxxxx",
      "clientSecretEnv": "QWEN_SERVE_DINGTALK_CLIENT_SECRET",
      "allowedSubjects": ["unionId_xxxxxxxx"],
      "allowedCorpIds": ["ding9f50xxxx"],
      "corpId": "ding9f50xxxx"
    },
    {
      "id": "wechat",
      "type": "wechat",
      "label": "WeChat",
      "clientId": "wx1234567890abcdef",
      "clientSecretEnv": "QWEN_SERVE_WECHAT_CLIENT_SECRET",
      "allowedSubjects": ["o6_bmasdasdsad6_2sgVt7hMZOPfL"]
    }
  ]
}
```

Register the provider callback URL as `<publicOrigin>/auth/oauth/callback/<provider-id>` (for example `https://daemon.example.com/auth/oauth/callback/github`, `https://daemon.example.com/auth/oauth/callback/dingtalk`, or `https://daemon.example.com/auth/oauth/callback/wechat`), export the secret environment variables referenced by the enabled providers, and launch:

```bash
export QWEN_SERVE_GITHUB_CLIENT_SECRET="..."
export QWEN_SERVE_OIDC_CLIENT_SECRET="..."
export QWEN_SERVE_DINGTALK_CLIENT_SECRET="..."
export QWEN_SERVE_WECHAT_CLIENT_SECRET="..."
qwen serve --hostname 0.0.0.0 --oauth-config /etc/qwen/oauth.json
```

Security posture and options:

- **Fail-closed authorization allowlist** — OAuth authentication proves identity, not host permission. Every provider must list at least one entry in `allowedSubjects` (preferred: immutable GitHub numeric user ID, OIDC `sub`, DingTalk `unionId`, or WeChat `unionid`), `allowedLogins` (GitHub), or `allowedEmails` (OIDC, strictly requiring `email_verified: true`). For DingTalk, `allowedSubjects` (`unionId`) is mandatory (`allowedEmails` and `allowedLogins` are rejected because DingTalk does not attest `email_verified`), visitor accounts (`visitor: true`) are denied, and optional `allowedCorpIds` acts as a strict **AND** organization constraint (automatically requesting the `corpid` scope). For WeChat, `allowedSubjects` (`unionid`) is mandatory (`allowedEmails` and `allowedLogins` are rejected because WeChat does not provide verified email addresses), snapshot accounts (`is_snapshotuser`) are denied, and responses missing `unionid` fail closed. On a first rejected DingTalk or WeChat login, the daemon logs the user's `unionId` / `unionid` server-side so the operator can copy it into `allowedSubjects` without leaking details to the browser.
- **HTTPS required for remote origins** — non-loopback `publicOrigin`, OIDC `issuer`, and optional custom base URLs (`webBaseUrl`, `authBaseUrl`, `apiBaseUrl`) must use `https://`. Redirect URIs are always built from `publicOrigin`, never from forwarded request headers.
- **DingTalk prerequisites** — enable personal contact read permission (`Contact.User.Read`) on the DingTalk app so `GET /v1.0/contact/users/me` returns `unionId`, and register `<publicOrigin>/auth/oauth/callback/<provider-id>` as an allowed redirect URL in DingTalk Open Platform. Optional `corpId` pre-selects an organization on DingTalk's sign-in page (UI hint only; use `allowedCorpIds` for enforcement), and optional `authBaseUrl` / `apiBaseUrl` override the default `https://login.dingtalk.com` and `https://api.dingtalk.com` endpoints for private/Exclusive DingTalk deployments.
- **WeChat Open Platform prerequisites** — create a verified WeChat Open Platform **Website App** (which returns `unionid` via `snsapi_login`), set the app's authorized callback domain to the host of `publicOrigin`, and use `AppID` / `AppSecret` as `clientId` / `clientSecretEnv`. Optional `authBaseUrl` / `apiBaseUrl` override the default `https://open.weixin.qq.com` and `https://api.weixin.qq.com` endpoints for private proxy relays.
- **Same-origin `HttpOnly` sessions + CSRF/CSWSH protection** — browser sessions use `HttpOnly; SameSite=Lax` cookies (`Secure` over HTTPS). Cookie-authenticated mutations require exact same-origin `Origin` / `Sec-Fetch-Site: same-origin`, and Cookie-authenticated WebSocket upgrades require a verified same-origin `Origin`. Only SHA-256 session hashes are persisted (`0600`) under `$RUNTIME_DIR/daemon/oauth-sessions.json`; persisted sessions are ignored when the `publicOrigin` or provider allowlist/client configuration changes.
- **Coexistence with bearer tokens** — `allowBearer` defaults to `true` so CLI, SDK, and channel workers keep using `QWEN_SERVER_TOKEN` while browsers sign in via OAuth (with a collapsible bearer fallback on the login screen). Set `allowBearer: false` to disable bearer authentication on the primary listener; the Web Shell pairing QR/invitation and exchange endpoints are intentionally unavailable in that mode, so **Mobile access** pairing cannot mint device tokens — sign in on the phone with OAuth instead.
- **Session management** — open **Daemon Status** in the Web Shell to view active browser sessions, revoke lost devices, or sign out.

## Default deployment threat model

- **Loopback only** — `127.0.0.0/8`, `localhost`, or `::1`; no auth needed.
- **`localhost` is resolved once, pinned, and verified after listen** — if its actual listener address is outside `127.0.0.0/8` or `::1`, token-less startup closes the listener and fails.
- **`--hostname 0.0.0.0` requires a token** — one is generated when neither token source is supplied; explicitly empty sources still fail closed.
- **`LOOPBACK_BINDS` includes IPv6** — `::1` and `[::1]` count as loopback for the no-token rule.
- **Host header allowlist** — on **loopback** binds the daemon checks `Host:` matches `localhost:port` / `127.0.0.1:port` / `[::1]:port` / `host.docker.internal:port` or the exact bound loopback address and port (case-insensitive per RFC 7230 §5.4) to defend against DNS rebinding. When listening on port 80 or 443, the corresponding port-less forms are also accepted because browsers omit scheme-default ports. This supports the complete IPv4 loopback range (`127.0.0.0/8`) without admitting unrelated Hosts. **Non-loopback binds (`--hostname 0.0.0.0`) intentionally bypass the Host allowlist** — the operator has chosen the surface area, so the bearer-token gate is the sole authentication layer for normal API routes; reverse proxies / SNI / client cert pinning are the operator's responsibility, not the daemon's. If you need Host-based isolation on a non-loopback bind, terminate TLS + check Host at a front proxy.
- **CORS denies any browser Origin by default** — returns `403` JSON. Pass **`--allow-origin <pattern>`** (repeatable) to opt specific browser origins through. Each value is either the literal `*` (any origin — on a **loopback** bind boot refuses if no bearer token is configured, while a non-loopback bind boots because token generation supplies one; `--require-auth` on loopback is recommended for full hardening since `/health` remains pre-auth on loopback by default — note that the Web Shell static assets (`/`, `/assets/*`, `/manifest.webmanifest`, `/sw.js`, `/session/:id`, `/plugins`, `/channels`, `/channel-events`, `/live`, `/scheduled-tasks`, `/pr-watches`, `/goals`, `/artifacts`, and `/settings` document navigations) are mounted before the bearer in every mode and stay pre-auth even under `--require-auth`, so use `--no-web` when the residual browser surface matters) or a canonical URL origin (`<scheme>://<host>[:<port>]`, no trailing slash / path / userinfo). A loopback host may instead use a port wildcard (`<scheme>://<loopback-host>:*`); it requires a configured bearer token (boot refuses without one), matches the scheme and host exactly (`127.0.0.1`, `localhost`, and `[::1]` are distinct entries), and is the only wildcard form apart from the REST-only `*`. On a **loopback** bind without a token, HTTP(S) entries must use a loopback host unless remote OAuth is configured (a non-loopback exact origin then relies on OAuth browser sessions instead of a bearer token); a non-loopback bind always carries a token — supplied or generated — precisely because remotely hosted browser origins can execute code through the operator API as the daemon user. Explicit browser-extension origins retain their tokenless local-automation path. Matched origins receive proper CORS response headers (`Access-Control-Allow-Origin: <echoed>`, `Vary: Origin`, plus standard methods / headers / max-age and exposed `Retry-After`); unmatched origins still get a 403 with the same envelope as the default wall. `caps.features.allow_origin` is advertised conditionally so SDK / webui clients can pre-flight whether the daemon honors cross-origin hits before issuing them. Example: `qwen serve --allow-origin http://localhost:3000 --allow-origin http://localhost:5173`. Loopback self-origin hits (e.g. the Web Shell UI) are unaffected — a separate Origin-strip shim handles them regardless of `--allow-origin`. The built-in remote Web Shell's same-origin **HTTP** requests also work without `--allow-origin`: on a non-loopback primary listener an `Origin` equal to the direct socket scheme plus the normalized `Host` authority is bearer-authenticated and then stripped ahead of the CORS wall, while its existing public static routes stay unauthenticated. Two exclusions still need `--allow-origin` — forwarded headers never establish same-origin trust, so a TLS-terminating reverse proxy's `https` browser origin is not same-origin (and neither is a plain-HTTP intermediary that rewrites the `Host` header, such as nginx's default `proxy_set_header Host $proxy_host` or k8s Ingress; the remedy there is `--allow-origin <origin>` for the origin your browser sees, or a proxy that forwards `Host` verbatim — port translation alone needs nothing, because only the forwarded `Host` is compared, with just the scheme-default `:80`/`:443` stripped), and the WebSocket upgrade routes (terminal, voice) keep a separate CSWSH gate that admits only same-port loopback origins, explicitly allowlisted origins (including loopback port wildcards), and the Local Control listener's own origin; the `*` literal does not apply there.
- **Chrome extension browser automation is separate from framing.** `qwen serve --allow-origin chrome-extension://<id>` lets the extension frame the Web Shell and connect to the daemon. Console/network/screenshot/click tools require an external CDP MCP adapter command: `QWEN_CDP_MCP_COMMAND=/path/to/cdp-mcp-adapter qwen serve --allow-origin chrome-extension://<id>`. The main CLI package does not bundle a browser automation adapter; clients can check `caps.features.includes('browser_automation_mcp')` before presenting those tools as available.
- **A spawned `qwen --acp` child receives its owning runtime's effective environment.** The daemon freezes a process-env base, applies that workspace's settings/env-file overlay to a runtime-local snapshot, and never writes the overlay back to `process.env`; same-named keys in another runtime do not cross over. `QWEN_SERVER_TOKEN` is scrubbed before spawn because the agent does not need the daemon bearer. Loader-affecting variables (`NODE_OPTIONS`, `npm_config_node_options` and npm's config-file redirects, `NODE_PATH`, `OPENSSL_CONF`, `NODE_REPL_EXTERNAL_MODULE`, `npm_config_node_gyp`, `npm_config_init_module`, `LD_PRELOAD`, `LD_AUDIT`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `ZDOTDIR`, exported bash function definitions `BASH_FUNC_*`) are likewise never passed to session subprocesses — the daemon scrubs them from its own `process.env` and from the frozen base env that session-hosting children spawn with (the base env keeps them only under the `DEV=true` harness, whose `.ts` entries still need the tsx loader), and `.env` / `settings.json` `env` sources reject them (see [settings](./configuration/settings.md)); this applies to every session the daemon hosts. Base credentials such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `QWEN_*`, and `DASHSCOPE_API_KEY` otherwise pass through unless the runtime overlay changes them. **This is intentional, not a sandbox.** The agent runs as the same UID with shell-tool access, so anything in `~/.bashrc`, `~/.aws/credentials`, or `~/.npmrc` is reachable by prompt injection regardless. Environment isolation between runtimes is not an operating-system security boundary; do not run `qwen serve` under an identity that has credentials you would not trust the agent with.
- **Agent text reads are child-local and follow the regular CLI permission rules, not the workspace filesystem boundary.** Direct `read_file` can reach host text paths outside every registered workspace: external paths default to confirmation, and allow rules or approval modes may approve them automatically. Approved reads use the configurable CLI output limits rather than the workspace filesystem's returned-output, full-snapshot, and large-text scan caps. This applies to every shared text-read consumer, so the pre-reads performed by write, edit, notebook, sed, and artifact operations lose those caps together with the workspace filesystem's read audit, symlink rejection, and read-side TOCTOU protections — see [the read design](../design/daemon-local-text-reads.md) for the exact list. Because a confirmation payload is built by reading the file, an out-of-workspace diff is fanned out to **every** attached SSE subscriber before anyone approves it — in the interactive CLI that content is seen only by the person at the terminal. Treat authenticated daemon clients as the same security principal. HTTP filesystem routes remain workspace-scoped and agent discovery-tool behavior is unchanged.
- **Approved final writes from built-in text tools have a narrow same-host route.** `write_file`, `edit`, `notebook_edit`, and the shell tool's simulated sed editor attach internal provenance only after the existing permission policy allows execution. Their final ACP text write can therefore target an absolute path outside the owning workspace without a second confirmation; allow rules, AUTO/AUTO_EDIT and YOLO behave like the CLI, while rejection, Plan, Hook/Guard refusal and pre-execution cancellation do not send the final write. Cancellation after a tool has already entered a non-cancellable filesystem operation keeps that tool's existing behavior. Workspace targets still use WFS. External targets use a daemon host writer with the same trust snapshot, 5 MiB encoded limit, leaf-symlink rejection, canonical path lock, atomic rename, mode preservation, `0600` new-file mode by default (configurable — see [New-file mode for agent text writes](./qwen-serve-config.md#new-file-mode-for-agent-text-writes)), generation guard and filesystem audit. HTTP writes, generic or unmarked ACP writes, injected bridge/workspace-registry/factory integrations and arbitrary shell redirection do not receive this exception. See [the external-write design](../design/daemon-external-tool-text-writes.md).
- **Per-subscriber bounded SSE queues** — a slow client that overflows its queue gets a `client_evicted` terminal frame and is closed; one stuck consumer can't pin the daemon.
- **Per-session prompt admission cap** — defaults to 5 accepted-but-unsettled prompts per session. A buggy client cannot enqueue unbounded prompt promises or temporary SSE waits for one session.
- **Graceful shutdown** — SIGINT/SIGTERM drain the agent children before closing the listener (10s deadline per child).

> ⚠️ **Permission votes are session-scoped — plus a standing shared-bearer caveat.** Prefer `POST /session/:id/permission/:requestId`: it routes to the runtime that owns the named live session and never falls back to the primary bridge — new multi-workspace integrations should always use this route (pre-flight `caps.features.session_permission_vote`). The legacy process-global `POST /permission/:requestId` remains for older single-workspace clients: it is primary-bound and `404`s for a session owned by another registered runtime — the same body as a lost vote under the default `first-responder` policy — so a `404` there does not by itself mean the request was already answered. Route table: [daemon REST API reference](../developers/daemon-rest-api-reference.md#permissions). Standing caveat: every client holding the bearer token is the same security principal — don't run `qwen serve` behind a bearer shared with untrusted parties.
>
> ⚠️ **Known limit — `POST /session/:id/prompt` body capped at 10 MB.** Multimodal prompts containing images / PDFs / audio that exceed 10 MB will fail at body-parse time before route logic runs (no streaming, no mid-upload abort). Workaround: shrink the content client-side, or pass a path reference and let the agent read the file via `readTextFile`.
>
> **Phantom SSE connections behind NAT — bounded by default.** A client
> that vanishes WITHOUT a TCP RST (e.g. a NAT box silently dropping idle
> flows) or simply stops reading keeps its socket "alive" at the kernel
> level. Three default-on layers bound the damage:
>
> 1. **Writer-stall reaper** — on the REST session event stream
>    (`GET /session/:id/events`), the 15s heartbeat keeps attempting
>    writes; once the kernel send buffer fills, the write stalls on
>    `drain`, and a stream stalled longer than the budget (default 60s,
>    [`--writer-idle-timeout-ms <n>`](./qwen-serve-config.md#deadlines-and-writer-idle-timeout)
>    to override) gets a terminal `client_evicted` frame with
>    `reason: 'writer_idle_timeout'` and is force-closed (RST, so the
>    listener slot is released even against a zero-window peer). Healthy
>    idle streams whose heartbeats keep flushing are never evicted, at
>    any budget.
> 2. **TCP keepalive** — every accepted socket on the primary,
>    local-control, and remote-access listeners enables keepalive with a
>    30s idle delay, letting the kernel reap half-open connections whose
>    peer vanished while the socket sits idle.
> 3. **SSE admission cap** — `--max-sse-connections` (default 80% of the
>    listener cap) rejects overflow streams with `503` + `Retry-After`
>    BEFORE they can occupy every `server.maxConnections` slot, so
>    `/health` and the Web Shell stay reachable even under saturation.
>    The cap covers every long-lived stream surface: the REST session
>    event stream, agent session-events, session/workspace generation,
>    artifact-library and side-question streams, the hosted-harness
>    event handler, and the ACP SSE/WebSocket transports. Each pairing
>    listener (local-control / remote-access) is additionally clamped at
>    80% of its own 64-socket budget (51 streams), so a LAN fleet cannot
>    take the pairing surface down either.
>
> Scope: the writer-stall reaper (layer 1) covers the REST session event
> stream only; the other surfaces end with their own lifecycles (the
> generator completes, ACP idle-TTL reaps, heartbeats keep flushing) and
> are bounded by the shared cap meanwhile. A peer that stops reading
> stalls writes on those surfaces with no reaper to reclaim the slot: the
> stream holds its share of the cap until its lifecycle ends or shutdown
> force-closes it, so a stalled non-REST fleet can consume headroom the
> reaper would reclaim on REST; the shared cap bounds how many such slots
> can exist at once. Occupancy is reported twice:
> `restSseActive` stays the REST event surface alone, while
> `runtime.transport.streamOccupancy` (total, by surface, by listener)
> and deep-health `connectedClients` cover every surface against the
> same cap (`limits.maxSseConnections`,
> `limits.maxSseConnectionsPerListener`, `connectedClientsMax`). The
> per-session EventBus subscriber cap (64) and the per-mount ACP
> connection cap remain as additional protocol-level bounds.
>
> Operators on networks that swallow RSTs can tighten the reaper budget
> (e.g. `30000`); the capability tag `writer_idle_timeout` is advertised
> when an explicit flag value is set.
