# Capability-gated session-only model selection

[English](2026-11-04-session-only-model-selection.md) | [简体中文](2026-11-04-session-only-model-selection.zh-CN.md)

## Status

Repair prototype for issue #15702. The published 0.26.6 AWS baseline is recorded
in the local E2E report. The public parameter and capability names remain
proposals until maintainer review.

## Problem

The daemon SDK's positional metadata option cannot tell whether an older
daemon honors a session-only switch. REST forwards the marker, but older ACP
dispatchers can drop it while reporting success. Standard ACP now defaults to
session scope. The daemon bridge explicitly opts into persistence for ordinary
sessions, so the SDK still needs to negotiate support before switching.

## Scope

Expose the existing mechanism through the typed daemon SDK and both daemon
transports. Preserve positional client identities, omitted-option behavior,
session ownership, model-change serialization, and existing recording semantics.
Do not change Core configuration, transcript formats, the Web Shell, MCP tool
schemas, or scheduled-task creation.

## Design

Add `session_set_model_transient` independently of `session_set_model`. The SDK
options-object form requires it before sending `persistDefault: false`; unsupported daemons fail
before receiving a model mutation. Omitted options and explicit `true` retain
existing persistence behavior and do not require the new capability.

`DaemonClient.setSessionModel` accepts the existing client-id string or an
options object containing `clientId` and `persistDefault`. The session wrapper
accepts `persistDefault` separately while retaining its own client identity.
The legacy positional option sends the metadata marker without negotiation;
older ACP dispatchers can drop it and persist the default. The positional
form retains the Session Overview switch guard. Mixing the options object
with a trailing options argument throws a `TypeError` before any request.

REST exposes `persistDefault` as a first-class boolean. A shared daemon parser maps
it to the existing ACP metadata key and is used by the REST model route and both
ACP model setter entry points. Valid legacy metadata remains supported. Invalid
types and conflicting public/legacy values fail before the bridge is invoked;
neither source silently overrides the other. Unrelated metadata is preserved.
The daemon-only public field is removed before forwarding the ACP request.

Session-only selections emit `model_switched` but no workspace
`settings_changed`. Default-persisting selections retain both events. The
existing per-session queue remains responsible for ordering.

The new capability concerns legacy default-setting persistence. The Managed
parity entry documents that legacy concern without adding a Java API.

## Affected files

The SDK client and session wrapper; daemon capability registry and parity table;
shared model-option parser; REST model route; ACP dispatcher; bridge model
control; associated tests and protocol documentation.

## Risks and constraints

An old daemon may ignore unknown request fields, so no fallback mutation is
allowed after failed capability negotiation. REST and ACP must validate the same
values. The path/session owner and client lease remain authoritative. Recording
is already best-effort; this change does not promise crash durability at the
instant the switch response is returned. Existing standalone and scheduled-task
rules continue to apply. The execution sandbox forces session-only selection
even when a request explicitly asks to persist the default.

## Validation and acceptance

- Legacy calls retain their request body and client identity without preflight.
- Unsupported transient requests perform no model mutation.
- Mixed SDK arguments send no requests. Guarded positional switches retain their guard.
- Public fields and legacy metadata agree across REST, ACP HTTP, and ACP WS;
  conflicts and malformed values are rejected before mutation.
- Switching A to M1 keeps B, new C, and user/workspace defaults at M0.
- A real mock-provider request uses M1, and cold restore retains M1.
- The session event remains observable without a workspace default-change event.
- Focused unit tests, build, typecheck, and AWS E2E verification cover the patch.

## Open questions

Maintainer review must confirm the public parameter and capability names. The
existing MCP tool and UI keep their current behavior. Adding controls there
is outside this change.
