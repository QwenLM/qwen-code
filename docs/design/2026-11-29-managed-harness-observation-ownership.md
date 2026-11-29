# Observe parked Turns through their original Harness

[English](2026-11-29-managed-harness-observation-ownership.md) | [简体中文](2026-11-29-managed-harness-observation-ownership.zh-CN.md)

## Problem

In [#18631](https://github.com/QwenLM/qwen-code/issues/18631), multiple control-plane instances share a Turn store while each connector holds its own Harness attachments. A replica without the original attachment can take a parked Turn's dispatch lease and advance its next observation by 15 seconds. The original observer then misses the due Turn even when its Harness can report a terminal event.

## Recovery

Give observation-only Turns a separate scan. An existence query skips boot discovery when no park is due. Otherwise, a bounded query selects parks whose original Harness boot is reachable through this connector. The observation claim locks the Session first, checks its boot and placement generation, and acquires the existing Turn lease only for a still-parked Turn at the recorded event epoch. The selected replica can reuse an attachment or passively reload it on the original boot. It verifies the boot on the exact client that sends the load, whose wire request also carries that boot. The connector reads the original journal from the saved cursor. Journal projection remains lease-fenced.

Ordinary dispatch and targeted cancellation use the existing execution path. The passive load retains the existing Workspace authorization. Observation neither takes over placement nor explicitly submits or continues a prompt. If the original boot is unreachable, the Turn still needs attested settlement through the recovery and cancellation protocols.

## Verification

With two control planes over one Store, exercise an unreachable original boot, a different boot, and two replicas able to reach the same original boot. Only the lease holder may attempt reattachment and project the original terminal event. The connector must make no load request for a mismatched boot. A cancellation must still enter normal dispatch. The DataAgent preproduction acceptance case also needs both cold file Turns to settle and their file bytes to be read back before Session retirement. The reproduction of the observation race does not establish why the first file Turn originally parked.
