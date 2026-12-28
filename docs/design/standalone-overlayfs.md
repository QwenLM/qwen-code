# Standalone sessions on OverlayFS

[English](standalone-overlayfs.md) | [简体中文](standalone-overlayfs.zh-CN.md)

## Problem and scope

In [#21703](https://github.com/QwenLM/qwen-code/issues/21703), the daemon rejected its cached Conversations root until restart. In a controlled reproduction, changing the reported inode for the root causes 503 on list, detail, load and prompt. Changing the active session directory alone causes 409 on load and prompt. The original kernel event remains unknown.

Preserve history, files, session ID, agent generation and in-flight work. Keep existing API, SDK, storage and host contracts. Do not restart or automatically resubmit a message.

## Decision

On Linux OverlayFS, hold a read-only, no-follow directory descriptor for the trusted root in the standalone service and one for each released session directory. The ACP process holds its own pair per managed binding. Release descriptors on binding replacement, removal and shutdown.

For a changed inode, compare the original descriptor with a fresh one. Both must still resolve to the canonical path and match the original kernel mount and inode in `/proc/self/fdinfo`. Compare those fields as exact strings, independently of the inode returned by stat. Require both handles to agree on the current verifiable inode, device, owner and private directory mode. Repeat existing path checks against this observation. Missing evidence leaves the original strict checks in force.

Only standalone reads, restore and user prompt/continue may use the observation. The resident runtime must pass admission and ownership checks. Never publish the updated number into the shared Live boot path. Keep the released binding and its event epoch intact. ACP checks execution independently. Root recovery skips deletion reconciliation, rejects pending deletion for the target, and cannot recreate a missing directory. Normal workspace, Live, creation and deletion paths keep their strict checks.

## Verification and limitations

Exercise root, child and simultaneous inode changes with the real daemon and ACP and simulated stat results. Require the same session generation, successful follow-up messages and a usable sibling. Move the directory aside and replace it with a new private directory. A replaced child must still return 409, a replaced root 503. Check mismatched mounts, changed kernel identity and unavailable evidence in unit tests.

This adds descriptors and local filesystem checks on OverlayFS. An already running old binary cannot establish evidence retroactively. A lost shared root can still affect all sessions under it. Validate the original trigger on the deployment kernel before attributing the field incident to inode renumbering.
