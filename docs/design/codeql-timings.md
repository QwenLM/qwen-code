# Primary JavaScript CodeQL timings

[English](codeql-timings.md) | [简体中文](codeql-timings.zh-CN.md)

## Comparing nightlies

For [#21072](https://github.com/QwenLM/qwen-code/issues/21072), run
`node .github/scripts/codeql-timings.mjs > timings.jsonl` with Node 22+ and
`gh` authenticated for Actions read access. Save the output before logs expire.
Each line covers the primary JavaScript job from one of the last seven completed
scheduled runs on main. Reading logs after the job preserves evidence from
timeouts without using scan time or changing the upload category.

Compare job seconds and conclusions alongside revision, CLI and query pack
versions, repository extraction count, paths containing `.test.`, relation size
and the three longest completed evaluations. Query times overlap. Unfinished
means a start without a matching result in the log. Check the linked job if
the runner path or log format changes. A successful job alone cannot confirm a
fresh Security tab upload.

## Validation and follow-up

The December 15, 2026 log should yield 11,331 files and 89 completions, led by
`BrokenCryptoAlgorithm` at 106m11s. December 17 should yield 9,332 files,
4,440 matching `.test.`, 88 completions and only that query unfinished.

The latter scan includes mock filesystem code and executable fixture code.
Path names alone cannot establish redundancy. Keep the security suite and
CLI/core flows intact. Before excluding files, compare findings and flow paths
on the same revision and account for coverage of any moved files. Repeat the
December 15 and 17 revisions with identical paths and resources, comparing
isolated and full-suite evaluator logs and tuple counts. Reassess the timeout
after typical jobs stay under 90 minutes with verified uploads across nightlies.
