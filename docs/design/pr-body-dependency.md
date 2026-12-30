# A3: PR body dependency candidates

[English](pr-body-dependency.md) | [简体中文](pr-body-dependency.zh-CN.md)

## Problem and scope

`session-stack.ts` skips trunk bases. Fork PRs all targeting `main` therefore provide no branch evidence. A3 adds an isolated `pr-body-dependency.ts` and sibling test under `packages/web-shell/client/components/sidebar/`. It does not change stack inference, render body content, execute description text, or persist body content; the existing PR panel supplies the fetched discussion for opt-in confirmation.

## Decision

Use existing remark parsing to inspect plain lines in top-level paragraphs and direct list items, not quotes, code, HTML-only blocks or nested examples. A Markdown paragraph that starts after a blank line inside an HTML wrapper remains a top-level paragraph and is eligible. Match only `Depends on` or `Stacked on` (case insensitive, optional colon) followed by one literal `#N`, `owner/repo#N` or `https://github.com/owner/repo/pull/N`. Allow Markdown emphasis around the declaration label or reference, optional `Draft,`, a period before explanatory text and a soft-wrapped declaration split after `on`. Never interpret instructions or infer from mentions; a post-period note rejects another dependency declaration phrase but not explanatory prose that merely mentions the phrase. A continuation line starting with a connective or reference token and naming another PR makes the paragraph ambiguous. For an explicit `Merge order:` or `Stacked — merge order:` chain (`→` or `->`), require distinct same-repository references; the terminal may be the current number, `this PR`, a `(this PR)` label (including `#N`/`PR N`) or a same-repository qualified/URL reference. A bare `Order:` clause or a `Merge order:` clause following a declaration (on the same line or at a sentence start after a wrap) is checked as a consistency constraint against that candidate; a bare `Order:` never creates one by itself. Only the immediate predecessor counts; malformed or conflicting declarations yield no candidate.

Resolve against the supplied GitHub base repository, never the fork head. Return only a positive safe PR number or no candidate. Collapse duplicates; reject conflicting, malformed, foreign or self declarations rather than choosing by order. Each child is independent: two children can name one parent without becoming a chain.

## Acceptance and follow-up

Test valid spellings, exclusions, ambiguity, fork fan-out and unchanged trunk behavior using focused Vitest suites. A number may identify an issue or several sessions. In the PR panel offer a candidate only for a complete discussion matching the active trusted workspace and a unique delivery in the current session. Exclude managed mode, unavailable built-ins, excerpts and stale responses. After explicit confirmation refresh the discussion, verify the upstream PR and recheck context before dispatch; freshness is bounded from before the refresh starts so a slow response cannot revive an old body, and an in-flight check can be cancelled or retried. Never send body text or fall back to a manual command.

`/pr depends <delivery-url> <upstream-url> --if-empty` uses A2's sidecar lock and archive resolution. Recheck identity, delivery role, uniqueness and data integrity inside the lock. Identical dependencies succeed without writing; conflicts require refresh. Reject guarded clear and unknown flags. Manual replacement and clear stay unchanged. Test concurrent confirmations, intervening manual writes, old CLI refusal, desktop/mobile and managed-host isolation. A8 owns deletion serialization and remains a separate merge prerequisite.
