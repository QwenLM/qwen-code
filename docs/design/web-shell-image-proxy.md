# Display remote images in Web Shell via a same-origin proxy

[English](web-shell-image-proxy.md) | [简体中文](web-shell-image-proxy.zh-CN.md)

## Problem

The Web Shell HTML ships `Content-Security-Policy: img-src 'self' data: blob:`
(`packages/cli/src/serve/web-shell-static.ts`). Remote `https:` images in
assistant markdown therefore never load in the browser; `MarkdownImage`
degrades to an alt-text chip. Tables show the chip inside cells. The image
host and the network are fine — the CSP deliberately blocks remote loads.

## Design

Relay remote images through the daemon so the browser only loads same-origin
bytes, which the existing CSP already permits. No CSP change.

- Backend: `GET /image-proxy?url=<encoded>` (`routes/image-proxy.ts`), mounted
  after `bearerAuth` and NOT added to the pre-auth static allowlist, so it
  inherits the daemon's standard bearer policy (a loopback listener with no
  configured token is locally trusted, exactly like every other API route).
  Guards: http/https
  on port 80/443 only; no URL credentials; every resolved address and every
  redirect hop (≤3) must be public, and the validated addresses are pinned to
  the upstream socket through an undici `Agent` connect lookup (one pinned
  dispatcher per validated hop) so validation and connect share a single DNS
  resolution; the multi-address (`options.all`) branch yields the full validated
  set so happy-eyeballs fallback survives without widening the pinned host
  (delegates core `ssrfGuard.isBlockedAddress`,
  `extractMappedIPv4`, and `expandIPv6Groups`, adding loopback and reserved
  IPv4 ranges `192.0.0.0/24` (Oracle Cloud metadata `192.0.0.192`, NAT64
  discovery `192.0.0.170`), `192.0.2.0/24`, `192.88.99.0/24` (6to4 relay
  anycast), `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `>=224` while
  keeping `192.0.0.0/24` narrow so public `192.0.64.0/18` hosts stay reachable;
  mapped IPv6 covers the hex form `new URL()` produces (`::ffff:7f00:1`) plus
  dotted and expanded spellings; non-mapped IPv6 is restricted numerically to
  Global Unicast `2000::/3` excluding 6to4 (`2002::/16`), the `2001::/23`
  reserved block (Teredo `2001::/32`, benchmarking `2001:2::/48`, ORCHID
  `2001:10::/28` & `2001:20::/28`, `2001:1::/32`, `2001:3::/32`), documentation
  (`2001:db8::/32`), and `3fff::/20` — mirroring `packages/network-policy` —
  which also rejects `::/96`
  (IPv4-compatible), NAT64 (`64:ff9b::/96` & `64:ff9b:1::/48`), site-local
  (`fec0::/10`), ULA, link-local, and multicast); image content types only (SVG
  excluded); byte cap (10 MiB) on declared and streamed bodies; a 10 s
  acquisition deadline raced against DNS lookup, redirects, and upstream
  headers (Node 22's `dns.promises.lookup` ignores `AbortSignal`, so the race
  bounds request latency even though the underlying libuv `getaddrinfo` call
  cannot be cancelled once started), switching to a progress-resetting idle
  timeout once 200 headers are sent so slow-but-progressing links can deliver
  large images while stalled readers still terminate; cross-site fetch metadata
  refused; a client disconnect aborts the upstream pull and backpressure is
  honored (draining wakes on drain, disconnect, or idle timeout without
  accumulating listeners); debug rejection logs redact URL `userinfo` via
  URL parsing plus shared `redactUrlCredentials`; `nosniff`,
  `Content-Disposition: inline`, `Cache-Control: private, max-age=300`.
- Frontend: `MarkdownImage` rewrites remote `http(s)://` src to
  `/image-proxy?url=…` **only in `interactive` renderMode** (the daemon-served
  chat surface carrying the shell CSP); embedded `readonly` transcripts,
  `document`/export mode, and same-origin/data/local images are untouched. On
  proxy failure the existing alt chip remains.
- Managed gateway: `managed-web-serve.ts` mounts the same lazy route after its
  mandatory `bearerAuth`, so authenticated clients reach `/image-proxy` instead
  of a dead 404. Plain `<img>` loads cannot carry a bearer, and the gateway
  mandates a token, so the Managed Web Shell transcript's remote images (like
  every token-configured surface, including daemon token mode) still fall back
  to the alt chip; the mount keeps the route available and consistent with the
  daemon for authenticated callers.
