# Observe parked Turns through their original Harness

[English](2026-11-29-managed-harness-observation-ownership.md) | [简体中文](2026-11-29-managed-harness-observation-ownership.zh-CN.md)

## Problem

In [#18631](https://github.com/QwenLM/qwen-code/issues/18631), multiple control-plane instances share a Turn store while each connector holds its own Harness attachments. A replica without the original attachment can take a parked Turn's dispatch lease and advance its next observation by 15 seconds. The original observer then misses the due Turn even when its Harness can report a terminal event.

## Recovery

Give observation-only Turns a separate scan. Match the tenant, Session, boot, event epoch and placement generation before applying the batch limit. Harness pools enumerate the local attachment cache without querying placement for every cached Session. For each selected Turn, the coordinator checks its current attachment. The observation claim locks the Session first, checks its boot, and acquires the existing Turn lease only for a still-parked Turn at the attachment's event epoch. The connector reads the original journal from the recorded event cursor. Journal projection remains lease-fenced.

Ordinary dispatch and targeted cancellation use the existing execution path. Observation cannot load or replace a Harness, re-submit a prompt, or declare an unknown file operation finished. If every original attachment is lost, the Turn still needs attested settlement through the recovery and cancellation protocols.

## Verification

With two control planes over one Store, exercise missing attachments and mismatched boots or event epochs. The ineligible replica must leave the Turn row untouched, and the eligible replica must project the original terminal event. A cancellation must still enter normal dispatch. The DataAgent preproduction acceptance case also needs both cold file Turns to settle and their file bytes to be read back before Session retirement. The reproduction of the observation race does not establish why the first file Turn originally parked.
