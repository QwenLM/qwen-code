# Minifying the CLI distribution

[English](2026-12-29-cli-bundle-minification.md) | [简体中文](2026-12-29-cli-bundle-minification.zh-CN.md)

## Goal and scope

The CLI bundle only removes whitespace from the main graph. Separate workers
include unminified dependencies such as the TypeScript compiler. Reduce both
packed and unpacked bytes while retaining offline use and readable source
development through `npm run dev`.

## Design

Use esbuild's full minification with `keepNames` in `esbuild.config.js` for the
CLI and execution worker, search and mod workers, Code Mode host, mem0 and
worker gateway. Preserve function and class names for runtime checks such as
the AskUserQuestion tool's constructor name. Leave property keys, the standalone
worker boundaries, chunk naming and the dependency list alone. The small
sandbox and GitHub identity helpers stay unchanged.

Use the same output when `DEV=true` adds the metafile so the startup dependency
checks see the shipping graph. Generated stack traces can have shorter local
variable names. Keep readable source paths available through the dev command.

## Acceptance

Compare `npm pack --json` on the same toolchain and lockfile. Both sizes must
decrease. Verify the startup import checks, CLI help and version, a relocated
TypeScript mod, the independent hosts, and an installed interactive session
including code highlighting. Keep the unmodified configuration if any of these
regress.
