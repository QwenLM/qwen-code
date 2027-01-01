# Strict Watch and Fix startup

[English](strict-watch-start.md) | [简体中文](strict-watch-start.zh-CN.md)

## Problem and scope

A watch can request autonomy or an initial audit, but neither requires real-environment evidence. Persist a verification policy independently of Ask/Auto. Do not change permissions, wakeups, the central driver, other routes, Web Shell or SDK.

## Contract

- Both session start POST routes in `autofix-pr-session-start.ts` accept `strict?: boolean`. Only `true` adds `--strict` before the instruction separator. Admission queues a skill prompt, not a completed prepare.
- The bundled skill forwards the flag to `autofix_pr` prepare. CLI `prepare` stores `AutofixPrState.strict` at the top level, alongside autonomy, not inside the replaceable schedule. Omission preserves it on resume, takeover and worktree recreation. New ordinary watches omit it; no migration or new grant is needed.
- `prepare`, sync/async status watch entries and `round-begin` watch summaries expose the active flag. `schedule` and `--again` include it in tick prompts. A missing flag means ordinary verification, not permission to skip confirmation.
- Strict fix rounds handle trusted comments, failing CI and conflicts, repeatedly audit the full PR blind and adversarially, then exercise the real boundary. Fixes restart the loop; missing evidence cannot count as verified. Use A/B and mutation checks where applicable.

## Limits and acceptance

Independent post-fix auditing requires a capable daemon with `serve.autofixPr.centralDriver` and `serve.autofixPr.audit.enabled` and separate driver integration. This slice neither enables it nor certifies a head. Verify true/false/invalid POSTs, CLI and tool forwarding, old states, both checkout modes, resumed ticks and unchanged approval gates. No open startup decisions.
