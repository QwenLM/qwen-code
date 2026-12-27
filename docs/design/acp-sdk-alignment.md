# ACP SDK alignment

[English](acp-sdk-alignment.md) | [简体中文](acp-sdk-alignment.zh-CN.md)

## Scope

The harness uses SDK 0.22.1 while the CLI, bridge, channel base, serve,
Qwen Live and VS Code use 0.14.1. Upgrade these six together so both sides
of the bridge agree on the client interface. Keep protocol version 1.
Leave close, fork and changes to terminal authentication for separate work.

## Compatibility

Use the stable list and resume names in the agent, clients and outbound
transport guard. Keep the existing wire methods and terminal launch arguments
in `_meta`. Reject boolean values before dispatch because every advertised
config option is a select. Keep the existing MCP transport allowlist.

## Acceptance

Build and typecheck all consumers. Verify that initialization preserves
auth metadata, listing and resuming reach the agent, boolean model values
are rejected, and terminal kill requests still validate in the bridge.
