# Reducing script test setup and scheduling cost

[English](2026-12-13-ci-script-fixtures.md) | [简体中文](2026-12-13-ci-script-fixtures.zh-CN.md)

[Linux shard 1](https://github.com/QwenLM/qwen-code/actions/runs/49113497584/job/151082998852) took 111 seconds on review preparation and 107 seconds on transcript benchmarks. The 180,000-record case alone took 56 seconds.

Create one committed Git seed per suite and copy it into a new directory for every request. Keep independent refs, hooks, objects and working files, including when a test needs two repositories. Delete copies after each test and the seed after the suite.

Schedule the Bloom capacity case in its own file. Keep the native helper guard, data generator, parity checks, timeouts and worker limits. Concurrent cases may use more memory. Compare file timings and peak memory on Linux before drawing conclusions about wall time. Revert either fixture change independently if isolation or resource use regresses.
