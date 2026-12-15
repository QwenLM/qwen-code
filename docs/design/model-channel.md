# Composer model channels

[English](model-channel.md) | [简体中文](model-channel.zh-CN.md)

## Problem and scope

The main and split composers discard route metadata. Identical names hide different services. Preserve the selector and configured name, adding a local alias and recent evidence to native rows only. No grouping, favorites, default changes, probes or failover.

## Design

- ACP forwards a callback through the shared loop, `LlmClient` and `Turn` for session sends only. Core `llm-chat.ts` scopes existing generator observations at primary dispatch, not at turn completion. Use the request snapshot, never a later selection or the response model. Exclude fallback sends, side queries, cancelled and interrupted calls. Count generator attempts including outer retries, not internal HTTP retries. Tool results are not observations.
- CLI provider catalogs and ACP model metadata publish `channelKey`, a SHA-256 digest of auth type, model, endpoint and key source name, never the API key. The ACP session sends only that key, timestamp, attempt ID, success and optional TTFT via `session_info_update`. Unknown or mismatched identities get no inferred samples.
- Web Shell session mappers feed a page-local rolling window (30 minutes, 20 attempts per key, 128 keys). Deduplicate replay by attempt ID. Show sample count, success rate from 3 attempts and mean measured first-token time on successful calls; missing timings are not zeros. A short key distinguishes routes without displaying addresses. `ModelChannel` offers a browser-local alias stored by digest, separate from selection and provider settings. Managed and older servers without metadata retain existing rows.

## Risks and acceptance

Exact configuration differences may split history; prefer this over mixing services. Page reload loses live statistics, not saved aliases. Browser profiles sharing an origin share aliases. Verify same-name routing, replay, expiration, cancellation, privacy, mobile and desktop, with loopback providers and component tests. No open protocol decisions.
