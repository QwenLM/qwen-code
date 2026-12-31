# D65: Offline LOCAL Clone inventory comparison

[English](managed-git-d65-inventory.md) | [简体中文](managed-git-d65-inventory.zh-CN.md)

## Gap and boundary

[D52](managed-git-d52-drain.md) checks SQL, not the disk. D61 demonstrated that a writable descriptor can survive two matching scans. This Java 21 prototype in persistence (`ClonePhysicalInventory`) compares offline observations only. No default wiring, repairs, SQL, Witness, Clearance or authorization. After comparison, `CloneInventoryReader` independently enumerates the parent and checks marker bytes read-only via secure directory streams. It opens at most 64 path components from `/` without following links, checks directory bindings on return and rejects unsupported Linux OpenJDK file keys.

## Collection contract

A separate trusted Linux collector (future Rust integration) must pin the exclusive tenant parent and independently enumerate **all** direct entries twice, including hidden names. Use descriptor-relative no-follow traversal throughout, reject mount crossings, links, non-directories, temporary marker leftovers and incomplete reads. Capture directory identities and change times before and after enumeration; for each `.qwen-managed-storage.json` require a stable regular single-link file, bounded exact UTF-8 bytes and device, inode and change time. Reject errors or races rather than filtering entries. No recursive workspace audit. Java opens only the pinned path, expected receipt directories and fixed marker name. Host, birth-time provenance, link counts, change times and mount isolation still require independent evidence; an unchanged stale scan cannot reveal a newly added hard link. JDK 21 secure directory streams alone lack relative link counts and Unix change times.

## Comparison

Supply independent domain `Identity`, tenant, actor and a complete published registration projection, not values inferred from markers. Use `Reservation` to derive receipt directory, storage and workspace; check completed operation separately from the owner's `mount_registration_id`. Bind `Observation`, `LocalStorageOwners.physicalKey`, READY revision 1, registered LOCAL storage and OWNER access. D52 remains responsible for locked SQL checks, job completeness and unpublished outcomes. Reject duplicates before indexing and cap at 1024. Compare both scans including parent and child stamps, raw marker and file identity. Require the exact nine-field Linux v2 `WorkspaceStorageMarkers.Marker` representation emitted by the current writer (at most 4096 bytes); equivalent reformatted JSON also fails closed.

## Acceptance and open work

`ClonePhysicalInventoryTest` uses synthetic data: empty and published matches, field drift, aliases, orphans, invalid registrations and replacement between scans. Execution pending. Missing evidence, including collector failure, must never be converted to an empty scan. A match cannot prove completeness, host authenticity, absence of intervening writes, exclusive freeze or a database barrier. Collector, authenticated transport, independent registry export and D56 continuous monitoring remain outstanding. Keep Clone disabled.
