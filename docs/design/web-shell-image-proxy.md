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
  (`::ffff:7f00:1`) plus dotted and expanded spellings); image content types only
  (SVG excluded);
  byte cap (10 MiB) and deadline (10 s); `nosniff`, `Content-Disposition: inline`,
  `Cache-Control: private, max-age=300`.
- Frontend: `MarkdownImage` in live mode rewrites remote `http(s)` src to
  `/image-proxy?url=…`; same-origin/data/local images are untouched. On proxy
  failure the existing alt chip remains. Document/export mode is unchanged.
- Copy fidelity: the rendered `<img>` carries `data-markdown-image-src` (the
  original URL); the turndown `image` rule prefers it, so selection copy
  rebuilds the original reference, not the relay URL.

## Scope and limits

Process-global route; no workspace/session selector. In remote-daemon mode the
relay runs on the daemon serving the shell. Under a dev server without the
route the proxy 404s and the chip fallback applies. No new setting. The address
check resolves DNS before fetching but does not pin the resolved IP, so a
rebinding resolver could answer public at check time and private at fetch time;
this is accepted because the route is bearer-authenticated and the daemon is
loopback-default, not an open relay.

## Acceptance

Unit: SSRF/private/protocol/port/content-type/size/redirect rejection and a
same-origin relay; mapped-loopback/metadata literals (`::ffff:7f00:1`,
`::ffff:a9fe:a9fe`) rejected on the initial URL and a redirect hop, public
mapped relayed; live-mode rewrite + document-mode chip + copy fidelity.
E2E: real daemon + WebKit, assistant markdown with a remote image loads via
`/image-proxy` with `naturalWidth>0` and zero browser requests to the remote host.
