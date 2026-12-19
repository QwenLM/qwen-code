# ACP permission rejection feedback

[English](acp-permission-rejection.md) | [简体中文](acp-permission-rejection.zh-CN.md)

## Scope

[Issue #12055](https://github.com/QwenLM/qwen-code/issues/12055) asks how a model can learn why a user refused a tool. An ACP client can attach feedback to the existing permission result. The turn still stops. The next prompt can use the cancelled tool result in history. Client input controls and same-turn retries are separate work.

## Wire format

Use the optional namespaced field in the [permission response](../developers/daemon/04-permission-mediation.md#acp-transport-vote-response-format).

```json
{
  "outcome": { "outcome": "cancelled" },
  "_meta": { "qwen-code/rejectionReason": "Keep the workspace read-only." }
}
```

Clients may also select the offered `cancel` option. The namespaced key takes precedence over the legacy `rejectionReason` key. Ignore feedback on approval. Fold line breaks and tabs into spaces, strip ANSI, control and bidirectional formatting characters, trim and retain up to 1024 Unicode code points. Empty or non-string input contributes no feedback.

## Attribution and delivery

Apply voter eligibility before attributing feedback. At consensus, use the deciding vote's reason or the first eligible reason for that option. Keep feedback scoped to the parent call and append it once across deadline reconstruction. A daemon timeout or closed session must not imply an intentional user rejection. Treat text as untrusted user input visible in history. Exclude feedback from audit callbacks, the audit ring and the resolved-request cache.

## Verification

Run the bridge round-trip and mediator tests plus the CLI batch rejection and prompt history suites. Check that a cancelled call retains its feedback exactly once, siblings remain unchanged, and the next prompt sees the result without executing the denied tool.
