# Read-only backup doctor

[English](backup-doctor.md) | [简体中文](backup-doctor.zh-CN.md)

## Problem and scope

`list` authenticates manifests, not referenced data. `restore` writes files. Run `qwen backup doctor --from LOCATION --repository-id ID --key-file KEY` with the existing directory or OSS credentials to check visible committed snapshots without publishing, repairing, deleting or staging plaintext.

## Design

`backup.ts` shares private file checks, repository open and OSS redaction. `backup-doctor.ts` enumerates candidate IDs, not trusted summaries. Drain both loops of `BackupService.restoreStream` sequentially so the engine authenticates each manifest, block and final digest. Keep IDs and counts, not payloads. Continue after individual failures. Listing failure, empty inventory, failed checks or suspected interruptions must not exit successfully. JSON separates repository integrity from application restart (never tested); never print payloads, object paths or raw transport errors.

On Linux use pinned directory descriptors via `/proc/self/fd` and no-follow traversal. Inspect only the selected repository's publication locations for `.pending-<uuid>` and, with `--restore-parent DIR`, direct `.qwen-restore-XXXXXX` directories and `INCOMPLETE` markers. Reject HOME and filesystem root as scan roots. Count hints only: concurrent operations can look identical. Never infer safe deletion. Report unsupported scans explicitly (including OSS publication residue). No orphan proof, missing-history detection, atomic inventory, restore policy or Managed H2 startup check. No format changes or open decisions.

## Acceptance

Offline with disposable HOME and simulated OSS, verify a good snapshot, late corruption alongside readable snapshots, invalid credentials, incomplete listing, links and staging hints. Assert nonzero failure status, unchanged fixtures, no remote writes and no secret output.
