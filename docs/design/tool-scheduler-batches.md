# Tool scheduler batch handling

[English](tool-scheduler-batches.md) | [简体中文](tool-scheduler-batches.zh-CN.md)

## Scope

The 0.x scheduler mixes batch policy with call lifecycle management. Extract
the batch operations so they can be tested independently. `CoreToolScheduler`
retains call state, lifecycle transitions and host callbacks. Preserve existing
exports, protocols and user-visible behavior.

## Boundaries

- `tool-scheduler/concurrency.ts` groups consecutive safe calls in input order.
  Unsafe calls run alone. Shell commands replaced by hooks lose the Code Mode
  exemption.
- `tool-scheduler/run-concurrent-batch.ts` respects launch refusals and the
  concurrency limit. After an execution failure, stop launching calls and
  drain running calls before reporting the first error.
- `tool-scheduler/batch-output.ts` applies the output budget in call order.
  If the owner finishes during finalization, retain the original results.
- `tool-call-permission.ts` formats `PreToolUse` ask reasons as literal text.
  Keep reviewed edits locked and identify the destination of MCP calls.

## Verification

Run the scheduler tests from `packages/core`.

```sh
npx vitest run src/core/coreToolScheduler src/core/core-tool-scheduler src/core/tool-scheduler
```

Check mixed batch ordering, launch limits, failure handling, output budgets
and confirmation details against the existing behavior.
