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
  redirect hop (≤3) must be public (loopback/private/link-local/CGNAT/multicast
  rejected, IPv4-mapped IPv6 included — mapped literals are expanded with core
  `ssrfGuard.extractMappedIPv4`, covering the hex form `new URL()` produces
  (`::ffff:7f00:1`) plus dotted and expanded spellings; well-known NAT64
  `64:ff9b::/96` refused, 6to4/Teredo left out as they have no default routes);
  image content types only (SVG excluded); byte cap (10 MiB) on declared and
  streamed bodies; a deadline (10 s) that also bounds DNS; cross-site fetch
  metadata refused; a client disconnect aborts the upstream pull and
  backpressure is honored; `nosniff`, `Content-Disposition: inline`,
  `Cache-Control: private, max-age=300`.
- Frontend: `MarkdownImage` in live mode rewrites remote `http(s)` src to
  `/image-proxy?url=…`; same-origin/data/local images are untouched. On proxy
  failure the existing alt chip remains. Document/export mode is unchanged.
- Copy fidelity: the rendered `<img>` carries `data-markdown-image-src` (the
  original URL); the turndown `image` rule prefers it, so selection copy
  rebuilds the original reference, not the relay URL. The rule mirrors
  turndown's built-in escaping/normalization (alt metacharacters, destination
  spaces/parens, quoted title, empty src yields nothing) so overriding the
  built-in does not regress other images.

## Scope and limits

Process-global route; no workspace/session selector. In remote-daemon mode the
relay runs on the daemon serving the shell. Under a dev server without the
route the proxy 404s and the chip fallback applies. No new setting. The address
check resolves DNS before fetching but does not pin the resolved IP, so a
rebinding resolver could answer public at check time and private at fetch time.
The drive-by surface is the default token-less loopback mode: any web page can
embed `<img src="http://127.0.0.1:<port>/image-proxy?url=…">`, and image loads
carry no `Origin`, so the origin wall does not apply. Cross-site `Sec-Fetch-Site`
is refused to close that surface on browsers that send fetch metadata; legacy
browsers without the header remain exposed to a blind-GET / reachability oracle
(response bytes are not exfiltratable: content-type gate, no CORS headers).
Token-configured deployments block drive-by use with 401. The residual rebinding
window is accepted given those bounds, not because of the bearer alone.

## Acceptance

Unit: SSRF/private/protocol/port/content-type/size/redirect rejection and a
same-origin relay; mapped-loopback/metadata literals (`::ffff:7f00:1`,
`::ffff:a9fe:a9fe`, expanded spelling) and NAT64 rejected on the initial URL and
a redirect hop, public mapped relayed; streamed-cap truncation without
content-length; DNS and upstream stalls aborted at the deadline; cross-site
refused / same-origin allowed; live-mode rewrite + copy fidelity and escaping.
E2E: real daemon + WebKit, assistant markdown with a remote image loads via
`/image-proxy` with `naturalWidth>0` and zero browser requests to the remote host.
