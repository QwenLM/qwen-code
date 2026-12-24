# Codex diagnostics for Qwen sessions

[English](codex-session-diagnostics.md) | [简体中文](codex-session-diagnostics.zh-CN.md)

## Problem and scope

The cached host probe reports executable availability, not whether Codex can connect. Its raw output can contain private data. Keep Qwen as the main agent. Do not change collaboration, mentions, execution, or host availability.

## Design

- Serve advertises `codexDiagnostics` per eligible workspace in capabilities, without running a program. Web Shell Settings → Daemon uses the selected workspace ID and resets results on workspace changes.
- Only an explicit test sends `POST /workspaces/:workspace/codex/diagnostics`. Require strict operator access on the local primary listener, a trusted active local runtime and `first-responder` policy. Exclude sandbox and hosted deployments. Recheck eligibility before starting the second process. Never accept executable or environment input from the browser.
- Reuse `program-probe.ts` for `QWEN_AGENT_CODEX_PATH`, PATH and minimum version in the selected environment. Probe only Codex, fresh on retry. An unrecognized version still permits a handshake. Return only fixed states and normalized numeric versions.
- Use bounded `codex app-server --listen stdio://` with `initialize`, `initialized`, then `account/read` with `refreshToken: false`. Only explicit missing account with required authentication means signed out. Unknown account data is not proof of login. Do not inspect credentials, log output, install, sign in, create threads or send model requests. Terminate the process tree after the check.

## Acceptance and risks

Test missing, old and unusual versions, handshake failure, timeout, unknown and signed-out accounts, redaction, routing and retries. Opening settings must not spawn a program. Verify collaboration stays closed when disabled. A successful local connection does not prove model access. No open decisions.
