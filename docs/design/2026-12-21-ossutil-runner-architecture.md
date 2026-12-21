# Select ossutil for the release runner architecture

[English](2026-12-21-ossutil-runner-architecture.md) | [简体中文](2026-12-21-ossutil-runner-architecture.zh-CN.md)

## Scope

[#20375](https://github.com/QwenLM/qwen-code/pull/20375) enabled opt-in x64 routing for the CLI, Desktop, and Live Host OSS mirrors and the Managed Runtime publisher. Those four jobs still require x64 because they install the amd64 ossutil archive. The Managed Runtime Maven build remains hosted and is not part of this change.

## Design

When `ECS_RELEASE_HOST_RUNNER_ENABLED` is `true` in the official repository, the four jobs match the existing Linux release label without an architecture constraint. Otherwise they keep the hosted fallback. This does not change the switch, runner registration, release environment, or Aliyun OIDC configuration.

All four jobs fetch the shared installer from `github.com` at `github.workflow_sha` before requesting Aliyun STS credentials. Fetching from the workflow revision keeps manual reruns of older release tags from reading a missing or different installer from a tag checkout. The installer selects the pinned ossutil v1.7.19 archive using `uname -m`, rejects unsupported architectures and checksum mismatches, then smoke-tests the binary before adding its temporary install directory to `GITHUB_PATH`. The amd64 pin is unchanged. The ARM64 SHA-256 was independently computed from the versioned Alibaba Cloud CDN download; it is not a vendor-signed checksum. The mirrors keep the existing `OSSUTIL_URL` and `OSSUTIL_SHA256` overrides on x64, where they were already supported. On ARM64 the mirrors use the built-in pin so an existing x64 override cannot select the wrong binary. Managed Runtime uses only the built-in pins on both architectures.

## Validation and rollout

Verify that the four jobs keep their hosted fallback and that the installer selects both archives, rejects invalid bytes, and publishes the job-local path only after a successful smoke check. Before enabling the switch, use an approved release runner to install ossutil and run `ossutil config` with dummy credentials, without uploading anything. Confirm the existing release-pool trust requirements and compatible capacity for the other jobs sharing this switch. Leave the switch disabled if those requirements aren't met.
