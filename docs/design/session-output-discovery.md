# Discover script outputs in an embedded ACP session

[简体中文](session-output-discovery.zh-CN.md)

## Motivation

A Python script can produce several reports without a file tool call. Registering the whole directory after each prompt associates unchanged reports with later turns. A workspace shared by multiple sessions also makes a workspace-wide diff ambiguous.

## Host contract

An embedded host may set `artifactDiscovery: { enabled: true, directory: 'reports' }` in the bridge options. The directory is one visible workspace-relative folder name. The host directs each producer to write beneath `reports/<sessionId>/`. Only use this with isolated writers and lowercase path-safe session IDs. Keep intermediate files outside that directory. The bridge creates no folders. Omission or disabling the option performs no scans. No CLI defaults, network APIs or upload rules change.

Use lowercase ASCII letters, digits, underscores or hyphens for both segments (1–128 characters). Reserved directory names are excluded. The existing walker allows 100 files and four levels below the output folder. A truncated or unreadable walk skips that comparison. A prompt deadline also covers discovery. No settings file or client payload can enable the option.

## Lifecycle

The foreground prompt queue captures a metadata baseline before dispatch and compares it after a successful end turn. The scanner reuses workspace directory limits and skips links. An incomplete scan, cancellation or workspace change skips discovery. The store serializes registration with regular writes, preserves explicit records and tombstones, and publishes changes through the normal turn event stream. Unchanged paths produce no event. Scans use file metadata and cannot detect edits that preserve all observed metadata.

The host must enforce filesystem access boundaries. A different writer granted access to the same session folder can affect the results. Background work, shared unpartitioned folders and remote filesystems are out of scope. A future CLI setting would need a separate trust and workspace policy.
