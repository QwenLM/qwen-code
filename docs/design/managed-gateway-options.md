# Managed gateway options

[English](managed-gateway-options.md) | [简体中文](managed-gateway-options.zh-CN.md)

## Scope and migration

After #22269, `serve --managed` ignores standalone `WORKER_GATEWAY_*` variables when spawning a gateway. Keep that isolation: inheriting an old Java URL or token can change the control plane or authentication. Use `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_MANAGEMENT_TOKEN` for management authentication.

For a spawned gateway (`QWEN_MANAGED_LOCAL_WORKER_GATEWAY=true` with an `ENTRY`), use the prefix `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_` with these suffixes:

| Suffix                    | Value                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALLOW_ANONYMOUS_PAIRING` | Boolean. Set `false` to disable anonymous pairing starts; otherwise the gateway defaults to allowing them.                                               |
| `MIN_PROTOCOL_VERSION`    | Positive safe integer                                                                                                                                    |
| `MIN_CLIENT_VERSION`      | Two or three numeric components, e.g. `1.2.3`; optional `v` prefix and prerelease/build suffixes do not affect comparison                                |
| `MAX_PAYLOAD_BYTES`       | Positive safe integer in bytes; effective range is 65,536–2,147,418,111 (64 KiB floor; larger values exceed the ws signed 32-bit limit and are rejected) |

Supply the settings again on restart. Empty or absent values leave gateway defaults in effect. These options do not enable the gateway or configure an external process.

For Java workspace registration, run a standalone gateway with `WORKER_GATEWAY_JAVA_API_URL`, `WORKER_GATEWAY_JAVA_OPERATOR_TOKEN` and optionally `WORKER_GATEWAY_JAVA_OPERATOR_HEADER`. There is no managed CLI equivalent. Set `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_URL` to its public endpoint and set `PROVIDER_URL`, `PROVIDER_TOKEN` and `PROVIDER_ID` under the same managed prefix to match the gateway. Verify workspace registration, not just health.

## Implementation and acceptance

In `packages/serve/src/managed-local-worker-gateway.ts`, resolve options only for spawn, validate before restart stops the daemon, then emit canonical child variables after filtering inherited settings. Keep the standalone CLI unchanged. Verify explicit false, integer bounds, version forwarding, missing and stale settings, invalid restart input and external mode. Check pairing against a real gateway.
