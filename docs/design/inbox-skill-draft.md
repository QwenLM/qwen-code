# Inbox: from corrections to skill drafts (#22553)

[English](inbox-skill-draft.md) | [简体中文](inbox-skill-draft.zh-CN.md)

## Problem and scope

Repeated redirects to developer sessions lose their destination in generic correction guidance. Active experience already feeds the workspace planner, but operators cannot reuse it as a skill. This first slice learns a preference, not proof of successful execution.

## Design

Learn a developer-session preference only from unanimous live redirects on at least two distinct PR cases in the same group. Verify the destination against its live workspace session and its create or worktree binding for the exact PR. Exclude private, review, verification and unconfirmed destinations. Record only the verification result. Older records without this check cannot establish a preference.

An explicit defer or cancellation also breaks unanimity. Recompute the candidate from current evidence when mining again and before acceptance. Supersede an obsolete proposal and reject stale confirmation. Feedback in another group leaves a valid preference intact. Reuse scoped experience retrieval. Never memorize a destination ID or copy an episode summary.

When learning is enabled, derive a local `SKILL.md` preview from active experience in an authorized workspace. Withhold both preview and download when the text contains a linked evidence ID, an authorization header or a recognized credential. Detection cannot identify every unlabelled secret in free text. Review the independent copy before installing it. The draft uses fixed metadata based on event kinds, quotes operator text as evidence and includes scope, checks and stop conditions. Generating it never installs files, sends data or changes permissions.

## Acceptance and follow-up

Test mining, mixed evidence, preview contents and inactive entries. Verify the generated front matter and no automatic writes. Automatic installation, outcome-based promotion, budgeted routing and failover remain separate work. How many verified successes should qualify a routine for promotion remains open.