- Copy fidelity: the rendered `<img>` carries `data-markdown-image-src` (the
  original URL); the turndown `image` rule prefers it, so selection copy
  rebuilds the original reference, not the relay URL. The rule mirrors
  turndown's built-in escaping/normalization (alt metacharacters, destination
  spaces/parens, quoted title, empty src yields nothing) so overriding the
  built-in does not regress other images. The sibling `imageFallback` rule (the
  alt chip shown when the relay fails) applies the same escaping, so a reply
  copies identically whether or not the relay succeeded.

## Scope and limits

Process-global route; no workspace/session selector. In remote-daemon mode the
relay runs on the daemon serving the shell. Under a dev server without the
route the proxy 404s and the chip fallback applies. No new setting. The address
check resolves DNS once and pins every validated address to the upstream socket
through an undici connect lookup (one pinned dispatcher per validated hop; the
multi-address branch yields the full validated set for happy-eyeballs
fallback), so a rebinding resolver cannot answer public at check time and
private at connect time. The drive-by surface is the default token-less
loopback mode: any web page can embed
`<img src="http://127.0.0.1:<port>/image-proxy?url=…">`, and image loads
carry no `Origin`, so the origin wall does not apply. Cross-site `Sec-Fetch-Site`
is refused to close that surface on browsers that send fetch metadata; legacy
browsers without the header remain exposed to a blind-GET / reachability oracle
(response bytes are not exfiltratable: content-type gate, no CORS headers).
Token-configured deployments block drive-by use with 401. The end-to-end
rebinding exchange is not wire-reproduced in tests (it needs a controlled
authoritative resolver); the pin is witnessed by a real-socket connect to a
hostname system DNS cannot resolve, by per-hop dispatcher freshness, and by a
real public-image relay through both the daemon and the Managed gateway. The
pinned dispatcher is a plain undici `Agent`, so it bypasses Node's
`NODE_USE_ENV_PROXY` env-proxy global dispatcher: on hosts whose egress requires
that proxy the relay uses direct egress instead. Loopback and local development
are unaffected; composing `EnvHttpProxyAgent` with a proxy-host fallthrough
would restore proxy routing but reopens the rebinding window on the proxied
path (the proxy resolves the target), so strict pinning wins today. The
reserved-range list mirrors `packages/network-policy` today but is maintained
locally (the route tolerates plain `http:` and must reject loopback, which the
shared policy does not); consolidating both into one http-tolerant public
predicate is future work, so a range added only to `network-policy` later would
need a matching update here.

## Acceptance

Unit: SSRF/private/protocol/port/content-type/size/redirect (`redirect: 'manual'`)
rejection and a same-origin relay; every IPv4 non-public clause (including
`192.0.0.192` metadata and `198.18.0.1` benchmarking, with public `192.0.78.1`
relayed), mapped-loopback/metadata literals (`::ffff:7f00:1`,
`::ffff:a9fe:a9fe`, expanded spelling) plus NAT64 (well-known & local), 6to4,
IPv4-compatible, Teredo, site-local, and documentation IPv6 rejected on default
ports and redirect hops, public IPv6 and public mapped relayed; `createServeApp`
mount placement behind `bearerAuth` (401 unauthenticated / wrong bearer, 400
private with valid bearer); streamed-cap truncation without content-length;
signal-ignoring slow DNS and stalled upstream fetch aborted at the deadline;
debug rejection logs redact URL userinfo (including whitespace and malformed
hosts); TCP socket backpressure, drain-wait idle timeout, and slow-but-progressing
delivery past `timeoutMs`; cross-site refused / same-origin allowed;
`interactive` rewrite, `readonly` untouched, scheme-only `https:foo` untouched,
plus copy fidelity and escaping. Pinned connect: `createPinnedLookup` yields
only validated addresses and refuses other hostnames with `ENOTFOUND`, returning
the full validated set in the multi-address branch; a redirect hop re-pins to
its own validated address and refuses the previous hop's hostname; a real
undici `Agent` with the pinned lookup reaches a local server for a hostname
system DNS cannot resolve; aborting the request signal tears down the pinned
upstream pull; each validated hop receives a fresh dispatcher. Managed gateway:
the route sits between `bearerAuth` and the catch-all 404 (401 unauthenticated /
wrong bearer, 400 private and 403 cross-site with the browser token, control
plane untouched).
E2E: real daemon + WebKit, assistant markdown with a remote image loads via
`/image-proxy` with `naturalWidth>0` and zero browser requests to the remote host;
real Managed gateway relays a public image with the browser token (200,
`image/png`, `nosniff`) and refuses unauthenticated / private / cross-site probes.
