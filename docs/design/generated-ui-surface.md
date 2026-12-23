# Generated UI outside the transcript: a local surface

[English](generated-ui-surface.md) | [简体中文](generated-ui-surface.zh-CN.md)

## Problem and scope

A feature page should be able to display an existing interactive result without a chat message, tool call or selected session. Today `McpAppRuntime` owns both frame transport and privileged callbacks. Removing the session ID would not disable all effects, notably copy and download.

S1 is internal to Web Shell. It provides a renderer and a browser fixture, not a product entry point, a public API, a model client or a new daemon route. Native page controls remain available independently of the view. A future page integration must supply page authorization, trusted runtime delivery and a bounded data snapshot before enabling this path.

## Ownership and lifecycle

- `client/mcp-app/McpAppFrame.tsx` owns sandbox selection, AppBridge setup, input/result handoff, sizing, theme, locale, timeout and teardown. It reads no session context. Only the chat adapter in `components/messages/McpApp.tsx` contributes session capabilities, handlers and retention controls. Existing admission, [retention](generated-ui-retention.md), replacement and transcript rules stay in place. A refused chat card never falls through to local execution.
- `client/generated-ui/GeneratedUiSurface.tsx` accepts a trusted page host separately from the result. The fixed bundled App HTML and sandbox base come only from the host. The result travels as data, never as bootstrap HTML, CSP, permissions or callbacks. The real App checks the document before starting QuickJS. The local bridge grants no tools, message, composer, persistence, clipboard or download operations, even beneath a live session provider.
- The host binds the snapshot to the page scope at generation, including workspace, authorization lifetime and data selection. Change that scope when any of them changes. Unmount when hidden or closed. No local parking or durable cache. A changed result starts fresh; equivalent renders, language and theme changes keep the live view.

## Failure behavior

The caller maps model outages (e.g. HTTP 503, a lost connection or a timeout) to `unavailable`, not revocations or user cancellations. The renderer never probes the model or retries a generation. Supply the last successful result only for the same authorized scope. On an outage with no such result, show a short status alongside the native page without loading a frame. During a failed refresh, label the previous result and keep its Worker and inputs. A fresh result replaces it. Missing authority, wrong scope or read-only mode must not expose stale content, even during an outage.

If only the summary survives, the trusted runtime is missing or the handshake fails, render the readable title and summary, not serialized tool output. Once initialized, the App handles invalid documents and execution failures within the sandbox. Sandbox transport fallback is not a model retry.

## Acceptance

Exercise first-request failure, failed refresh, recovery, revocation and replacement with a real App, sandbox and Worker, without a chat provider. Check narrow and desktop layouts, keyboard input, theme and locale updates, and resource cleanup. DOM tests must also assert that a surrounding session cannot grant authority, and that a failed handoff leaves a readable fallback. Run the existing MCP App and retained chat card regression suites. No model traffic or model-quality claim is needed to verify S1.
