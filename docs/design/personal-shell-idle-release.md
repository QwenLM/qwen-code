# Release an idle Personal Worker Shell runtime

[English](personal-shell-idle-release.md) | [简体中文](personal-shell-idle-release.zh-CN.md)

## Problem

A completed foreground Shell turn can leave a session-isolated runtime holding the directory. Another conversation waits for access. The individual release action in runtime diagnostics currently accepts only the Files profile on external workspaces.

## Decision

Allow an explicit release of a personal foreground Shell runtime through the existing remote confirmation. The broker and the transactional idle check use the same profile predicate. The preview grants no authority. At commit the session, binding generation, personal registration, holder, members, pending work and tool executions must still pass the existing idle checks. Keep automatic shutdown and gateway receipt recovery limited to Files.

The original Worker must acknowledge the tools and confirm its drained stop. A failed stop keeps the holder. A retry requires that same proof or an exact receipt already committed for this binding. After handback a matching receipt permits finishing the interrupted bookkeeping even if another session now holds the directory. The release only retires the selected runtime. Both conversations stay open.

## Acceptance

Keep A open after a command, queue a command in B, release A individually and let B acquire the directory. Release idle B and run another command in A. Verify a new binding and preserved histories. Refuse a live member or execution, an unrelated actor, an unconfirmed stop and a stale generation. Interrupt after handback, let B acquire the directory and retry the old release. B must keep its holder.
