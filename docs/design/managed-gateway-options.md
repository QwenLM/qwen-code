# Managed gateway options

[English](managed-gateway-options.md) | [简体中文](managed-gateway-options.zh-CN.md)

## Scope and migration

After #22269, `serve --managed` ignores standalone `WORKER_GATEWAY_*` variables when spawning a gateway. Keep that isolation: inheriting an old Java URL or token can change the control plane or authentication. Use `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN` for management authentication.

An ordinary `qwen serve --managed` now spawns the bundled `worker-gateway` with `QWEN_MANAGED_LOCAL_WORKER_GATEWAY` unset, allocating per-instance loopback ports; see [bundled-worker-gateway.md](bundled-worker-gateway.md). Setting `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` is only needed to force the spawn path explicitly (it keeps the historical 8780–8782 defaults), and `ENTRY` still selects a custom entry. For a spawned gateway, use the prefix `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_` with these suffixes:

| Suffix                    | Value                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALLOW_ANONYMOUS_PAIRING` | Boolean. Set `false` to disable anonymous pairing starts; otherwise the gateway defaults to allowing them.                                               |
| `MIN_PROTOCOL_VERSION`    | Positive safe integer                                                                                                                                    |
| `MIN_CLIENT_VERSION`      | Two or three numeric components, e.g. `1.2.3`; optional `v` prefix and prerelease/build suffixes do not affect comparison                                |
| `MAX_PAYLOAD_BYTES`       | Positive safe integer in bytes; effective range is 65,536–2,147,418,111 (64 KiB floor; larger values exceed the ws signed 32-bit limit and are rejected) |

Supply the settings again on restart. Empty or absent values leave gateway defaults in effect. These options do not enable the gateway or configure an external process.

For a standalone or external gateway's Java workspace registration, run it with `WORKER_GATEWAY_JAVA_API_URL`, `WORKER_GATEWAY_JAVA_OPERATOR_TOKEN` and optionally `WORKER_GATEWAY_JAVA_OPERATOR_HEADER`. When managed-local spawns the official bundled Gateway entry on loopback, it auto-generates an ephemeral management token if `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN` is unset, injects its loopback Java internal operator URL and runtime broker token automatically, and exposes same-origin Worker management. Non-loopback `publicHost` bindings still require an explicit management token. Custom spawn entries, non-loopback or non-HTTPS management origins, and path-prefixed URLs do not receive an auto-generated token, that operator credential, or the same-origin management proxy. If a management token was explicitly supplied but same-origin management is disabled, managed-local keeps local service and sessions running and prints a warning without the token. Point `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL` at the external gateway's public endpoint and configure `PROVIDER_URL`, `PROVIDER_TOKEN` and `PROVIDER_ID` under the same managed prefix to match it.

## Implementation and acceptance

In `packages/serve/src/managed-local-worker-gateway.ts`, resolve options only for spawn, validate before restart stops the daemon, then emit canonical child variables after filtering inherited settings. Keep the standalone CLI unchanged. Verify explicit false, integer bounds, version forwarding, missing and stale settings, invalid restart input and external mode. Check pairing against a real gateway.
