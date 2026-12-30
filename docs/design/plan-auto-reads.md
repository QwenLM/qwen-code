# Read approvals in Plan with Auto

[English](plan-auto-reads.md) | [简体中文](plan-auto-reads.zh-CN.md)

## Problem

Entering Plan changes the active mode even when the execution policy stays Auto. A pending read could therefore prompt immediately, skip the usual review of a trusted server, or lose the shortcut for an authorized query. A user should be able to plan with the same read approvals while Plan continues to constrain changes.

## Decision

Decide eligibility after resolving the invocation and applying permission rules. The CLI scheduler and ACP consume the same decision. Keep the active mode, hook inputs and child workflow in Plan. Use Auto only to decide eligible calls. Preserve explicit rules, mandatory interactions, host-managed file access and allow-only restrictions.

- Ordinary file reads, searches, directory listings and image crops use Auto's existing path checks. Sensitive paths retain their existing checks, including resolved symlink targets. Web requests and MCP resource reads get the same classifier and fallback behavior as Auto.
- Pin text-only skills before direct approval or classifier review. Exclude hook registration, tool grants, command fallbacks and special bundled actions. Check the resolved built-in Explore definition and launch effects before reviewing a delegation. A name alone cannot grant access.
- A pending MCP call needs a complete read-only contract before Plan can send it to Auto. An existing server grant still receives Auto's extra review. Missing annotations cannot turn a pending call into an approved read. Explicitly mutating tools stay blocked, even on a trusted server. Recheck read eligibility on reconnect.
- Shell and Monitor keep the Plan write check ahead of execution. Reuse Auto's read checks for external working directories and narrowly authorized queries. The sandbox shortcut for general tasks stays exclusive to ordinary Auto.

The permission check records the policy revision so an outstanding classifier result cannot authorize a read after a policy change. Re-evaluate replacement inputs independently. Never infer read-only status from an informational confirmation, the user's wording or an arbitrary tool name.

## Verification

Compare paired interactive calls in Auto and Plan with Auto. Count approval requests and classifier calls separately. Exercise explicit ask and deny rules, unavailable classifiers, changes during review, changed skill contents, reconnects and custom agents shadowing Explore. Verify writes remain blocked and the session stays in Plan. No settings migration is required.
