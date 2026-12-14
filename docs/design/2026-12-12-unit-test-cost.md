# Reducing work in Linux unit tests

[English](2026-12-12-unit-test-cost.md) | [简体中文](2026-12-12-unit-test-cost.zh-CN.md)

## Evidence and scope

[Run 48975708186](https://github.com/QwenLM/qwen-code/actions/runs/48975708186)
reported 5,252 cumulative seconds collecting CLI files and 5,641 executing them.
Three timeout cases spent about 81 seconds combined. Workers overlap, so neither
figure measures the time a contributor waits.

## Decisions

- Load storage, logging, bundle paths and tool names from their defining modules.
  Review paths, ledgers and transcripts use the same filename sanitizer as the
  agent transcript API. Its original export stays available. Keep the locale
  matrix that checks both translated and distinct labels, including Chinese.
- Use direct imports for environment and trust checks, plugin reloads, command
  filtering, review leases and installation detection. Mock the same modules
  the CLI reads so these tests need no unrelated Core initialization.
- Copy a clean, committed Git repository per case. Each copy owns its index,
  refs and hooks. Branch operations still run the real Git executable.
- Store the real interpreter in a level-zero gzip stream for standalone update
  tests. Hash and serve the archive from disk. Keep regular compression for
  small fixtures, and keep the real extraction, launch and rollback checks.
- For PRs and merge groups, the build and Linux unit jobs check out the same
  head. Extract the built tree with the local time so the later checkout does
  not make a compiled Mod worker look stale. Keep the runtime's checks for
  missing or newer sources and coverage. Preserve archive times on other runs.
- For skill discovery, keep the real scans pending while advancing the scheduling
  timer through four windows. Check that at most two scans are admitted.
- Wait for the Git child's PID before advancing the timer. Keep the real
  checkout, process-group cleanup and file preservation checks.
- Check the 30-second VM limit passed by the sandbox and exercise the native
  interrupt with a short deadline. Fake timers cannot interrupt a synchronous
  loop. Production timeouts and retry settings stay unchanged.

## Acceptance

Compare the same files under matching Vitest settings. Record elapsed and
collection time separately. Check test identities and allow only the repeated
Chinese assertion to be folded into its existing parameterized case. Verify
the complete Linux job separately before claiming an overall CI saving.
