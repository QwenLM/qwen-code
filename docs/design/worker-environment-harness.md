# Worker facts in Hosted Harness

[English](worker-environment-harness.md) | [简体中文](worker-environment-harness.zh-CN.md)

## Scope and design

Hosted startup intentionally omits the Harness machine. In `packages/serve`, associate the optional `workerEnvironment` from `runtimes:warm` with the selected binding and generation in `hosted-workspace-broker.ts`. Clear it on every warm. In `hosted-workspace-tool-turn.ts` give speculative warmup a bounded head start without breaking text-only turns. In `hosted-harness-model.ts` rebuild the instruction with validated labels and the actual model Shell declaration, not Terminal access. Never infer permissions or fall back to host data. This snapshot is descriptive, not authorization.

## Acceptance

Verify first-round context, refresh after late warmup, cancellation, replacement, missing or malformed labels and Shell omission. The separate read-only tool must preserve normal durable tool history and recovery. Live integration requires the Java warm response.
