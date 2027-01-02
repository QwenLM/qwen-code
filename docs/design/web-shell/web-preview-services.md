# Web preview services (S1)

[English](web-preview-services.md) | [简体中文](web-preview-services.zh-CN.md)

## Gap and scope

A blank Web Preview requires typing even when this session already reports a URL. Shell task summaries have a command and an optional output file, not inline logs. Do not infer ports, read files, inspect chat, scan, probe, forward or change polling.

## Design

`App.tsx` passes current owner-scoped tasks through `ArtifactPanel` alongside existing session artifacts. Only the active blank `WebPreviewPanel` shows `WebPreviewServices`. No candidate cache. `web-preview-services.ts` selects explicit localhost, 127.0.0.1 or 0.0.0.0 (normalized to localhost) root URLs with ports from running session monitor startup lines (not MCP or agent tasks), then available published HTML/link results from Artifact, excluding snapshots. Title is not used; candidates carrying userinfo, a query or a fragment are rejected. Reuse `parseWebPreviewUrl` for scheme and protected origins. Deduplicate by normalized URL and show at most five targets. When several published pages share an origin, number them in list order so each page can be selected without exposing its path or title. Otherwise show only the source and origin.

Buttons use the existing change callback only on activation. Explain that localhost is the browser device, not a remote workspace. Addresses may be stale. Tab opening, navigation, viewport and sandbox stay unchanged.

## Acceptance and open questions

Unit-test provenance, deduplication, bounds and unsafe inputs. In Chromium verify no target request before selection, a click loads the chosen page and the manual input remains available. Check narrow and dark layouts and session isolation. No blocking questions; richer shell output would need a separate data contract.
