# Hosted Store Client: Send Requests Without the Fetch Pipeline

[English](2026-12-11-hosted-store-undici-transport.md) | [简体中文](2026-12-11-hosted-store-undici-transport.zh-CN.md)

Status: Implemented, 2026-12-11. This is the "send Store requests without the WHATWG `fetch` pipeline" step of [#19734](https://github.com/QwenLM/qwen-code/issues/19734). Cloud results are in §4. Since [#19975](https://github.com/QwenLM/qwen-code/pull/19975), when the control plane accepts ephemeral text deltas, a Hosted Turn streams its text over event ingest instead of committing it to the journal, so it no longer makes the text commits counted in §1. The transport still carries every other Store request.

## 1. Problem

Under the J5 workload of #19734, the Hosted Harness main thread is saturated at 4 offered Turns/s. On the acceptance layout, every event-loop utilization sample was at least 99%, and each window finished four Turns short of the 720 completions needed for 4.00/s. [Acceptance-layout baseline](https://github.com/QwenLM/qwen-code/issues/19734#issuecomment-7575612789)

A local breakdown of one streamed-text commit, on the shipped bundle, put its main-thread CPU at a median of 212 µs. Nearly half of it, 47.8%, was the global `fetch` client: request setup, web streams and undici callbacks, socket reads and writes, and body parsing. [Local breakdown](https://github.com/QwenLM/qwen-code/issues/19734#issuecomment-7609071104)

The Managed Session Store client sends every Harness call to the Store through one `fetchFn`: journal commits, writer and activation renewals, restores, resources and publications. A J5 Turn makes 138–143 text commits on the acceptance layout, so the transport cost repeats on every one of them.

## 2. Design

`managedSessionStoreFetch` sends a request through undici's `request()` and returns a standard `Response`. It becomes the client's default `fetchFn`. A `fetchFn` passed in options still replaces it, so tests and other callers that inject one are unchanged.

- **Response.** It has the status and the headers, with repeated headers joined as `Headers` joins them. The body is a `ReadableStream` that pulls from undici's body only when a caller reads it. `json()`, `text()` and the byte-capped `getReader()` loops in the client work as before, and a capped read still stops before buffering an oversized body. Status 204, 205 and 304 get a null body.
- **Scope.** It covers what the client sends: a URL string, header records, a string body, `redirect: 'error'` and a signal.
- **Debug timing.** With `QWEN_SERVE_DEBUG`, the Harness passes a timing wrapper as `fetchFn`. That wrapper now calls the same transport, so debug runs measure what production runs.
- **Connections.** undici's `request()` and the built-in `fetch` share the process-wide dispatcher, so proxy settings installed through `setGlobalDispatcher` still apply.

### 2.1 Failures keep fetch's types

The client classifies Store failures by these types. Its general request path turns any rejection into `ManagedSessionStoreTransportError`. The publication path passes the `TypeError` on, and the body readers turn a `TypeError` or `DOMException` into a transport error. Keeping the types keeps every classification. Each case below matches what Node 24's `fetch` does against the same server:

| Case                                       | Result                                                                |
| ------------------------------------------ | --------------------------------------------------------------------- |
| The connection fails                       | rejects with `TypeError('fetch failed')`, the cause attached          |
| Status 301, 302, 303, 307 or 308           | rejects with `TypeError('fetch failed')`, cause `unexpected redirect` |
| The signal aborts before the headers       | rejects with the signal's reason, such as `TimeoutError`              |
| The signal aborts while the body is read   | the read rejects with the signal's reason                             |
| The socket closes while the body is read   | the read rejects with `TypeError('terminated')`                       |
| The socket fails under a body nobody reads | nothing; the process keeps running                                    |
| The reader cancels the body                | the connection closes                                                 |

Without a listener, a failed or destroyed undici body emits an unhandled `error` event and ends the process. The transport attaches an empty listener as soon as the response arrives. A reader still sees the failure through the body's iterator.

### 2.2 Alternatives considered

- **`node:http` with a keep-alive agent.** In the same benchmark it saved 16% per commit, against 23–26% for undici. It also does not use the process-wide dispatcher, so proxy settings would no longer apply.
- **Give the client a narrower response type instead of `Response`.** This would also save building `Response` and `Headers`. It changes about ten body-reading sites and every test stub of `fetchFn`. Revisit it if a cloud profile shows that the remaining transport cost matters.
- **Keep `fetch` and tune the dispatcher.** The cost is in the fetch pipeline, not in connection handling.

## 3. Behavior changes

- **Request headers.** `fetch` adds `User-Agent: node`, `Accept-Encoding: gzip, deflate`, `Accept-Language: *` and `Sec-Fetch-Mode: cors`. This transport sends only the client's own headers. The Java control plane does not compress Store responses, so dropping `Accept-Encoding` changes nothing else.
- **Redirects.** Every redirect status is refused. Every Store call already passes `redirect: 'error'`.
- **Blocked ports.** `fetch` refuses a fixed list of ports, such as 1. Store URLs are configured, so the list does not apply.
- **Unread bodies.** A small body that nobody reads releases its connection, as with `fetch`. A large unread body keeps its connection, so the next request opens a new one. `fetch` does the same: for 20 unread 200 KB bodies, `fetch` opened 38 connections and this transport 19. The client reads or cancels every body that can be large. The resource allocate, upload and finalize calls drop small receipts unread.

## 4. Validation

- **Unit tests** against a real local HTTP server cover status, headers and body; the request method, headers and body; a null body for 204; each failure in §2.1; and the default transport of a client created without `fetchFn`.
- **Mutation check.** Ten behaviors were removed in turn: the error listener, the redirect refusal, the abort mapping before and during the body, the `terminated` and `fetch failed` mappings, the null body, repeated headers, closing on cancel and the client default. Each removal made at least one test fail.
- **Local benchmark.** The text-commit benchmark from the local breakdown, bundled with esbuild as the CLI is and with `keepNames` on. A stub Store ran in its own process. The base build was main at `8fa2b409cc`, which uses `fetch`. This branch's merge base, `d0daf286b6`, adds only model-stream changes that the benchmark does not run. The base build and this change ran alternately, five times each. Each run took the median of five rounds of 1,000 commits after 300 warm-up commits.

  | Build                | Main-thread CPU per commit, median of five runs |      Range |
  | -------------------- | ----------------------------------------------: | ---------: |
  | Base build (`fetch`) |                                          200 µs | 181–207 µs |
  | This change          |                                          147 µs | 144–177 µs |

- **Cloud.** J5 at 4.00 offered Turns/s on the acceptance layout of #19734, one unprofiled 180-second window per run. The pre-merge A/B compared main `bf3a00d233` with this change applied to it. The post-merge A/B compared the merge commit `2ab8f35dd4` with its parent `62806bdea3`, once in each run order. [Pre-merge A/B](https://github.com/QwenLM/qwen-code/pull/19933#issuecomment-7610723773) · [Post-merge A/B](https://github.com/QwenLM/qwen-code/pull/19933#issuecomment-7613067224)

  | Pair                           | Verified completions | Harness process CPU per Turn | Main-thread CPU per Turn |   First durable text P95 |
  | ------------------------------ | -------------------: | ---------------------------: | -----------------------: | -----------------------: |
  | Pre-merge                      |            717 → 722 |     281.1 → 284.9 ms (+1.3%) | 249.9 → 248.1 ms (−0.7%) | 2.879 → 1.921 s (−33.3%) |
  | Post-merge, parent first       |            720 → 730 |     278.7 → 277.8 ms (−0.3%) | 249.0 → 243.8 ms (−2.1%) | 2.697 → 1.286 s (−52.3%) |
  | Post-merge, merge commit first |            716 → 725 |    280.6 → 280.5 ms (−0.01%) | 250.4 → 245.8 ms (−1.9%) | 2.775 → 1.420 s (−48.8%) |

  Every run with this change verified at least 720 completions, and client in-flight work fell across its window. Process CPU per verified Turn did not measurably fall: pooled over the two post-merge pairs, it went from 279.6 to 279.2 ms (−0.16%), and main-thread CPU from 249.7 to 244.8 ms (−2.0%). This falls short of the 5–14% per Turn that the local breakdown projected. No cloud profile was taken to explain the gap.

## 5. Acceptance criteria

- Every failure in §2.1 keeps its current type, and the client classifies it as before. Met by the unit tests.
- On the local text-commit benchmark, main-thread CPU per commit falls by at least 15% against the base build. Met: about 26%.
- In the cloud J5 A/B, Harness CPU per verified completion falls against main before this change. #19734 owns the throughput target. Not met: process CPU per verified Turn moved +1.3%, −0.3% and −0.01% in the three pairs, −0.16% pooled after the merge. The runs with this change did meet the completion and in-flight targets of #19734.
