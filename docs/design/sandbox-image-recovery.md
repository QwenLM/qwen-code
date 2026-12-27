# Recovering a missing sandbox image

[English](sandbox-image-recovery.md) | [简体中文](sandbox-image-recovery.zh-CN.md)

## Problem

In [#9961](https://github.com/QwenLM/qwen-code/issues/9961), Docker reported `manifest unknown` for `ghcr.io/qwenlm/qwen-code:0.22.0`. The CLI then recommended checking the network and reported a failed relaunch. Someone looking at a failed CI job needs the exact tag and a way to restore it.

## Design

`packages/serve/src/sandbox.ts` already checks the local image, streams pull progress and retains stderr until the pull exits. Only a failed pull with an explicit missing-manifest diagnostic for a versioned Qwen Code image qualifies for the recovery hint. Match the repository exactly and validate the tag with the existing `semver` dependency. Accept canonical prereleases. Treat an interrupted process, an ambiguous failure, access errors and changes in connectivity as ordinary pull failures. A platform mismatch also keeps the general advice, even when the message ends with `manifest unknown`.

Ignore terminal control characters and match the end of each diagnostic line so appended help text does not hide a missing manifest. Ignore the echoed version when checking for access errors. A version such as `0.403.0` is valid even though an HTTP 403 response rules out the hint.

Report the missing reference with `FatalSandboxError`. A registry lookup cannot establish why a manifest is missing. Point maintainers to the release run of `build-and-publish-image.yml` or to a manual dispatch from the corresponding Git tag with `version` and `publish=true`. The workflow checks out the selected ref, so the version input alone is insufficient.

`packages/cli/src/utils/relaunch.ts` prints a sandbox error directly. Other runner failures keep their existing heading. Both paths resume stdin and exit with code 1.

## Scope

The diagnostic is available to CI and interactive callers of the same launcher. It does not publish images, retry a pull, select another tag or change sandbox policy. Local development images, floating tags, digests and custom repositories retain their existing remedies. Workflows with their own image resolution are unchanged.

## Verification

Exercise the pull path in `packages/serve/src/sandbox.test.ts` with split stderr chunks and stable and prerelease tags. Cover failures without an explicit missing manifest, other registries and unsuccessful reinspection after a successful pull. In `packages/cli/src/utils/relaunch.test.ts`, check the error output, stdin and exit code. Run the CLI with a local Docker stand-in that records its arguments and fails the pull. No container should start.

## Open questions

None. Additional registry messages need a reproducible failing example before extending the classifier.
