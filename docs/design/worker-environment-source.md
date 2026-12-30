# Managed Worker environment source (P0)

[English](worker-environment-source.md) | [简体中文](worker-environment-source.zh-CN.md)

## Problem and scope

The CLI observes its own machine. Managed tools can run elsewhere. Local (including pooled) and external Workers install context through the same authenticated `POST /internal/managed-runtime/v3/context`. The closed receipt currently carries identity only; the Java host is not a fallback. This change ends at the control-plane input, not persistence, authorization, Harness or UI.

## Design

- `packages/serve/src/managed-context-worker.ts` decorates only successful responses when `X-Qwen-Managed-Worker-Environment: 1` is requested. The stored receipt, binding digest, boot, attestation, errors and body limits do not change. Old Workers ignore the header; old callers receive the original response. A stripped header means unknown.
- `managed-context-envelope.ts` and `contracts/managed-context-v1.*.json` define optional `workerEnvironment` with required Node `platform` and `arch`, optional `osVersion` (OS type and kernel release), `shell` (configured executable name only; private root uses `sh`, disabled or resident omits it), and `executionEnvironment` (Worker mode, not a claim of virtualization). Use the executing process and known startup mode only. No shell invocation, environment dump, paths, credentials, hostnames, user data or capabilities. Omit unavailable facts.
- In `packages/managed-agent-server`, `HttpRuntimeTransport.installContext` requests the extension. `ManagedContextProtocol` checks the original receipt exactly and validates the closed, bounded extension. Reject malformed data without echoing values. No general verifier relaxation. `installAndActivate` deliberately ignores the receipt field: the control plane observes labels later through the authenticated attestation, so the receipt path stays a compatible transport capability rather than a source.

## Validation and handoff

Compare negotiated and legacy HTTP responses on real Worker handlers, including replay and refusals. Check the shared fixture against the schema and Java reader; test missing, malformed and mismatched receipts. Acceptance requires Worker values, no extra fields and no change to legacy identity checks. Joint tracking across restart and activation remains with the consumer: use only after activation and ownership checks, scoped to the current session and runtime incarnation. Worker data is descriptive, never proof of authority. Separate profiles without context installation remain out of scope.
