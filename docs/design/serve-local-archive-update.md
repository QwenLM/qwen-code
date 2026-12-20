# Updating local extensions in Serve

[English](serve-local-archive-update.md) | [简体中文](serve-local-archive-update.zh-CN.md)

## Problem

An operator who installed a ZIP may delete the staging file after installation. A local installation has no upstream URL for the regular update operation. Removing and reinstalling it breaks continuity for workspace activation overrides and leaves a gap if installation fails.

## Protocol

A server advertising `local_extension_atomic_update_v1` accepts `POST /extensions/:extensionId/update-local`. The caller needs mutation access, explicit consent, and a trusted registered workspace. The body contains `workspaceId`, `consent: true`, the installed `expectedVersion`, the candidate `version`, and an absolute `source` inside that workspace named `<lowercase SHA-256>.zip`. The compressed limit is 100 MiB. The digest binds the staged bytes to the request. The caller must independently trust the package.

The response is HTTP 202 with an operation ID. Poll `GET /extensions/operations/:operationId` through completion. A rejected request, failed preparation, or failed precondition leaves the installed artifact intact. A runtime refresh failure after commit requires reconciliation before use. The existing operation status distinguishes these outcomes.

## Design

The Serve route snapshots the file before extracting it, verifies its digest, and cleans up the snapshot. The core extension manager stages a local replacement using the installed source as its stable identity. Details report the replacement's verified `archiveSha256` separately. The candidate must match the installed ID, name, and requested version. The existing store commit checks the artifact generation and active readers. The operation uses the existing turn drain and runtime refresh mechanisms. Different versions cannot run concurrently in one store.

## Acceptance

Update a local extension with the original file removed. Check its ID, version, digest and activation overrides after reload. Reject missing consent, a path outside the workspace, a corrupt digest, a mismatched version or name, and non-local installs. Check that an active pinned turn blocks commit and that the old artifact survives a failed preparation.
