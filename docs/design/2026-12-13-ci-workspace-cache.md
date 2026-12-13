# Isolated workspace CI and compatible build caches

[English](2026-12-13-ci-workspace-cache.md) | [简体中文](2026-12-13-ci-workspace-cache.zh-CN.md)

## Evidence

[One build](https://github.com/QwenLM/qwen-code/actions/runs/49009442205/job/150746623521) spent 262 seconds restoring a cache and rebuilt all 39 workspaces. [Another](https://github.com/QwenLM/qwen-code/actions/runs/49009507293/job/150746933757) spent 293 seconds on the same pattern. A different shared build input invalidates every workspace, so downloading an arbitrary recent tree can waste minutes.

## Selection and execution

The trusted base classifies a comparison pinned to the event's base and head. Only source changes within one audited workspace (AOne, Microsoft Teams, the Chrome extension or the VS Code companion) qualify. Both sides of a rename must stay inside it. Check all workspace manifests for consumers, including development, optional and peer dependencies. The root workspace list mirrors pnpm and has a parity test. A graph leaf alone is insufficient because the CLI bundles external-context directly and Web Shell uses the desktop relay.

The VS Code companion consumes the CLI and Web Shell. Neither consumes the companion. Its source-only changes still build the companion and its dependencies, including the CLI, and run the companion tests. Changes to its manifest, schema or build scripts take the full path.

PR heads behind the event base, missing classifiers, API failures, empty or potentially truncated comparisons, multiple packages, shared inputs, core and configuration changes keep the normal CI path. Pushes and merge groups never opt in. A selected workspace builds with its dependency closure. Both Linux shards run its tests with normal error handling. The CLI bundle, schema, CLI integration and Web Shell smoke have no consumer in this scope. Static checks and required job names are preserved.

## Cache and acceptance

Full builds first try the base key and then only trees with identical global inputs. An isolated workspace has an exact content key covering all source and test inputs in its dependency closure. The VS Code companion typechecks and lints its tests during the build, so a test edit must invalidate that key. Its archive contains outputs under the selected directories. Core, CLI and Web Shell each restore their own output directory by an exact key. Core and CLI add their own compiled tests to their split keys only. Tailwind scans Web Shell tests even though TypeScript excludes them. Web Shell includes those tests in its shared hash so a change also invalidates the transcript CSS that web-templates exports. A core edit changes the keys of dependent packages. A missing or interrupted tree restore leaves independently restored outputs available. CI reads the shared or isolated archive only when the restore step succeeded and reported a matching key. Local builds can still reuse a manually populated cache. Only a reported hit with an extracted directory counts. A PR build reports the three hit flags after checking the restored directories. Pushes perform lookups without restoring and build from scratch. The new key version starts cold.

Full builds include test sources under `src` for ACP Bridge, Audio Capture, Serve, Settings and the CLI, Core and Resource harness workspaces. Their TypeScript builds read these files, so a change invalidates the workspace and its dependents. The GitHub channel compiles helpers under `__tests__` but excludes `*.test.ts`. Core and CLI outside the harness keep their separate output keys.

The smaller fallback archive excludes those three outputs and the CLI bundle, which is always rebuilt. Shards receive a complete, freshly assembled test archive under the original artifact name. The VS Code development bundles still build for validation but are unused by the tests and stay out of both archives. Schema generation runs once in the workflow before its drift check. On both full and Chrome-only builds, Linux shard one packages the production extension and scans its files, esbuild metadata and zip archive. It rebuilds the extension if the checkout lacks the expected outputs. The optional CLI bundle scan runs on full builds. The extension's protocol tests read Browser Use and CLI source files directly from the same checkout.

Verify cold builds, warm restores, changed inputs, reverse dependencies and cross-package renames. After rollout compare actual transfer time, rebuilt workspace counts and total required time with the full path. Remove a workspace from the trusted list if any untracked consumer appears. Restoring the previous cache key scheme is independent of disabling selection.
