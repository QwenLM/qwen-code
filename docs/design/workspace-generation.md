# Workspace Generation

[English](workspace-generation.md) | [简体中文](workspace-generation.zh-CN.md)

## Goal

Provide stateless, tool-free model generation scoped to the resolved workspace
runtime. Let callers such as suggestion refreshes select a workspace and control
the cost and latency of an individual generation without creating a chat session.

## Ownership

`POST /workspace/generate` uses the selected workspace runtime when given a
registered public `workspaceId`, and the primary runtime when the ID is omitted.
Requests with generation options require an active, trusted runtime. The
daemon uses that runtime's provider, model configuration, and ACP child.
The bridge starts the workspace channel on demand, pins it for the request,
and releases it to the normal idle lifecycle after completion, failure, or
cancellation. An unavailable selection fails without trying another runtime.

## Public protocol

The route uses the normal mutation gate because it spends model tokens. The
body accepts the following fields.

| Field             | Behavior                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`          | Required non-empty string, up to 32 KiB of UTF-8.                                                                                                                                       |
| `workspaceId`     | Optional ID from `GET /capabilities`.                                                                                                                                                   |
| `modelPolicy`     | Optional `"fast-only"`. Resolve the selected workspace's configured fast text model, including any pinned endpoint. Omission retains fast-to-main fallback on model resolution failure. |
| `reasoningEffort` | Optional `"none"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. Omission retains the existing per-request thinking behavior.                                                   |

Invalid options and unknown IDs return HTTP 400. For requests with options, an
untrusted workspace returns 403 even while its runtime is draining. An
unavailable runtime otherwise returns 503. After SSE starts, a model that
cannot be resolved under `fast-only` produces `fast_model_unavailable` before
any completion is sent. Callers refreshing cached suggestions can keep their
previous result on failure.

An explicit reasoning override applies to the resolved model for this request
only. The daemon uses the model's declared or built-in reasoning capabilities
and the provider's existing request mapping. A known unsupported effort or an
attempt to turn off mandatory thinking produces `reasoning_not_supported`.
Requests with `fast-only` or an explicit reasoning effort isolate the
provider call. Provider overrides cannot substitute another model or add
tools. When a `fast-only` request omits the effort, an OpenAI Chat
Completions provider that rejects disabled thinking can be retried once on
the same model with thinking enabled.

Workspace generation uses the v1 SSE envelope with these events.

- `started`: `v`, `type`, `requestId`, `model`, `modelSource`
- `thinking`: `v`, `type`, `requestId`
- `delta`: `v`, `type`, `requestId`, `seq`, `text`
- `done`: `v`, `type`, `requestId`, `model`, `modelSource`, optional usage
- `error`: `v`, `type`, `code`, `message`

The route writes an initial connection comment, periodic heartbeats, respects
HTTP backpressure, cancels on disconnect, and emits exactly one terminal
`done` or `error` event while the client stays connected. An `error` can
occur before or after `started`.

## Existing Agent generation

`POST /workspace/agents/generate` keeps its existing request and compatibility
contract and remains independent from this interface. It returns the generated
agent as JSON through the existing `subagentGenerator` path. New UI flows may
choose the generic workspace interface when they only need free-form prompt
text, but this does not change the old route or SDK helper.

## Compatibility

- Calls that only send `prompt` retain the legacy primary-workspace behavior.
- `workspace_generation` advertises generation on an active primary runtime
  with a generation bridge. `workspace_generation_options` is available when
  any public, active, trusted runtime has a generation bridge. If that
  runtime is secondary, callers select it explicitly with `workspaceId`.
  During single-workspace startup, the capabilities and daemon status
  responses advertise the options feature based on the primary workspace's
  boot trust decision.
- The TypeScript SDK requires the `workspace_generation_options` feature before
  sending any new field. Prompt-only calls can still use an older daemon.
- Session generation and Agent-specific ACP and SDK methods keep their existing
  contracts. Suggestion UI, caching, and DataAgent scheduling are follow-up work.

## Verification

Run the global CLI baseline and then the rebuilt CLI with two workspaces using
different loopback fast providers. Verify the selected provider, model, and
reasoning fields on the wire, including a second call after each override.
Check omitted options, unsupported daemons, unknown or unavailable workspaces,
missing fast models, and mandatory thinking. Compare session inventories
before and after the requests and verify that closing a stream cancels it.
Check the capability during trusted and untrusted single-workspace startup.
Use a mock provider that rejects disabled thinking to verify that omitted
effort can recover on the pinned model and explicit `none` stays disabled.
