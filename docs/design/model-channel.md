# Composer model channels

[English](model-channel.md) | [简体中文](model-channel.zh-CN.md)

## Problem and scope

The main and split composers discard route metadata. Identical names hide different services. Preserve the selector and configured name, adding a local alias and short key to selector rows and recent evidence to picker rows; grouping and favorites stay in the picker. No default changes, probes or failover.

## Design

- ACP forwards a callback through the shared loop, `LlmClient` and `Turn` for session sends only. Core `llm-chat.ts` tracks each primary dispatch attempt and commits success only after response validation; invalid-stream or protocol failures downgrade that attempt to failure. Use the request snapshot, never a later selection or the response model. Exclude fallback sends, side queries, cancelled and interrupted calls. Count each generator call, including retries issued by the client retry loop; retries hidden inside one provider SDK call are not split. Tool failures are not observations; model calls that continue after tool results are.
- CLI provider catalogs and ACP model metadata publish `channelKey`, a SHA-256 digest of auth type, model, configured route endpoint (or runtime snapshot endpoint) and key source name, never transmitting the raw API key or address. Endpoint overrides resolve to the selected route identity so aliases and samples stay stable across switches; requests that cannot be attributed to a catalog route report no sample. The ACP session sends only that key, timestamp, attempt ID, success and optional TTFT via `session_info_update`. Unknown or mismatched identities get no inferred samples.
- Web Shell session mappers feed a page-local rolling window (30 minutes, 20 attempts per key, 128 keys), measured from page receive time so browser/daemon clock skew does not discard samples. Deduplicate recent replay by attempt ID within a bounded per-key set. Show sample count, success rate from 3 attempts and mean measured first-token time on successful calls; missing timings are not zeros. A short key distinguishes routes without displaying addresses. `ModelChannel` offers a browser-local alias stored by digest, separate from selection and provider settings, and the picker search matches it; aliases are capped at 128 entries per origin, evicting the oldest stored entries on write. Managed and older servers without metadata retain existing rows.
- Web Shell Settings → UI exposes `ui.showModelChannels` (off by default). When off, the picker, toolbar and dialogs show plain rows: no channel fingerprint, alias editor/search or observations. When on, the surfaces above are shown and the toggle applies without reload. Model requests and passive channel metadata stay unchanged either way.

## Risks and acceptance

Exact configuration differences may split history; prefer this over mixing services. The digest is deterministic and unsalted: it never transmits raw addresses or credentials, but a low-entropy endpoint can be guessed and verified offline, including userinfo or query values embedded in a configured endpoint, so treat it as an opaque local comparison key rather than a secrecy boundary. Statistics are page-local and may be lost on reload; saved aliases persist and open views refresh them on storage updates. Browser profiles sharing an origin share aliases. Verify same-name routing, replay, expiration, cancellation, privacy, mobile and desktop, with loopback providers and component tests. No open protocol decisions.
