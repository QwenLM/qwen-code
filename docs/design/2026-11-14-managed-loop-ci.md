# Managed loop CI verification

[简体中文](./2026-11-14-managed-loop-ci.zh-CN.md)

## Scope

Implements the CI row of block M in #17045. Two packaged-process scenarios prove that Managed entry points which reuse other surfaces still execute with the shared loop enabled. The Hosted Harness's own loop evaluation remains separate.

## Paths and evidence

1. A Hosted workflow child Session accepts a pinned `workflow_launch`. Its script calls `agent()`, which runs the real WorkflowRunner, AgentHeadless and AgentCore against a controlled local provider. The final workflow outcome and executed AgentCore loop logs are asserted. Hosted workflow agents deliberately refuse subagent tools because those would access the Harness host rather than the Session workspace; the test checks that no tools are advertised. This path therefore verifies inference and completion, not a Hosted tool batch.
2. An ordinary daemon starts with paired engines and creates a Managed session. The persisted transcript must identify its owner as Managed, so a fallback to Legacy fails. A local provider requests a real file read, receives a unique file sentinel, and the turn completes. Debug messages at ACP's shared round and shared tool batch entry prove that those paths executed.

Both modes explicitly enable the shared loop. `shared` disables the event-bus switch; `kernel` enables it as well. AgentCore's existing debug marker distinguishes these executions. ACP currently uses the shared round and batch in both modes: its event-bus migration is a separate owned row of #17045. Running with both switches on is not evidence that ACP already uses the event-bus kernel. Once that migration lands, its loop evidence must be updated with the implementation.

## CI integration

The independent `managed-agent-loop.yml` workflow runs on relevant pull requests, main pushes, nightly and manual dispatch. It does not depend on the Java gate's `none`/`fast`/`full` selection. Only read permission is granted and no service secrets are needed. Trusted repository triggers (`push`, `schedule`, `workflow_dispatch`) plus pull requests whose head lives in this repository or whose author association is owner, member or collaborator run on the persistent x64 fleet (`ecs-qwen`). Other pull requests use the disposable pool (`ecs-qwen-ephemeral`). Both self-hosted pools are credential-free. Setting `MAINTAINER_ECS_RUNNER_DISABLED=true` selects `ubuntu-latest`. The job runs only in the upstream repository.

The loop switches are read at runtime, so one job installs dependencies and builds and bundles the CLI once. Separate Vitest processes run `shared` then `kernel`, each executing both scenarios serially without retries. After a successful build, a failure in `shared` still allows `kernel` to run unless the job is cancelled. This saves one build per run at the cost of serial test execution and rerunning both modes together.

Each mode requires exactly two passing tests, no skips and a passing evidence file for each surface. Either mode can fail the job. Separate `managed-loop-<mode>-<attempt>` artifacts retain each mode's protocol requests, process output and executed-loop logs even on failure. A missing package, failed setup, Legacy fallback, absent loop witness or skipped test cannot become a successful verification result.

## Boundaries and acceptance

The model is a controlled local OpenAI-compatible server. The Hosted HTTP store fixture uses the real local journal implementation; it does not prove Spring/MySQL behavior. These scenarios prove routing, a tool round and completion. They do not replace cancellation/recovery, writer-lease fault tests, cross-platform acceptance or real-provider testing, and they do not make the Managed Java gate eligible as a required check.

Acceptance requires one build, both modes passing both paths and two mode-specific evidence artifacts. Block B retains ownership of the default switches. Test failures must be classified from their first failing assertion or process log before changing rollout decisions.
