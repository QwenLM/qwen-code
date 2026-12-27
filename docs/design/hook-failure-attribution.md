# Failure attribution for non-command hooks

[English](hook-failure-attribution.md) | [简体中文](hook-failure-attribution.zh-CN.md)

## What the event records

HTTP, prompt and function hooks have no exit code. Their error messages can contain URLs, credentials or model output. To diagnose failures without sending that text, runners assign a fixed error type at the point of failure. The `hook_call` usage event preserves the runner’s `success` flag as 1 or 0. A value of 1 can mean the operation may continue even after a failure. Two fields explain what happened.

- `outcome` describes the result. The lifecycle parser and usage logger both accept `success`, `blocked`, `error`, `timeout` and `cancelled`.
- `error_type` identifies the cause when known. A non-blocking HTTP timeout can produce `success=1`, `outcome=timeout` and `error_type=timeout`. If `onFailure: block` turns it into a block, the event reports `success=0`, `outcome=blocked` and retains `error_type=timeout`. A deliberate denial alone has no error type.

Command hooks keep their existing payload, including `success` and `exit_code` when available. Both new fields are omitted even for an asynchronous launch, whose final result is still pending.

## Error types

| Value                   | Cause                                                     |
| ----------------------- | --------------------------------------------------------- |
| `url_validation`        | URL format, allowlist or URL-level SSRF check failed      |
| `resolved_host_blocked` | Network policy blocked a DNS-resolved address             |
| `http_status`           | HTTP response outside the 2xx range                       |
| `invalid_response`      | Malformed HTTP JSON, or empty or truncated model response |
| `transport_error`       | HTTP request or response body read failed                 |
| `timeout`               | Hook exceeded its time limit                              |
| `cancelled`             | Caller cancelled execution                                |
| `model_error`           | Model selection or invocation failed                      |
| `callback_error`        | Function hook callback failed                             |
| `execution_error`       | Setup, serialization or other execution failure           |
| `unknown`               | Invalid type or failure without a more specific cause     |

The first check examines the URL itself. A blocklisted hostname, a cloud metadata endpoint or a prohibited private or link-local IP literal produces `url_validation`. If the URL passes but DNS returns a prohibited address, the hook reports `resolved_host_blocked`.

Prompt hooks still allow the operation when model text fails JSON parsing or schema validation. That path reports success without an error type.

## Fallback rules

The usage logger drops unrecognized outcomes and applies the first matching rule. It never infers a cause from free text.

| Condition                                                 | Emitted `error_type`                       |
| --------------------------------------------------------- | ------------------------------------------ |
| Explicit type supplied                                    | Keep an allowed value, otherwise `unknown` |
| `outcome` is `timeout` or `cancelled`                     | Same as `outcome`                          |
| `outcome` is `error`, or no valid outcome and `success=0` | `unknown`                                  |
| Otherwise                                                 | Omit the field                             |

## Verification

Check that lifecycle parsing and usage attribution accept all five outcomes. Removing one from the shared list must fail both test suites. Verify that blocking preserves the original cause, command payloads stay unchanged and serialized events exclude raw errors, output and arbitrary strings supplied as attribution fields.
