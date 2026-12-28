# Batch reads for Managed Session resources

[English](managed-message-batch-reads.md) | [简体中文](managed-message-batch-reads.zh-CN.md)

## Problem

In the 1,500-Session Hosted benchmark, the 512 MiB cache reduced cross-Turn history reloads. The median successful Turn still made six resource requests between HTTP acceptance and the model request. At the time, each single-resource fetch incurred writer checks, a retirement read lease, and verification bookkeeping in the Java Store.

## Design

- The Live Harness projection groups consecutive inline `managed-message` body references into batches of up to 32. Cache hits stay in process. Journal order, branch checkpoints, compaction records, and chunked message reconstruction keep their existing semantics.
- The process shares a 256 MiB message-body cache budget across Sessions by default. Operators can set `QWEN_HOSTED_HARNESS_MESSAGE_BODY_CACHE_MIB` to a positive MiB value before starting the Harness.
- Every Turn reads all message bodies of its Session in order. With plain least-recently-used eviction, Sessions that together exceed the budget would each push out what the next one is about to read, and every Turn would read its whole history from the Store again. So a full budget gives up only the bodies of Sessions that were not read for five minutes, and otherwise does not keep the new body. Such a body is then served by the Session's own cache of verified resources. When a history is longer than that cache, a message read back from the Store does not push out another message. Later Turns then read only the part that does not fit.
- `POST /internal/managed-session-store/v1/sessions/{sessionId}/resources:read-batch` takes one `workspaceId` and an ordered list of unique `resourceIds`. The Store validates the same credential and active writer grant as a single read. It reads the scoped rows together and verifies each resource. The response is ordered and uses the existing resource fields and Base64 bytes.
- Loading a Workspace Session reads every resource its history references. The Harness therefore also groups any other resource reads it issues at the same moment into batches of up to 32, so 32 small resources cost the Store the same five queries as one. A resource larger than 64 KiB is still read on its own. So is a tool outcome, because a Shell's outcome can be an external object. Each read keeps its own answer: if a batch fails because one resource is missing or corrupt, the Harness reads its members one by one. After a Store refuses such a batch as unsupported, the Harness stops grouping these reads for that Session.
- A batch carries at most 2 MiB of raw data. The Store serves inline resources of any kind up to 64 KiB each on this route. An older Store serves only `managed-message` resources. The Harness falls back to single reads for an unavailable route or an explicit unsupported batch. Authorization, missing-resource, and integrity failures remain errors. The Harness validates each returned identity, kind, schema, length, and hash.
- Harness reads of inline resources, single or batched, take no read lease and leave `last_verified_at` unchanged (#19315). Each row arrives with its whole body, so its collection cannot cut a read short. The Store checks again after the read that the Session is not retired. Both routes refuse a caller's transaction, so no caller depends on the locks a lease took. Reads of external objects still hold a lease, and so do Java's own resource reads.
- Measure connection wait using the existing Druid JMX counters for wait count, accumulated wait time, and connection acquisitions. Report those separately from Turn and Store HTTP time. Keep writer renewal behavior identical in the comparison.

## Verification

Verify ordered replay, bounded request and response, old Store compatibility, and denial of stale or out-of-scope writers. Exercise the batched path with real MySQL and compare identical fixture runs for resource requests per Turn, connection-pool wait, and model-start latency.
