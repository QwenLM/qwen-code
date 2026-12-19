# TypeScript SDK release integration tests

[English](sdk-release-integration.md) | [简体中文](sdk-release-integration.zh-CN.md)

## Problem

The TypeScript SDK release runs the full integration directory before packing the SDK. Some suites use a live model endpoint, so an endpoint outage can block an SDK release even when the code works. [Issue #15514](https://github.com/QwenLM/qwen-code/issues/15514) records the release incident.

## Design

The release gate selects the SDK suites that use the repository's fake OpenAI server. The session and streaming contract test drives the real SDK and CLI across two turns. It checks the session ID, conversation history, stream event boundaries and text deltas, successful results, and forwarding of the SDK's model option. The stdio MCP contract test drives the real SDK, CLI, and a calculator subprocess and verifies the returned tool results. The existing fixture suites cover session ID validation, permissions, lifecycle, in-process MCP, system requests, subagents, and workflows.

The shared release step clears the configured OpenAI settings and runs the same suite without a sandbox and with the job's Docker image pinned by ID. When tests are enabled, both runs must succeed before packaging. Both modes test the CLI built from the checked-out ref. Manual releases in `npm_latest` mode distribute the CLI downloaded from npm with the SDK. The existing full-suite commands still support live provider testing. For a checked-out ref that predates the new script, the release runs the integration commands and uses the model settings from the earlier release contract.

## Verification

Run the release selector in both modes with the release model settings cleared. Check that each release filter selects exactly its named integration test, that failures in either mode stop the workflow step, and that both release jobs reach packaging only after the shared gate. The shell regression tests exercise the workflow commands with stubbed integration processes. The SDK contract tests use the CLI build and the local HTTP fixture.

Endpoint preflight is tracked separately in issue #15514.
