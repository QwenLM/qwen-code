# Limit core loading in 21 CLI test files

[English](2026-12-15-cli-test-core-imports.md) | [简体中文](2026-12-15-cli-test-core-imports.zh-CN.md)

## Problem and scope

A partial mock that requests the original core package evaluates its entire entry point during test collection. After #20598 migrated the production imports and tests it covered, 21 files in this batch still paid that cost. This change keeps the production imports, test isolation and CI settings unchanged.

## Approach

In 20 files, keep the mocks on the paths their consumers use. Return existing test doubles and load required real implementations from smaller modules inside each mock factory. Keep real functions behind spies and preserve shared object identity. The file command loader already uses the storage subpath, so its test can import the same implementation directly and drop the package mock.

## Risks and verification

A narrower mock can miss a value used on a specific branch. Check the runtime imports and run all 21 files on the base and head with the same Vitest settings. Compare individual test names and outcomes, including skipped cases. Run the interactive authentication tests locally with CI unset. Verify that no file evaluates the core entry during collection. Measure elapsed time separately from module counts because concurrency and host load affect timings. Run the build, type check and lint checks.
