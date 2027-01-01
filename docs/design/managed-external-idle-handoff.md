# Explicit external workspace handoff

[English](managed-external-idle-handoff.md) | [简体中文](managed-external-idle-handoff.zh-CN.md)

## Problem and scope

A completed turn can leave session-isolated external storage owned by a READY binding. Another session must not steal it. Keep the old public session ACTIVE. Do not close, delete, or stop the persistent Personal Worker.

## Design

Use the authenticated Local Resources preview and explicit release on the original binding and generation. Only support registered, session-isolated external file runtimes with a released holder, no members and no work. Keep shared, shell, ephemeral and unknown runtimes out. Recheck admission and ownership under the existing idle drain transaction; stop the original runtime and persist a matching receipt before any handback. On failure never assume a stop; clients refresh rather than forcing acquisition. A subsequent turn competes normally for a new binding.

When an idle release resumes in DRAINING without a JDBC receipt, check the original lease for a confirmed stop before replaying file tool acknowledgements. A stopped lease rejects those requests. Only a fresh, pinned attestation with the gateway's receipt hint permits reading the proof. Validate and persist the receipt before releasing storage. If the worker is live, require the usual acknowledgements before stopping it. Test interruption after a settled file write and gateway confirmation but before the JDBC commit. Retry must neither acknowledge again nor stop a second time. Missing or invalid evidence must leave storage held.

## Wait display and verification

Use workspace_wait for the selected turn rather than inferring busy from Worker load. Time only the active wait; normal progress uses the turn clock. Cover duplicate events, reload, cancellation and end. Test old and new session re-entry, stale targets, active work and absent stop evidence. Automatic retirement and holder disclosure are out of scope.
