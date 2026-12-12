# Isolated channel CI and compatible build caches

[English](2026-12-13-ci-workspace-cache.md) | [简体中文](2026-12-13-ci-workspace-cache.zh-CN.md)

## Evidence

[One build](https://github.com/QwenLM/qwen-code/actions/runs/49009442205/job/150746623521) spent 262 seconds restoring a cache and rebuilt all 39 workspaces. [Another](https://github.com/QwenLM/qwen-code/actions/runs/49009507293/job/150746933757) spent 293 seconds on the same pattern. A different shared build input invalidates every workspace, so downloading an arbitrary recent tree can waste minutes.

## Selection and execution

The trusted base classifies a comparison pinned to the event's base and head. Only source changes within one audited channel (AOne or Microsoft Teams) qualify. Both sides of a rename must stay inside it. Check all workspace manifests for consumers, including development, optional and peer dependencies. The root workspace list mirrors pnpm and has a parity test. A graph leaf alone is insufficient because the CLI bundles external-context directly and Web Shell uses the desktop relay.

PR heads behind the event base, missing classifiers, API failures, empty or potentially truncated comparisons, multiple packages, shared inputs, core and configuration changes keep the normal CI path. Pushes and merge groups never opt in. A selected channel builds with its dependency closure. Both Linux shards run its tests with normal error handling. The CLI bundle, schema, CLI integration and Web Shell smoke have no consumer in this scope. Static checks and required job names are preserved.

## Cache and acceptance

Full builds first try the base key and then only trees with identical global inputs. A channel has an exact content key including transitive dependencies. Its archive contains outputs under the selected directories. Core, CLI and Web Shell each restore their own exact output directory by the same transitive hash. A core edit changes the keys of dependent packages. A missing fallback tree leaves any independently restored outputs available. Only a reported hit with an extracted directory counts. A PR build reports the three hit flags after checking the restored directories. Pushes perform lookups without restoring and build from scratch. The new key version starts cold.

The smaller fallback archive excludes those three outputs and the CLI bundle, which is always rebuilt. Shards receive a complete, freshly assembled test archive under the original artifact name. The VS Code development bundles still build for validation but are unused by the tests and stay out of both archives. Schema generation runs once in the workflow before its drift check. The Chrome scan packages the built production extension and retains a build fallback for older checkouts.

Verify cold builds, warm restores, changed inputs, reverse dependencies and cross-package renames. After rollout compare actual transfer time, rebuilt workspace counts and total required time with the full path. Remove a channel from the trusted list if any untracked consumer appears. Restoring the previous cache key scheme is independent of disabling selection.
