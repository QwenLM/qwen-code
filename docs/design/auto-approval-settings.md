# Web Shell Auto approval settings

[English](auto-approval-settings.md) | [简体中文](auto-approval-settings.zh-CN.md)

## Gap and decisions

Settings omits the hidden `permissions.autoMode` schema. Expose only `classifier.stage1Model`, `classifier.stage2Model`, `classifier.timeouts.stage1Ms`, `classifier.timeouts.stage2Ms` and `hints.{allow,softDeny,hardDeny}` through the existing serve workspace settings routes. Use fresh scoped leaf writes and deletes, never replace the parent. Respect trust, workspace availability and System locks on both routes; secondary writes are workspace-only. No generic array support, approval changes or telemetry.

## Interaction and acceptance

Group searchable Web Shell Settings rows. Accept model IDs or `authType:modelId` and integer milliseconds from 1000 through 2147483647 (timer limit). Edit only local hint entries because layers combine; preserve legacy `deny`. These preferences are not permission rules. Use reset to inherit. Restart and open a new session; existing sessions are not hot-updated. Verify validation and persistence errors, locks, reload, sibling preservation and keyboard use in narrow Chromium. No open questions.
