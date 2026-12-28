# Hosted Harness transport for private services

[English](2026-11-26-hosted-harness-transport.md) | [简体中文](2026-11-26-hosted-harness-transport.zh-CN.md)

## Deployment

A control plane and a Hosted Harness in different Pods may share a private network operated by one team. With pull-only scheduling, the Harness opens outbound connections to the control plane without binding a non-loopback inbound listener, and defaults to HTTPS for a remote Runtime Broker. A plaintext Service deployment otherwise needs an outbound proxy to give the Broker a loopback address. Operators who accept plaintext on this network can connect directly to the remote HTTP Broker origin. [Issue #18409](https://github.com/QwenLM/qwen-code/issues/18409)

## Startup arguments

| Process and connection          | Argument (default `true`)              | Effect of `false`                                                                           |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| Node, outbound Harness → Broker | `--managed-runtime-broker-require-tls` | Accept a canonical remote HTTP Broker origin at startup and when a workspace tool calls it. |

The Node CLI accepts the literal values `true` and `false`. Without `QWEN_HOSTED_HARNESS_WORK_URL`, Hosted Harness remains loopback-only and an unexpected non-loopback resolution of `localhost` remains a startup error. The Harness requires a configured bearer token and capability digest on every startup. HTTPS still authenticates certificates. A caller that selects remote HTTP accepts that the network between the workloads can read or change requests, including service credentials.

## Implementation and verification

The serve command passes `--managed-runtime-broker-require-tls` to Hosted Harness profile validation. The Broker client consumes its setting again when constructing the actual tool request. Other clients that share the URL parser use its strict default. Java preflight can inspect a shared credentials file and remind operators about HTTPS or `--managed-runtime-broker-require-tls=false`, but cannot observe a remote Node process's arguments.

Run the packaged CLI with the argument omitted and with `--managed-runtime-broker-require-tls=false`. Check that the default rejects a remote HTTP Broker, that an unauthenticated request is denied, and that a credentialed tool turn receives the Broker's result over HTTP. [Deployment example](../../packages/managed-agent-server/README.md#private-service-connections)
