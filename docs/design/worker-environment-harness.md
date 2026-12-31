# Worker facts in Hosted Harness

[English](worker-environment-harness.md) | [简体中文](worker-environment-harness.zh-CN.md)

## Scope and design

Hosted startup intentionally omits the Harness machine. In `packages/serve`, associate the optional `workerEnvironment` from `runtimes:warm` with the selected binding and generation in `hosted-workspace-broker.ts`. Clear it on every warm. In `hosted-workspace-tool-turn.ts`, wait up to five seconds once per turn for speculative warmup. Later model rounds read the current snapshot immediately, including any facts that arrived after the timeout. In `hosted-harness-model.ts` rebuild the instruction with validated labels and the actual model Shell declaration. Never infer permissions or fall back to host data. The snapshot describes the Worker independently of Terminal access.

## Acceptance

Verify first-round context, refresh after late warmup, cancellation, replacement, missing or malformed labels and Shell omission. The separate read-only tool must preserve normal durable tool history and recovery. Live integration requires the Java warm response.
