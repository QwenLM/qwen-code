# Read-only backup doctor

[English](backup-doctor.md) | [简体中文](backup-doctor.zh-CN.md)

## Problem and scope

`list` authenticates manifests, not referenced data. `restore` writes files. Run `qwen backup doctor --from LOCATION --repository-id ID --key-file KEY` with the existing directory or OSS credentials to check visible committed snapshots without publishing, repairing, deleting or staging plaintext.

## Design

`backup.ts` shares private file checks, repository open and OSS redaction. `backup-doctor.ts` enumerates candidate IDs, not trusted summaries, and depends only on the engine's ID enumeration and streaming restore, so the verdict is testable without a live repository. Drain both loops of `BackupService.restoreStream` sequentially so the engine authenticates each manifest, block and final digest. Keep IDs and counts, not payloads. Continue after individual failures. Listing failure, empty inventory, failed checks or suspected interruptions must not exit successfully. JSON separates repository integrity from application restart (never tested); never print payloads, object paths or raw transport errors.

On Linux use pinned directory descriptors via `/proc/self/fd` and no-follow traversal. Inspect only the selected repository's publication locations for `.pending-<uuid>` and, with `--restore-parent DIR`, direct `.qwen-restore-XXXXXX` directories and `INCOMPLETE` markers. Normalize a scan root lexically, so a trailing slash, doubled separator or `.` is still the same directory; reject relative paths and `..` segments at the command layer before any verification work, and reject filesystem root in the scanner. Compare the leaf against HOME only when HOME resolves, so an unusable HOME cannot turn a healthy repository into a failure. Count hints only: concurrent operations can look identical. Never infer safe deletion. Report unsupported scans explicitly (including OSS publication residue). No orphan proof, missing-history detection, atomic inventory, restore policy or Managed H2 startup check. No format changes or open decisions.

A killed create can leave published blocks without a manifest or staging name. Only after complete enumeration, exclude every seen ID (even unreadable manifests). In Linux directory repositories, count nonempty unseen `objects/<snapshotId>` directories containing only single-link regular blocks named with 32 lowercase hex digits. Report `publication.orphanCandidates` as a count, not paths, or `unknown` for incomplete listing. Pending files, unexpected entries and links disqualify the directory. A candidate may be active or interrupted; it prevents success without changing snapshot integrity. OSS remains unsupported.

Snapshot verification runs on every platform, but residue scanning is implemented and verified on Linux only, where each component can be pinned through `/proc/self/fd`. Off Linux both scans report `unsupported-platform` and do not gate `ok`, matching the `unsupported-oss` publication case: an unavailable check is a disclosure, not a finding, so the JSON and the exit code never contradict each other. An unsafe or incomplete scan still fails closed. `OssBackupStorage.list` ignores the candidate flag because an OSS page has no per-entry regular-file check to skip.

## Acceptance

Offline with disposable HOME and simulated OSS, verify a good snapshot, late corruption alongside readable snapshots, invalid credentials, incomplete listing, links and staging hints. Assert nonzero failure status, unchanged fixtures, no remote writes and no secret output.
