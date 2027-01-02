# Offline daemon listener occupancy

[English](2026-11-21-daemon-offline-occupancy.md) | [简体中文](2026-11-21-daemon-offline-occupancy.zh-CN.md)

## Problem

`qwen daemon status` reads a local discovery record, then probes the daemon over HTTP. Its detail command also fetches the daemon status endpoint. An operator diagnosing listener pressure needs to see how many long-lived connections hold slots even when an HTTP request cannot get through. [Issue #18004](https://github.com/QwenLM/qwen-code/issues/18004)

## Command and output

`qwen daemon status --offline` reads discovery records and their local occupancy snapshots. It skips health probes and reports health as `unchecked`, or `stale` when the recorded process is gone in the reader's addressable PID namespace. It rejects `--detail` and `--prune` because those options have live or mutating behavior.

The text view shows the total, per-surface and per-listener counts, and the sample's `asOf` time. `--offline --json` includes the same values in `streamOccupancy` with a `stale` flag. A sample is stale when its timestamp is at least 15 seconds old or in the future. A known process exit also makes the sample stale when the reader can resolve its PID namespace. With a foreign PID namespace or an unknown one on Linux, daemon liveness is unknown, health stays `unchecked`, and the sample's `stale` flag is based solely on its timestamp. A missing, unreadable or invalid sample is displayed as unavailable (`null` in JSON).

## Publication and lifetime

The regular `qwen serve` listener publishes a versioned snapshot next to its discovery record in the private `daemon/` directory (`0700` on POSIX). The managed-only gateway publishes discovery with occupancy unavailable. Hosted Harness pull-only mode runs without a local listener, discovery record or occupancy snapshot. The file name binds the sample to the port, PID, PID namespace, and the current service image's start time. It uses `startedAt` when `serviceStartedAt` is absent. The file contains the timestamp and the existing process-wide occupancy counters, including WebSockets that hold listener slots.

The publisher samples immediately and then every five seconds. It uses an asynchronous same-directory temporary file with mode `0600` and atomic rename. The timer is unreferenced and skips a tick when a write is pending. Write failures leave the last readable sample in place. The daemon's shutdown lifecycle stops the timer, waits for any pending publication, and removes the file, including when the listener closes directly or the daemon restarts for an update.

A crash can leave the record, sample, and a staging file on disk. Startup on a reused port, scheduled discovery cleanup, and stale-record or stop commands use the recorded instance identity to remove its sample and matching UUID staging files. Scheduled cleanup leaves both the record and its companion files when it cannot confirm exit, including when the PID namespace on Linux is missing or unreadable. A zombie confirmed through a local PID check counts as exited. If a record has already been lost or is invalid, cleanup leaves unidentifiable samples in place.

## Scope and verification

This work covers the local daemon discovery and command paths. The occupancy counters come from the same source as the existing HTTP status surface. Admission and connection recovery are tracked in [#17479](https://github.com/QwenLM/qwen-code/issues/17479).

- Observe the count rise and fall through the bundled CLI as a real local stream opens and closes. Verify that offline text and JSON readings report the corresponding counts and sample time.
- Use a loopback server that records socket accepts and HTTP requests. Both totals stay at zero for offline status. A regular status read reaches `/health`.
- Check stale and missing samples, port reuse, pruning, and graceful shutdown cleanup. Check that a matching PID and start time in another namespace cannot read the sample, and that cleanup keeps unknown instances and files. A reader sees a complete previous or new sample during a refresh.
- Check that incompatible flags fail before probing or pruning and that a failing snapshot write leaves the daemon available.
