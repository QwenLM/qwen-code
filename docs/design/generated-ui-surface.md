# Generated UI outside the transcript: a local surface

[English](generated-ui-surface.md) | [简体中文](generated-ui-surface.zh-CN.md)

## Problem and scope

A feature page should be able to display an existing interactive result without a chat message, tool call or selected session. Today `McpAppRuntime` owns both frame transport and privileged callbacks. Removing the session ID would not disable all effects, notably copy and download.

S1 provides an internal renderer and a browser fixture. S2 adds page authorization, trusted runtime delivery and a bounded data snapshot, but no product entry point or model client. Native page controls remain available independently of the view.

## Ownership and lifecycle

- `client/mcp-app/McpAppFrame.tsx` owns sandbox selection, AppBridge setup, input/result handoff, sizing, theme, locale, timeout and teardown. It reads no session context. Only the chat adapter in `components/messages/McpApp.tsx` contributes session capabilities, handlers and retention controls. Existing admission, [retention](generated-ui-retention.md), replacement and transcript rules stay in place. A refused chat card never falls through to local execution.
- `client/generated-ui/GeneratedUiSurface.tsx` accepts a trusted page host separately from the result. The fixed bundled App HTML and sandbox base come only from the host. The result travels as data, never as bootstrap HTML, CSP, permissions or callbacks. The real App checks the document before starting QuickJS. The local bridge grants no tools, message, composer, persistence, clipboard or download operations, even beneath a live session provider.
- The host binds the snapshot to the page scope at generation, including workspace, authorization lifetime and data selection. Change that scope when any of them changes. Unmount when hidden or closed. No local parking or durable cache. A changed result starts fresh; equivalent renders, language and theme changes keep the live view.

## Failure behavior

The caller maps model outages (e.g. HTTP 503, a lost connection or a timeout) to `unavailable`, not revocations or user cancellations. The renderer never probes the model or retries a generation. Supply the last successful result only for the same authorized scope. On an outage with no such result, show a short status alongside the native page without loading a frame. During a failed refresh, label the previous result and keep its Worker and inputs. A fresh result replaces it. Missing authority, wrong scope or read-only mode must not expose stale content, even during an outage.

If only the summary survives, the trusted runtime is missing or the handshake fails, render the readable title and summary, not serialized tool output. Once initialized, the App handles invalid documents and execution failures within the sandbox. Sandbox transport fallback is not a model retry.

## S2: authorized page host

`GET /workspaces/:workspace/generated-ui/runtime?workspaceGeneration=…` is a selected-runtime read, not a session or primary-workspace route. The Web Shell asks only on explicit analysis, using the daemon REST transport and the ID and generation from capabilities. Require operator authority, an active trusted local runtime, its own environment and current settings. No Hosted, Managed, SSH, internal, bare, safe or sandboxed runtime. Reject unknown selectors, closed or changed generations, disabled or conflicting providers and unreadable policy. Serve only the installed App as non-cacheable JSON (1 MiB HTML limit), never a request path, workspace resource or MCP result. Recheck after reading. `HEAD` confirms the same policy and generation without retransmitting HTML; only 204 is affirmative. This grants local display, not permission to run a model or tools.

The first input is the existing daemon-wide Usage dashboard, not workspace usage. Project only the selected range and fixed nonnegative numeric totals into a frozen snapshot. No names, paths, dates, identifiers, credentials or raw rows go to the analysis callback. Reject mismatched selections, incomplete data and timestamps outside the five-minute window. The page binds results to the daemon, authorization lifetime, workspace generation, selection and exact snapshot. Changing those inputs, closing, losing authority or reaching expiry clears the result and cancels pending work. The owning page must withdraw the host when hidden or notified of revocation; there is no background polling.

An explicit request checks access before generation and again before publishing a result or using outage fallback. Only a model timeout, lost connection, HTTP 408/429 or 5xx can reuse the same live view. A runtime fetch failure, stale response, denial or invalid result cannot grant access. S2 exercises the host in the fixture; S3 supplies the real user action and model transport. No automatic analysis, durable cache or new dashboard API.

## S3: Usage analysis

`UsageDashboardTab` in the standalone local Daemon Status panel adds one inline disclosure beside Refresh. Opening it or choosing an editable cache, forecast or cost example does not send anything. Only Generate sends the question (up to 1,000 characters), interface language and the current S2 aggregate. Explain that the totals cover all projects and that prices and projections are assumptions. Show a refresh hint for expired data. Keep the native dashboard outside the analysis error boundary; closing, hiding, changing the period or losing the active workspace unmounts the analysis. There is no new chat session or background generation.

`POST /workspaces/:workspace/generated-ui/usage?workspaceGeneration=…` is selected-runtime scoped. Require the strict mutation gate, primary listener credential and the same workspace policy as the runtime read. Reject extra fields and invalid totals. The workspace authorizes the page, but cannot choose where daemon-wide data is sent: resolve the operator's fast model or, if unset, configured chat model from non-project settings and the pre-workspace environment. Respect endpoint pinning. Never guess another provider, accept credentials from the request or use chat context. Use the existing single-turn text transport (configured OpenAI Chat, Anthropic or Gemini routes with environment keys), with no tool declarations or automatic retries. Only the installed Generated UI producer can turn the five model-authored fields into a checked snapshot via `generated_ui_show`. Neither the daemon nor the page evaluates the source directly.

Bound the operation to one in-flight request per workspace, cancel on disconnect and time out before the page's 60-second budget. Recheck policy and generation before releasing results. Return generic errors without provider details. Only transient model failures permit S2 fallback; missing configuration, malformed output and denied access clear the view. No credentials, raw model errors or analysis are persisted by this feature.

## Acceptance

For S3, compare the original Usage page with the collapsed and expanded states at desktop and phone widths. Exercise keyboard submission, no automatic requests, exact outgoing fields, failure, cancellation, scope change and recovery. Verify a packaged daemon with an isolated loopback provider and the real bundled producer, including a rejected document. This checks the protocol, not model quality or billing accuracy.

Exercise first-request failure, failed refresh, recovery, revocation and replacement with a real App, sandbox and Worker, without a chat provider. Check narrow and desktop layouts, keyboard input, theme and locale updates, and resource cleanup. DOM tests must also assert that a surrounding session cannot grant authority, and that a failed handoff leaves a readable fallback. Run the existing MCP App and retained chat card regression suites. No model traffic or model-quality claim is needed to verify S1.
