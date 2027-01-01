# Skip gzip estimates in the CI test tree

[English](2026-12-13-ci-vite-size-reporting.md) | [简体中文](2026-12-13-ci-vite-size-reporting.zh-CN.md)

[One Linux build](https://github.com/QwenLM/qwen-code/actions/runs/49111085557/job/151073948601) printed 564 gzip size estimates across the Web Shell app, library, transcript and Insight builds. CI consumes their files but does not use these estimates to enforce a budget.

Use the existing test-tree flag to turn off Vite’s compressed size reporting. Keep minification, chunk warnings, artifact compression and release builds unchanged. A diagnosis that needs gzip estimates can use a normal build.

Check that the four reporting passes disappear on a test-tree rebuild, that ordinary builds keep them and that the same files are emitted. Compare matched cache misses before attributing any reduction in job duration. Revert the configuration switches to restore the estimates.
