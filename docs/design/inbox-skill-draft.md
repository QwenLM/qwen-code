# Inbox: from corrections to skill drafts (#22553)

[English](inbox-skill-draft.md) | [简体中文](inbox-skill-draft.zh-CN.md)

## Problem and scope

Repeated redirects to developer sessions lose their destination in generic correction guidance. Active experience already feeds the workspace planner, but operators cannot reuse it as a skill. This first slice learns a preference, not proof of successful execution.

## Design

In `policy-proposal-rules.ts`, specialize PR experience candidates only for unanimous live redirects to existing developer sessions across distinct cases without positive counterexamples. Keep mixed feedback generic. Reuse proposal review, evidence links, scoped retrieval and rollback. Never memorize a concrete destination or copy an episode summary.

In `InboxLearningPanel.tsx`, derive a local `SKILL.md` preview from saved active guidance when learning is enabled. Use fixed metadata based on event kinds, quote operator text as evidence, include scope, verification and stop conditions. Do not install files, send data or change permissions. Downloaded drafts are independent copies; review them before installation.

## Acceptance and follow-up

Test mining, mixed evidence, preview contents and inactive entries. Verify the generated front matter and no automatic writes. Automatic installation, outcome-based promotion, budgeted routing and failover remain separate work. How many verified successes should qualify a routine for promotion remains open.
