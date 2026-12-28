# Discover script outputs in an embedded ACP session

[简体中文](session-output-discovery.zh-CN.md)

## Motivation

A Python script can produce several reports without a file tool call. Registering the whole directory after each prompt associates unchanged reports with later turns. A workspace shared by multiple sessions also makes a workspace-wide diff ambiguous.

## Host contract

Embedded hosts opt in through the bridge options. Omission or `enabled: false` skips all discovery scans. The bridge creates no folders. CLI defaults, network APIs and upload rules stay unchanged.

| artifactDiscovery                         | Directory relative to the workspace |
| ----------------------------------------- | ----------------------------------- |
| `{ enabled: true }`                       | `artifacts/<sessionId>/`            |
| `{ enabled: true, directory: 'reports' }` | `reports/<sessionId>/`              |
| `{ enabled: true, scope: 'workspace' }`   | `artifacts/`                        |

The default scope is `session`. Use `workspace` only when the host provides one exclusive workspace per session. The bridge skips discovery if it sees a sibling sharing that root at its checks. It cannot observe writers in other processes or bridges. The host must isolate writers, direct each producer to its own output directory and keep intermediate files elsewhere. Unknown scopes skip discovery.

Use lowercase ASCII letters, digits, underscores or hyphens for the directory name and any session ID used in a path (1–128 characters). Reserved directory names are excluded. The existing walker allows 100 files and four levels below the output folder. A truncated or unreadable walk skips that comparison. A prompt deadline also covers discovery. No settings file or client payload can enable the option.

## Lifecycle

The foreground prompt queue captures a metadata baseline before dispatch and compares it after a successful end turn. The scanner reuses workspace directory limits and skips links. An incomplete scan, cancellation or workspace change skips discovery. The store serializes registration with regular writes, preserves explicit records and tombstones, and publishes changes through the normal turn event stream. Unchanged paths produce no event. Scans use file metadata and cannot detect edits that preserve all observed metadata.

The host must enforce filesystem access boundaries. A different writer granted access to the same session folder can affect the results. Background work, shared unpartitioned folders and remote filesystems are out of scope. A future CLI setting would need a separate trust and workspace policy.
