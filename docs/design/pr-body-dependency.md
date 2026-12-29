# A3: PR body dependency candidates

[English](pr-body-dependency.md) | [简体中文](pr-body-dependency.zh-CN.md)

## Problem and scope

`session-stack.ts` skips trunk bases. Fork PRs all targeting `main` therefore provide no branch evidence. A3 adds an isolated `pr-body-dependency.ts` and sibling test under `packages/web-shell/client/components/sidebar/`. It neither changes stack inference nor fetches, renders, executes or persists body content.

## Decision

Use existing remark parsing to inspect plain lines in top-level paragraphs and direct list items, not quotes, code, HTML blocks or nested examples. Match only `Depends on` or `Stacked on` (case insensitive, optional colon) followed by one literal `#N`, `owner/repo#N` or `https://github.com/owner/repo/pull/N`. Allow a leading bold declaration, optional `Draft,` and a period before explanatory text. Never interpret instructions or infer from mentions. For an explicit `Merge order:` or `Stacked — merge order:` chain (`→` or `->`), require distinct same-repository references ending at the current number, `this PR` or a label with `(this PR)`. Only the immediate predecessor counts; conflicting declarations yield no candidate.

Resolve against the supplied GitHub base repository, never the fork head. Return only a positive safe PR number or no candidate. Collapse duplicates; reject conflicting, malformed, foreign or self declarations rather than choosing by order. Each child is independent: two children can name one parent without becoming a chain.

## Acceptance and follow-up

Test valid spellings, exclusions, ambiguity, fork fan-out and unchanged trunk behavior using focused Vitest suites. A number may identify an issue or several sessions. PR verification, exact session selection, confirmation and binding await A2; no protocol or runtime consumer here.
