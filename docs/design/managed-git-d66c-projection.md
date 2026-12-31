# D66c: Offline Clone observation projection

[English](managed-git-d66c-projection.md) | [简体中文](managed-git-d66c-projection.zh-CN.md)

## Boundary

[D66b](managed-git-d66b-collector.md) sees a trusted tenant directory handle, not the machine or registration domain. [D65](managed-git-d65-inventory.md) needs Java identities and independent registrations. Bridge them in Rust inventory tests and Java verification, with a byte-exact marker comparison in the existing offline comparator. Both diagnostic outcomes are HOLD. No public API, service, database access, proof or authorization.

## Format and comparison

One in-memory `CIV1` frame (at most 9 MiB), big-endian u32 payload length, exactly two byte-identical rounds, no suffix. Each round: u16 count (0–1024), parent before/after stamps, then sorted entries: 64 ASCII lowercase hex receipt, directory before/after stamps, marker stamp and its exact size in raw UTF-8 bytes (1–4096). Each stamp is device/inode/mount u64, links u32, kind u16, size u64, birth then change as i64 seconds and i64 nanoseconds. Require positive representable seconds and 0–999999999 nanos before conversion. The maximum payload is `2 × (142 + 1024 × (64 + 210 + 4096))` bytes.

Only successful collection supplies both complete rounds without temporary markers. Compare before dropping metadata. Preserve unsigned decimal device and inode, require a positive signed mount pin. Compare independently supplied expected and observed runtime machine ID, storage host ID, mount and tenant parent identity; derive the parent from the fixed creation root and tenant key. Only independent registration receipts select children. D65 checks registration and exact marker content and rereads through secure directory handles. Marker bytes are compared with the same default `ObjectMapper` byte writer the publisher uses, so supplementary characters escaped on disk stay exact; the reread observes file key, creation time, mtime, size and bytes, but not nlink or ctime.

## Acceptance and limits

Rust and Java must agree on the shared hex vector including high bits, nanoseconds and non-ASCII bytes. Reject missing pins, malformed frames, unstable stamps and disk drift; confirm an empty domain only after rereading it. A frame does not authenticate collection. Trusted FD provenance, independent host observations in one boot and mount namespace, complete frozen exports, writer exclusion and an external deadline for enumeration remain deployment prerequisites, not established here.
