# Web Shell data asset references

[English](web-shell-analysis-asset-reference.md) | [简体中文](web-shell-analysis-asset-reference.zh-CN.md)

## Problem and scope

Generic @ items allow arbitrary metadata and inline editor text. Neither is a safe contract for catalog identifiers. Support one optional host catalog in the main composer, without a new toolbar action, backend, schema reads, samples or SQL. Identifiers do not grant permission. The host must authorize search and any subsequent access separately.

## Design

`customization.tsx` and `index.tsx` expose `assetProvider`. Supply a stable object with `provider`, localized `label` and `search({ query, signal, ... })`. Replace it on identity changes. `App.tsx` enables ordinary workspace chat. `ManagedAgentWebShell.tsx` and `ManagedSessionsPage.tsx` require explicit `managedText` host opt-in for supported writable workspace turns; hosts must withhold it for external runtimes. Standalone ACP has no entry or structured capability.

Adapt to `WebShellAtProvider` without claiming file queries. Reuse cancellation and the menu. Selection replaces the query with a removable top composer tag, outside editor undo, persisted drafts and input recall. Keep one selection (a later choice replaces it). Invalidate on provider, workspace, session, shell or disabled transitions; ignore stale results. Only explicit normal submission includes the tag as a single untrusted JSON line before the prompt. Do not pass it as an annotation or reconstruct it on retry. Already submitted text may remain in conversation logs.

Accept only `type` (table, column, dataset, metric), `provider`, `assetId`, `displayName`, optional `qualifiedName` and `revision`. Reject blank, control or oversized strings (256 UTF-16 units each); project fields before serialization and escape mention and markup delimiters. Inspect at most 50 results. Text framing cannot enforce model behavior.

## Acceptance and open questions

Check malformed results, cancellation, replacement, removal, explicit send, recall, ordinary files and absent provider. Exercise Chromium desktop and touch in both themes, daemon and Managed/ACP fixtures. No open protocol decisions; structured transport is out of scope.
