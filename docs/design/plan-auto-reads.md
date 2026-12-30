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

If the classifier is unavailable, Plan offers one-time approval or rejection. Neither choice leaves Plan or changes its Auto policy. Only ordinary Auto offers a switch to Default. Approving the prompt resets the consecutive failure count, including after a web search. Session totals are retained until the session limit triggers recovery.

## Verification

Compare paired interactive calls in Auto and Plan with Auto. Count approval requests and classifier calls separately. Exercise explicit ask and deny rules, unavailable classifiers, changes during review, changed skill contents, reconnects and custom agents shadowing Explore. Verify writes remain blocked and the session stays in Plan. No settings migration is required.

## Skill hook trust

A skill can install callbacks that run well after it is loaded. The classifier sees a skill name and arguments and cannot attest to those callbacks. Auto and Plan with Auto must share a separate decision for hook registration. An installed package, workspace trust and an ordinary skill allow rule do not establish that its hooks were reviewed.

- Accept bundled definitions and exact approvals provisioned by a trusted host or explicitly saved by a user. Bind approvals to the source, skill identity, instruction body, hook definitions and referenced script contents. A project decision also binds the workspace. Keep approvals outside the repository. A non-bundled skill needs a trusted workspace to reuse an approval.
- For HTTP hooks, show the destination origin and path, custom header names and allowed environment variable names. Omit credentials, query strings, fragments and header or variable values.
- When a new hook would register, require a human decision. Keep one-time consent local to that registration. Let an unchanged, still registered hook load again without asking. Exclude commands whose executable inputs cannot be pinned from reusable approvals.
- Pin the reviewed input, recheck before registration and before dispatch, and check it again on resume. When hooks are disabled, load only the text and never arm that skipped registration on resume. Tool grants, explicit rules and Plan write restrictions remain independent.

Verify fresh consent, reuse in both directions, disabled hooks, changed instructions, definitions and scripts, different roots, cancellation, resume, explicit rules and the original paired calls.

### Provisioning and revocation

An approval created before the digest included the instruction body cannot be reused. The host must reverify and reprovision it, or the user can review the new registration. Unchanged matching approvals work in either mode without a prompt or classifier request.

A host that already verifies installed artifacts can call `managedSkillHookApproval` from `@qwen-code/qwen-code-core/hooks/skill-hook-trust.js` with the resolved skill in the target user's configuration context. After verification it atomically writes the returned digest as 64 UTF-8 characters without a newline at the returned file path. An undefined result means there is no reusable approval. Never populate this record from an unverified workspace. The CLI does not independently verify or enroll third-party packages.

Managed, user and project records have distinct keys under `~/.qwen/hooks/skill-trust/` or the corresponding configured user home. Removing a record revokes that durable decision for new registrations. Existing session hooks remain until removed or the session ends. The runtime checks the entry script again before dispatch. Old history without a matching fingerprint restores the instructions only in Auto.

Reusable decisions cover HTTP definitions and supported commands with a literal script path. The script check covers up to 32 text entry files totaling 1 MiB. It does not attest to interpreters, imported dependencies or remote services. Unresolved commands get a one-time prompt. Supplying arguments or changing the model can independently require classification. Hook trust cannot approve extra tool grants and does not sandbox the hook code itself.
